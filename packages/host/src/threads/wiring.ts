// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { realpathSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Tool } from "@microsoft/copilot-sdk";
import {
  type CardDecision,
  type CardDecisionResult,
  type PhaseDecision,
  type PhaseOperatorInput,
  type PhaseStartCard,
  type RolloutBoard,
  type RolloutNotice,
  type RolloutPhaseView,
  rolloutCardTarget,
  type ThreadRollouts,
} from "@spi-code/contracts";
import type { Exec, ExecOptions, Facts, SweepReads } from "@spi-code/core";
import {
  accessModeOf,
  ThreadEngine,
  type ToolOutputRedactor,
  type TurnRequest,
  type WorkspacePreparation,
} from "@spi-code/threads";
import { MergePrReconciler } from "../cards/merge-pr-reconcile.js";
import { mergePrSender } from "../cards/merge-pr-send.js";
import { phaseSilence } from "../cards/phase-alerts.js";
import { failedJob, phaseControl } from "../cards/phase-controls.js";
import {
  afterRolloutReturn,
  closingCount,
  currentPhasePlan,
  phaseDraft,
  phaseEvidence,
  singleDeliveries,
} from "../cards/phase-evidence.js";
import { reconcilePhases } from "../cards/phase-reconcile.js";
import { PhaseRunner } from "../cards/phase-runner.js";
import { PhaseStore, phaseBlocksSettlement } from "../cards/phase-store.js";
import { CardStore } from "../cards/store.js";
import {
  type CommittedSweepCoverage,
  SyncTemplateReconciler,
} from "../cards/sync-template-reconcile.js";
import { syncTemplateSender } from "../cards/sync-template-send.js";
import { occupiedLanes } from "../cards/template-admission.js";
import type { CopilotRuntime } from "../copilot/runtime.js";
import { liveText, profiles, remember, rememberEnvironment } from "../exec/live-redactor.js";
import { readSendCredential, type SendExec } from "../exec/send-credential.js";
import type { CommitIdentity, PrivilegedGit } from "../scopes/git.js";
import type { ScopeRegistry } from "../scopes/registry.js";
import type { ScopeWorkspaces } from "../scopes/workspace.js";
import { glabEnv } from "../setup/status.js";
import {
  admissionLanes,
  dispatchedTemplateForks,
  type MergeSweepCoverage,
  releaseCoveredMergeLanes,
} from "../sweep/template-dispatch.js";
import { registerCardTools } from "../tools/card-offers.js";
import { readJobLog } from "../tools/job-log.js";
import type { LogRedactor } from "../tools/log-credentials.js";
import { mergePrDescription, mergePrTool } from "../tools/merge-pr.js";
import { rolloutHostFacts, rolloutToolOffers } from "../tools/rollout-phases.js";
import { runLogOffers } from "../tools/run-log.js";
import { spiGuideTool } from "../tools/spi-guide.js";
import { spiReadTools, spiToolProvider } from "../tools/spi-reads.js";
import { CONTINUE_ON_BRANCH, type StartBranch, startBranchOffers } from "../tools/start-branch.js";
import { syncTemplateDescription, syncTemplateTool } from "../tools/sync-template.js";
import { type AskingTurnWorkspace, CopilotThreadAdapter } from "./adapter.js";
import { type FileDiff, readChanges, readFileDiff, type ThreadChanges } from "./changes.js";
import { pathRuleForWorktree, withPathOwners } from "./changes-owner.js";
import { chipFromSweep } from "./context/draft.js";
import { FINDING_PREFIX, packFinding } from "./context/finding.js";
import { chipAttachments, threadContext } from "./context/provider.js";
import { redactSpiText, type SpiRedactor } from "./context/redaction.js";
import type { LatestSweep } from "./context/sweep.js";
import { rerunEvents } from "./events.js";
import { operatorIdentity } from "./identity.js";
import { endedRefusal, phaseWords, targetReason } from "./phase-words.js";
import {
  observePublication,
  PUSHED,
  preparePublication,
  publishChanges,
  pushedUnrecorded,
  requestFromLanding,
} from "./publication.js";
import { projectRolloutBoards } from "./rollout-board.js";
import { rolloutNotice } from "./rollout-notice.js";
import { phaseViews } from "./rollout-phase-view.js";
import { isOpenRolloutThread, rolloutThread } from "./rollout-thread.js";
import { rolloutWake } from "./rollout-wake.js";

export interface ThreadHostOptions {
  db: DatabaseSync;
  storePath: string;
  scopes: ScopeRegistry;
  savedSweep: LatestSweep;
  git: () => Promise<PrivilegedGit>;
  exec?: Exec;
  forgeCwd?: string;
  onCardError?: (error: unknown) => void;
  requestSweep?: () => Promise<boolean>;
  workspaces: (git: PrivilegedGit) => ScopeWorkspaces;
  runtime: (onCredential: (token: string) => void) => Promise<CopilotRuntime>;
  env: NodeJS.ProcessEnv;
  /** The operator's name and email for a commit; undefined when they are not known. */
  identity?: () => Promise<CommitIdentity | undefined>;
  onThreadsChanged?: () => void;
  onRolloutSending?: (active: boolean) => void;
  onRolloutNotice?: (notice: RolloutNotice) => void;
  copilotReady?: () => boolean;
}

export type DiscardOutcome =
  | { outcome: "discarded"; branch: string }
  | { outcome: "refused" | "failed"; reason: string };

/** Why there is no copy of the code, in words; git's own first line when the cause is not known. */
export function copyFailure(error: string): string {
  if (/could not read Username|Authentication failed|terminal prompts disabled/iu.test(error))
    return "the repository asked for a sign-in and git has none";
  if (/Repository not found|Permission .*denied|\b403\b/iu.test(error))
    return "git's sign-in can't read the repository";
  if (/Could not resolve host|Failed to connect|unable to access|timed out/iu.test(error))
    return "git could not reach the repository";
  return (liveText(error).trim().split("\n")[0]?.trim() || "git failed").slice(0, 200);
}

const reason = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

export function openThreadHost(options: ThreadHostOptions) {
  const { db, storePath, scopes } = options;
  const exec: Exec = options.exec ?? {
    runJSON: async () => ({ ok: false, error: "Forge tools are unavailable.", code: null }),
    runText: async () => ({ ok: false, error: "Forge tools are unavailable.", code: null }),
  };
  const forgeCwd = options.forgeCwd ?? join(dirname(storePath), "forge");
  const cardAbort = new AbortController();
  let madeForgeCwd: Promise<string | undefined> | undefined;
  const cardCommand = async (opts: ExecOptions = {}) => {
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, cardAbort.signal])
      : cardAbort.signal;
    signal.throwIfAborted();
    madeForgeCwd ??= mkdir(forgeCwd, { recursive: true, mode: 0o700 }).catch((error: unknown) => {
      madeForgeCwd = undefined;
      throw error;
    });
    await madeForgeCwd;
    return { ...opts, cwd: forgeCwd, signal };
  };
  const lock = new DatabaseSync(`${realpathSync(storePath)}.threads-lock`);
  try {
    // The rollback-mode lock is released by SQLite even if the host process dies.
    lock.exec("BEGIN EXCLUSIVE");
    db.exec(
      `CREATE TABLE IF NOT EXISTS thread_session_ids (
         id TEXT PRIMARY KEY,
         session_id TEXT NOT NULL
       ) STRICT;
       CREATE TABLE IF NOT EXISTS thread_pending_cleanup (
         thread_id TEXT PRIMARY KEY,
         session_id TEXT
       ) STRICT`,
    );
    const read = db.prepare(`
      SELECT CASE WHEN instr(CAST(session_id AS BLOB), x'00') = 0 THEN session_id END AS session_id
      FROM thread_session_ids WHERE id = ?
    `);
    const write = db.prepare(
      "INSERT INTO thread_session_ids VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id",
    );
    const unlink = db.prepare("DELETE FROM thread_session_ids WHERE id = ?");
    const queueCleanup = db.prepare(
      "INSERT INTO thread_pending_cleanup (thread_id, session_id) VALUES (?, ?)",
    );
    const queueDeletion = (id: string) => {
      const session = read.get(id);
      queueCleanup.run(id, session?.session_id == null ? null : String(session.session_id));
      unlink.run(id);
    };
    rememberEnvironment(options.env);
    const modelRedactor: ToolOutputRedactor = {
      text: (value) => profiles.model.text(value),
      value: (value) => profiles.model.value(value),
      chunks: (value) => profiles.model.chunks(value),
    };
    const logText: LogRedactor = {
      known: (text) => profiles.known(text),
      text: (text) => modelRedactor.text(profiles.journal.text(text)),
    };
    const spiRedactor: SpiRedactor = { value: (value) => profiles.journal.value(value) };
    const chipRedactor = {
      text(value: string) {
        try {
          return redactSpiText(value, spiRedactor);
        } catch {
          return "Context chip withheld.";
        }
      },
    };
    const cardExec: SendExec = {
      runJSON: async <T>(cmd: string, args: string[], opts?: ExecOptions) =>
        exec.runJSON<T>(cmd, args, await cardCommand(opts)),
      runText: async (cmd, args, opts) => {
        let ready: ExecOptions;
        try {
          ready = await cardCommand(opts);
        } catch (error) {
          return {
            ok: false,
            error: reason(error, "Command aborted."),
            code: null,
            notStarted: true,
          };
        }
        return exec.runText(cmd, args, ready);
      },
      sendCredential: (host, signal) =>
        readSendCredential(cardExec, host, forgeCwd, remember, signal),
    };
    // The push and its request go out as the sign-in Readiness checks, not one from the shell.
    const storedGlab = { ...glabEnv(), GLAB_IS_OAUTH2: "" };
    const publicationCommand = (cmd: string, opts: ExecOptions = {}) =>
      cmd === "glab" ? { ...opts, env: { ...opts.env, ...storedGlab } } : opts;
    const publicationExec: SendExec = {
      runJSON: (cmd, args, opts) => exec.runJSON(cmd, args, publicationCommand(cmd, opts)),
      runText: (cmd, args, opts) => exec.runText(cmd, args, publicationCommand(cmd, opts)),
      sendCredential: (host) => readSendCredential(publicationExec, host, forgeCwd, remember),
    };
    let adapter: Promise<CopilotThreadAdapter> | undefined;
    const getAdapter = () => {
      adapter ??= options
        .runtime(remember)
        .then(
          (runtime) =>
            new CopilotThreadAdapter(
              runtime,
              {
                get: (id) => {
                  const sessionId = read.get(id)?.session_id;
                  return sessionId == null ? undefined : String(sessionId);
                },
                set: (id, sessionId) => {
                  write.run(id, sessionId);
                },
              },
              modelRedactor,
              (id, message, report) => engine.reportSandbox(id, message, report),
              (id) => accessModeOf(engine.read(id).thread),
            ),
        )
        .catch((error: unknown) => {
          adapter = undefined;
          throw error;
        });
      return adapter;
    };
    let workspaces: ScopeWorkspaces | undefined;
    let cards: CardStore | undefined;
    const tools = (scope?: string) => [
      ...spiReadTools(options.savedSweep, spiRedactor, undefined, () => cards, scope),
      spiGuideTool(),
    ];
    const turnTools = spiToolProvider(tools, (thread) => [
      ...startBranchOffers(scopes.lookup(thread.scope), thread, startBranch),
      ...offerCardTools(thread),
      ...rolloutToolOffers(thread, rolloutTools),
      ...runLogOffers(scopes.lookup(thread.scope), () => scopes.list(), {
        latest: options.savedSweep,
        exec: cardExec,
        text: logText,
        redact: spiRedactor.value,
      }),
    ]);
    let engine: ThreadEngine<Tool>;
    const scopeFor = (id: string) => {
      const scope = scopes.lookup(engine.read(id).thread.scope);
      if (!scope) throw new Error("Thread scope is unavailable.");
      return scope;
    };
    const startBranch: StartBranch = async ({ threadId, turnId, signal }, name) => {
      const git = await options.git();
      workspaces ??= options.workspaces(git);
      const scope = scopeFor(threadId);
      const result = await workspaces.land(
        db,
        scope,
        threadId,
        { target: "fork-main" },
        { signal, name: name ? chipRedactor.text(name) : engine.read(threadId).thread.title },
      );
      if (!result.ok) throw new Error(chipRedactor.text(result.error));
      try {
        engine.landInTurn(threadId, turnId, result.landsIn);
      } catch (error) {
        await result.undo?.();
        throw error;
      }
      branched.add(turnId);
      options.onThreadsChanged?.();
      return result.landsIn;
    };
    const phasesEnabled = options.env.SPI_CODE_ROLLOUT_PHASES === "1";
    /** Why a turn has no copy of its repository, by turn id. */
    const notCopied = new Map<string, string>();
    const resolveWorkspace = async (
      { threadId, turnId, thread, signal, host }: TurnRequest,
      preparation: WorkspacePreparation,
    ): Promise<AskingTurnWorkspace> => {
      const scope = scopes.lookup(thread.scope);
      if (!scope) throw new Error("Thread scope is unavailable.");
      const git = await options.git();
      workspaces ??= options.workspaces(git);
      const landsIn = host ? undefined : thread.landsIn;
      const prepared = await workspaces.prepareThread(db, scope, threadId, landsIn, {
        signal,
        onPrepare: ({ phase, operation, error }) =>
          phase === "started"
            ? preparation.started(operation)
            : preparation.finished(error && copyFailure(error)),
      });
      signal.throwIfAborted();
      const asking = !host && (!landsIn || landsIn.target === "asking");
      if (!prepared.ok) {
        if (!asking) throw new Error(prepared.error);
        notCopied.set(turnId, copyFailure(prepared.error));
      }
      const temp = join(await git.dataRoot(), "thread-temp", threadId);
      await mkdir(temp, { recursive: true, mode: 0o700 });
      const tempPath = await realpath(temp);
      if (!prepared.ok || prepared.workspace.kind === "program")
        return { cwd: tempPath, sandbox: { tempPath } };
      const { cwd } = prepared.workspace;
      const isWorktree = prepared.workspace.kind === "worktree";
      const target = isWorktree
        ? {
            clone: prepared.workspace.clonePath,
            worktree: {
              id: prepared.workspace.worktreeId,
              cwd,
            },
          }
        : { clone: cwd };
      const head = await git.head(target, { signal });
      const sha = head.ok ? head.data.trim() : "";
      return {
        cwd,
        sandbox: {
          clonePath: isWorktree ? prepared.workspace.clonePath : cwd,
          ...(isWorktree ? { worktreePath: cwd } : {}),
          tempPath,
        },
        reading: {
          head: /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sha) ? sha : "not known",
          ...(!isWorktree && prepared.workspace.fetchError
            ? {
                fetch: {
                  state: "not fetched",
                  ...prepared.workspace.fetchError,
                },
              }
            : { fetch: { state: "fetched" } }),
        },
      };
    };
    const context = threadContext({
      scopes,
      tools: turnTools.describe,
      redactor: chipRedactor,
      notCopied: (turnId) => {
        const failure = notCopied.get(turnId);
        notCopied.delete(turnId);
        return failure;
      },
      hostFacts: (thread, threadId) => {
        if (!rolloutTools.enabled() || thread.scope !== "template" || !thread.rollout) return;
        const facts = rolloutHostFacts(engine.eventsSince(threadId, 0));
        if (facts.length) return JSON.stringify(facts);
      },
    });
    /** The turns in which Copilot started the thread's branch, which go on in its worktree. */
    const branched = new Set<string>();
    engine = new ThreadEngine<Tool>(db, {
      runtime: {
        run: async (input, told) => {
          const events = rerunEvents({
            ...told,
            takeSteering: () =>
              (told.takeSteering?.() ?? []).map((message) => ({
                ...message,
                attachments: chipAttachments(message.attachments, chipRedactor),
              })),
          });
          const runtime = await getAdapter();
          try {
            const stopped = await runtime.run(input, events);
            if (stopped || !branched.has(input.turnId)) return stopped;
            input.signal.throwIfAborted();
            events.rerun();
            const request = {
              ...input,
              thread: engine.read(input.threadId).thread,
              message: { ...input.message, prompt: CONTINUE_ON_BRANCH, attachments: [] },
            };
            return await runtime.run(
              {
                ...request,
                workspace: await resolveWorkspace(request, { started() {}, finished() {} }),
                context: context.prepare(request),
                tools: turnTools.offer(request),
              },
              events,
            );
          } finally {
            branched.delete(input.turnId);
          }
        },
      },
      workspace: { resolve: resolveWorkspace },
      context,
      tools: turnTools,
      redactor: {
        text: (value) => profiles.journal.text(value),
        value: (value) => profiles.journal.value(value),
        chunks: (value) => profiles.journal.chunks(value),
        assistantText: () => {
          let writer: ReturnType<typeof profiles.journal.assistantText> | undefined;
          return {
            push: (value) => {
              writer ??= profiles.journal.assistantText();
              return writer.push(value);
            },
            flush: () => writer?.flush() ?? "",
          };
        },
      },
      onUnreadableThread: () => console.error("A damaged thread journal was set aside."),
      reopenRefusal: (thread) => {
        const sha = thread.thread.rollout;
        if (
          sha &&
          engine.list().some((candidate) => isOpenRolloutThread(candidate, sha, thread.id))
        )
          return "This rollout is already open in another thread.";
      },
      recoverDeletedThread: queueDeletion,
      blocksSettlement: (id) => phaseBlocksSettlement(db, id, phasesEnabled),
    });
    const wakeCopilot = rolloutWake(
      engine,
      (id, commit) =>
        phasesEnabled &&
        options.env.SPI_CODE_ROLLOUT_PHASES === "1" &&
        options.env.SPI_CODE_ROLLOUT_WAKE !== "0" &&
        !cardAbort.signal.aborted &&
        !phaseStore.isQuitting() &&
        !phaseStore.returning(phaseStore.latest(id)) &&
        options.copilotReady?.() === true &&
        engine.read(id).thread.scope === "template" &&
        phaseStore.threadMatches(id, commit),
      () => console.error("Could not start the rollout's Copilot report."),
    );
    const phaseStore = new PhaseStore(
      db,
      engine,
      phasesEnabled,
      spiRedactor.value,
      Date.now,
      (line) => {
        for (const event of line.events) wakeCopilot(line.threadId, line.commit, event);
        const notice = cardAbort.signal.aborted ? undefined : rolloutNotice(line);
        if (notice) options.onRolloutNotice?.({ ...notice, body: chipRedactor.text(notice.body) });
      },
    );
    const latestPhase = () => afterRolloutReturn(phaseEvidence(options.savedSweep()), phaseStore);
    const marker = (evidence: ReturnType<typeof latestPhase>, service: string) =>
      evidence?.model?.forks.find((fork) => fork.service === service)?.phaseEvidence?.pr
        ?.headMarker;
    const phaseActor = options.env.LOGNAME ?? options.env.USERNAME ?? options.env.USER ?? "You";
    const settleEndedPhases = () => {
      for (const id of phaseStore.closingThreads()) {
        const row = engine.list().find((thread) => thread.id === id);
        if (!row || row.status === "Settled") {
          phaseStore.closedThread(id);
          continue;
        }
        if (row.status === "Can't be read" || !engine.settle(id)) continue;
        phaseStore.closedThread(id);
        void adapter
          ?.then((session) => session.settle(id))
          .catch((error) => console.error("Could not close the settled rollout session.", error));
        options.onThreadsChanged?.();
      }
    };
    cards = new CardStore(
      db,
      engine,
      spiRedactor.value,
      options.onThreadsChanged,
      (card) => {
        if (card.tool === "sync_template" || card.tool === "merge_pr")
          void options.requestSweep?.().catch(() => {
            if (!cardAbort.signal.aborted)
              console.error("Could not request a sweep after a template write.");
          });
      },
      phasesEnabled,
    );
    const reconciler = new SyncTemplateReconciler(cards, cardExec);
    const mergeReconciler = new MergePrReconciler(cards, cardExec);
    const runner =
      phasesEnabled && options.exec
        ? new PhaseRunner(
            phaseStore,
            cards,
            cardExec,
            cardAbort.signal,
            () => options.onThreadsChanged?.(),
            options.onRolloutSending,
          )
        : undefined;
    const phaseAdmission = runner && {
      phaseCharges: () => runner.charges(latestPhase()),
      hold: (card: Parameters<PhaseRunner["holdSingle"]>[0]) =>
        runner.holdSingle(card, latestPhase()),
    };
    const projectPhase = (
      evidence: ReturnType<typeof phaseEvidence>,
      phase: NonNullable<ReturnType<PhaseStore["read"]>>,
    ) => runner?.view(evidence, phase) ?? currentPhasePlan(evidence, phase, phaseStore);
    const controls = (
      evidence: ReturnType<typeof phaseEvidence>,
      phase: NonNullable<ReturnType<PhaseStore["read"]>>,
      card: PhaseStartCard,
      view = projectPhase(evidence, phase),
    ) =>
      phaseControl(
        phaseStore,
        phase,
        card,
        evidence,
        view,
        () => {
          const stop = view.plan.stops[0];
          if (stop)
            return projectPhase(evidence, {
              ...phase,
              held: [...(phase.held ?? []), { service: stop.service, stopId: stop.id }],
            });
        },
        (repo) => runner?.isDispatching(repo) ?? false,
        chipRedactor.text,
      );
    const liveWords = (
      phase: NonNullable<ReturnType<PhaseStore["read"]>>,
      card: PhaseStartCard,
      evidence: ReturnType<typeof latestPhase>,
    ) => {
      const live = {
        ...phase,
        state: "active" as const,
        authorization: phase.authorization ?? { by: phaseActor, at: Date.now() },
      };
      const { plan, crons } = projectPhase(evidence, live);
      return phaseWords({
        card,
        plan,
        modelRead: !!evidence?.model,
        crons,
        now: evidence?.now ?? new Date(),
        marker: (service) => marker(evidence, service),
        ...(evidence?.model ? { forks: evidence.model.forks } : {}),
      });
    };
    const phaseInterruption = (id: string) =>
      phaseStore.isQuitting()
        ? "SPI Code is quitting. Nothing more is sent."
        : phaseStore.returning(phaseStore.latest(id))
          ? "Read GitHub before continuing the rollout."
          : undefined;
    const phaseOffer = (
      threadId: string,
      kind: PhaseStartCard["kind"],
      evidence: ReturnType<typeof latestPhase>,
      switches = true,
    ) => {
      if (!phasesEnabled) return { refusal: "Rollout phases are disabled." } as const;
      const blocked = phaseInterruption(threadId);
      if (blocked) return { refusal: blocked } as const;
      if (switches && kind === "merge" && options.env.SPI_CODE_ROLLOUT === "0")
        return { refusal: "Rollout merges are disabled." } as const;
      if (switches && kind === "deliver" && options.env.SPI_CODE_SYNC_TEMPLATE === "0")
        return { refusal: "Rollout delivery is disabled." } as const;
      const last = phaseStore.latest(threadId);
      const closed = last && phaseStore.readStored({ threadId, phaseId: last }).phase;
      const ended = closed && endedRefusal(closed.state, closed.supersededBy);
      if (ended) return { refusal: ended } as const;
      const sha = engine.read(threadId).thread.rollout;
      if (!sha || !phaseStore.threadMatches(threadId, sha))
        return { refusal: "No open rollout for this phase in this thread." } as const;
      const live = phaseStore.livePhases().some(({ id }) => {
        const phase = phaseStore.read(id);
        return !!phase && phase.commit.sha === sha && phase.state !== "finished";
      });
      if (live) return { refusal: "This rollout already has a live phase." } as const;
      const computed = phaseDraft(evidence, sha, kind, phaseStore, projectPhase);
      if (!computed) return { refusal: "This rollout commit was not proved by the latest read." };
      const { draft, first, batch } = computed;
      const free = draft.targets.filter(
        ({ repo }) => !cards?.liveCard(repo) && !phaseStore.reservation(repo),
      );
      if (
        kind === "merge" &&
        first &&
        !batch.includes(first) &&
        !free.some(({ service }) => service === first)
      )
        return {
          refusal: `${first} goes first alone and its pull request cannot be merged yet.`,
        } as const;
      return { ...computed, free };
    };
    const views = phaseViews({
      savedSweep: options.savedSweep,
      store: phaseStore,
      project: projectPhase,
      offer: phaseOffer,
      needsRead: (evidence) => runner?.needsRead(evidence) ?? false,
      reservation: (repo) => phaseStore.reservation(repo)?.commit,
      singles: (evidence, phase) =>
        cards
          ? singleDeliveries(evidence, phase, phaseStore.get(phase.id)?.leftOut ?? [], cards)
          : new Map(),
      pendingCard: (id) =>
        !!cards?.listCards().some(({ threadId, state }) => threadId === id && state === "pending"),
      events: (id) => engine.eventsSince(id, 0),
      threads: () => engine.list(),
      off: () =>
        ["SPI_CODE_SYNC_TEMPLATE", "SPI_CODE_ROLLOUT"].filter((name) => options.env[name] === "0"),
    });
    const refreshPhaseSending = () => {
      if (runner) runner.refreshSending(latestPhase());
    };
    const raisePhase = (threadId: string, kind: PhaseStartCard["kind"]) => {
      const offer = phaseOffer(threadId, kind, latestPhase());
      if ("refusal" in offer) throw new Error(offer.refusal);
      const card = phaseStore.raise(threadId, offer.draft, offer.stops);
      options.onThreadsChanged?.();
      return card;
    };
    const rolloutTools: Parameters<typeof rolloutToolOffers>[1] = {
      enabled: () =>
        phasesEnabled && options.env.SPI_CODE_ROLLOUT_PHASES === "1" && !cardAbort.signal.aborted,
      matches: (id, commit) => phaseStore.threadMatches(id, commit),
      snapshot(id, commit) {
        const shown = views.snapshot(id, commit);
        const phaseId = shown?.view.phaseId ?? phaseStore.latest(id);
        const stored = phaseId ? phaseStore.readStored({ threadId: id, phaseId }).phase : undefined;
        const blocked = phaseInterruption(id);
        return {
          ...shown,
          ...(stored ? { stored } : {}),
          ...(blocked ? { blocked } : {}),
          ...(options.env.SPI_CODE_ROLLOUT === "0" ? { mergeDisabled: true as const } : {}),
        };
      },
      events: (id) => engine.eventsSince(id, 0),
      raise: raisePhase,
      pause(id, phaseId) {
        phaseStore.operate("pause", { threadId: id, phaseId, confirmation: "" }, "Copilot");
        refreshPhaseSending();
        options.onThreadsChanged?.();
      },
      failedJobs(stops) {
        const evidence = latestPhase();
        if (!evidence?.targetRead) return;
        return stops.flatMap((stop) => {
          const { job } = failedJob(evidence, stop);
          return job ? [{ stop, job }] : [];
        });
      },
      log(stop, job, budget) {
        return readJobLog(cardExec, stop.repo, job, cardAbort.signal, logText, budget);
      },
      redact: spiRedactor.value,
    };
    const reportCardError = (error: unknown) => {
      if (!cardAbort.signal.aborted) options.onCardError?.(error);
    };
    let wake = Promise.resolve();
    let phaseReads = Promise.resolve();
    let rolloutReadGeneration = 0;
    const reconcileRolloutPhases = (latest = latestPhase) => {
      if (cardAbort.signal.aborted || (!phasesEnabled && !phaseStore.hasCommittedReads())) return;
      phaseReads = phaseReads
        .then(async () => {
          await reconcilePhases(
            phaseStore,
            cardExec,
            latest,
            cardAbort.signal,
            (evidence, phase, plan) => runner?.observe(evidence, phase, plan),
            projectPhase,
            runner &&
              ((evidence, phase) =>
                runner.measureWaits(
                  evidence,
                  phase,
                  () => evidence?.source.facts === latest()?.source.facts,
                )),
          );
          if (!cardAbort.signal.aborted) {
            settleEndedPhases();
            refreshPhaseSending();
          }
        })
        .catch(reportCardError);
      return phaseReads;
    };
    const reconcileAll = (
      covered?: CommittedSweepCoverage,
      coveredMerge?: MergeSweepCoverage,
      scoped = false,
    ) => {
      if (cardAbort.signal.aborted) return;
      if (runner && (scoped || covered || coveredMerge)) {
        const generation = ++rolloutReadGeneration;
        const saved = options.savedSweep();
        const latest = () =>
          generation === rolloutReadGeneration ? phaseEvidence(saved) : undefined;
        wake = wake
          .then(async () => {
            await phaseReads;
            await runner.afterRead(
              latest,
              async () => {
                await reconciler.reconcileAll(covered);
                await mergeReconciler.reconcileAll();
                if (coveredMerge && !cardAbort.signal.aborted)
                  releaseCoveredMergeLanes(cards, coveredMerge);
              },
              (kind) =>
                kind === "merge"
                  ? options.env.SPI_CODE_ROLLOUT !== "0"
                  : options.env.SPI_CODE_SYNC_TEMPLATE !== "0",
              latestPhase,
            );
            if (!cardAbort.signal.aborted) settleEndedPhases();
          })
          .catch(reportCardError);
        return wake;
      }
      if (scoped) return reconcileRolloutPhases();
      const reconciled = Promise.all([
        reconcileRolloutPhases(),
        reconciler.reconcileAll(covered).catch(reportCardError),
        mergeReconciler
          .reconcileAll()
          .finally(() => {
            if (coveredMerge && !cardAbort.signal.aborted)
              releaseCoveredMergeLanes(cards, coveredMerge);
          })
          .catch(reportCardError),
      ]);
      if (!covered && !coveredMerge) return;
      wake = wake
        .then(() => reconciled)
        .then(() => cards.wakeWaiting(cardAbort.signal))
        .catch(reportCardError);
      return wake;
    };
    const offerCardTools = registerCardTools(
      scopes,
      cards,
      options.exec
        ? [
            {
              description: syncTemplateDescription,
              enabled: () => options.env.SPI_CODE_SYNC_TEMPLATE !== "0",
              bind: (request, fork) =>
                syncTemplateTool(
                  { cards, latest: options.savedSweep, exec, forgeCwd },
                  fork,
                  request,
                ),
              execute: syncTemplateSender({
                ...phaseAdmission,
                cards,
                exec: cardExec,
                lanes: () => admissionLanes(options.savedSweep()?.actionEvidence),
                reconcile: (id) => {
                  void reconciler.reconcileCard(id).catch(reportCardError);
                },
                signal: cardAbort.signal,
              }),
            },
            {
              description: mergePrDescription,
              enabled: () => options.env.SPI_CODE_ROLLOUT !== "0",
              bind: (
                request: Parameters<typeof mergePrTool>[2],
                fork: Parameters<typeof mergePrTool>[1],
              ) => mergePrTool({ cards, latest: options.savedSweep }, fork, request),
              execute: mergePrSender({
                ...phaseAdmission,
                cards,
                exec: cardExec,
                lanes: () => admissionLanes(options.savedSweep()?.actionEvidence),
                latest: options.savedSweep,
                reconcile: (id) => {
                  void mergeReconciler.reconcileCard(id).catch(reportCardError);
                },
                signal: cardAbort.signal,
              }),
            },
          ]
        : [],
    );
    const decisions = new Set<Promise<CardDecisionResult>>();
    const silence = phaseSilence(phaseStore);
    const heartbeat = phasesEnabled
      ? setInterval(() => {
          phaseStore.markSeen();
          try {
            silence();
          } catch (error) {
            console.error("Could not check how long GitHub has been unread.", error);
          }
        }, 30_000).unref()
      : undefined;
    const quiesceCards = () => {
      clearInterval(heartbeat);
      reconciler.stop();
      mergeReconciler.stop();
      cardAbort.abort();
      cards.stopWaiting();
    };
    reconcileAll();
    refreshPhaseSending();
    const settlement = setInterval(
      () => {
        try {
          if (engine.autoSettle() > 0) options.onThreadsChanged?.();
          settleEndedPhases();
        } catch (error) {
          console.error("Automatic thread settlement could not finish.", error);
        }
      },
      60 * 60 * 1000,
    );
    settlement.unref();
    /** The thread's own worktree and the commit its branch was cut from; undefined while Asking. */
    const worktreeOf = async (id: string) => {
      const { landsIn } = engine.read(id).thread;
      if (!landsIn || landsIn.target === "asking") return undefined;
      const git = await options.git();
      workspaces ??= options.workspaces(git);
      const prepared = await workspaces.prepareThread(db, scopeFor(id), id, landsIn);
      if (!prepared.ok) throw new Error(prepared.error);
      const { workspace } = prepared;
      if (workspace.kind !== "worktree") throw new Error("The thread has no worktree.");
      const target = {
        clone: workspace.clonePath,
        worktree: { id: workspace.worktreeId, cwd: workspace.cwd },
      };
      return { git, target, base: landsIn.head };
    };
    const identity = options.identity ?? (() => operatorIdentity(options.env));
    let stopping: Promise<void> | undefined;
    return {
      reopen: async (id: string) => {
        (await adapter)?.reopen(id);
      },
      settle: async (id: string) => {
        await (await adapter)?.settle(id);
      },
      changes: async (id: string): Promise<ThreadChanges> => {
        try {
          const at = await worktreeOf(id);
          if (!at) return { state: "asking" };
          const changes = await readChanges(at.git, at.target, at.base);
          const rule = await pathRuleForWorktree(scopeFor(id).id, at.target.worktree.cwd);
          return withPathOwners(changes, rule);
        } catch (error) {
          return { state: "not read", reason: chipRedactor.text(reason(error, "Git failed.")) };
        }
      },
      diff: async (id: string, path: string): Promise<FileDiff> => {
        try {
          const at = await worktreeOf(id);
          if (!at) return { state: "not read", reason: "An Asking thread has no worktree." };
          return await readFileDiff(at.git, at.target, at.base, path);
        } catch (error) {
          return { state: "not read", reason: chipRedactor.text(reason(error, "Git failed.")) };
        }
      },
      publication: async (id: string) => {
        try {
          const summary = engine.read(id);
          const scope = scopeFor(id);
          await mkdir(forgeCwd, { recursive: true, mode: 0o700 });
          const prepared = await preparePublication(
            publicationExec,
            scope,
            summary.thread,
            forgeCwd,
          );
          if (!prepared.ok) return prepared.publication;
          const at = await worktreeOf(id);
          if (!at)
            return {
              state: "not read" as const,
              reason: "The thread's worktree was not available.",
            };
          return await observePublication(
            publicationExec,
            at.git,
            at.target,
            prepared,
            at.base,
            forgeCwd,
          );
        } catch (error) {
          return {
            state: "not read" as const,
            reason: chipRedactor.text(reason(error, "The publish destination failed to read.")),
          };
        }
      },
      publish: async (
        id: string,
        displayedHead: string,
        observedHead: string | null,
        githubConfirmation?: string,
        title?: string,
        updates?: number,
      ) => {
        if (engine.isRunning(id))
          return {
            outcome: "refused" as const,
            reason: "A turn is running. Publish when it finishes.",
          };
        try {
          return await engine.transition(id, async () => {
            const summary = engine.read(id);
            await mkdir(forgeCwd, { recursive: true, mode: 0o700 });
            const prepared = await preparePublication(
              publicationExec,
              scopeFor(id),
              summary.thread,
              forgeCwd,
            );
            if (!prepared.ok)
              return {
                outcome: "refused" as const,
                reason:
                  prepared.publication.state === "unavailable" ||
                  prepared.publication.state === "not read"
                    ? prepared.publication.reason
                    : "An Asking thread has nothing to push.",
              };
            const at = await worktreeOf(id);
            if (!at || !summary.thread.landsIn || summary.thread.landsIn.target === "asking")
              return { outcome: "refused" as const, reason: "The thread has no worktree." };
            const result = await publishChanges(
              publicationExec,
              at.git,
              at.target,
              id,
              title ?? summary.thread.title,
              summary.thread.landsIn.head,
              displayedHead,
              observedHead,
              prepared,
              forgeCwd,
              githubConfirmation,
              title ? { message: title, identity } : undefined,
              updates,
            );
            if (result.pushedHead) {
              const { remote } = prepared.publication;
              engine.publish(id, {
                head: result.pushedHead,
                branch: prepared.publication.branch,
                ...(remote === "origin" ? { remote } : {}),
                ...(remote === "operator" ? { remote: "operator-fork" as const } : {}),
                ...(result.opened ? { opened: result.opened } : {}),
                ...(result.request ? { request: result.request } : {}),
              });
              options.onThreadsChanged?.();
            }
            return result.publication;
          });
        } catch (error) {
          return {
            outcome: "failed" as const,
            reason: chipRedactor.text(reason(error, "Publishing failed.")),
          };
        }
      },
      engine,
      cards,
      phases: phaseStore,
      raisePhase,
      decidePhase(input: PhaseDecision) {
        if (!phasesEnabled) throw new Error("Rollout phases are disabled.");
        const card = phaseStore.get(input.phaseId);
        if (card?.kind === "merge" && options.env.SPI_CODE_ROLLOUT === "0")
          throw new Error("Rollout merges are disabled.");
        const sha = engine.read(input.threadId).thread.rollout;
        const evidence = latestPhase();
        const draft =
          card?.threadId === input.threadId && evidence?.targetRead
            ? evidence.model?.target.sha === sha
              ? phaseDraft(evidence, sha, card.kind, phaseStore, projectPhase)?.draft
              : null
            : undefined;
        const phase =
          card?.threadId === input.threadId ? phaseStore.read(input.phaseId) : undefined;
        const words = card && phase && liveWords(phase, card, evidence);
        const revision =
          words && (words.order === "not-read" || words.sync === "not-read")
            ? null
            : words?.revision;
        try {
          return phaseStore.decide(input, draft, phaseActor, revision);
        } finally {
          refreshPhaseSending();
          options.onThreadsChanged?.();
        }
      },
      operatePhase(action: Parameters<PhaseStore["operate"]>[0], input: PhaseOperatorInput) {
        if (!phasesEnabled) throw new Error("Rollout phases are disabled.");
        const {
          phase: { card },
        } = phaseStore.readStored({ threadId: input.threadId, phaseId: input.phaseId });
        const phase = phaseStore.read(input.phaseId);
        if (!phase) throw new Error("Unknown phase in this thread.");
        const evidence = latestPhase();
        const view = projectPhase(evidence, phase);
        const raised = controls(evidence, phase, card, view)?.card;
        const way = action === "supersede" ? "move-to" : action;
        if (
          input.stopId !== undefined ||
          ["hold", "keep-waiting", "read-again", "finish-first", "supersede"].includes(action) ||
          (action === "end" && raised)
        ) {
          if (
            !raised ||
            (raised.kind !== "stop" && raised.kind !== "newer-commit") ||
            raised.id !== input.stopId ||
            !raised.ways.some((offered) => offered === way)
          )
            throw new Error("This rollout choice is no longer offered.");
        }
        const newer = raised?.kind === "newer-commit" ? raised.newer.sha : undefined;
        const stop = action === "hold" && view.stops.find(({ id }) => id === input.stopId);
        const retirements =
          phase && stop
            ? projectPhase(evidence, {
                ...phase,
                held: [...(phase.held ?? []), { service: stop.service, stopId: stop.id }],
              }).plan.waiting.filter(({ retire }) => retire?.code === "held")
            : [];
        phaseStore.operate(
          action,
          input,
          phaseActor,
          action === "hold" ? view.stops : view.plan.stops,
          newer,
          retirements,
          view.limits.find(({ id }) => id === input.stopId),
          action === "end" || action === "supersede"
            ? closingCount(evidence, phase, view.plan, phaseStore)
            : undefined,
        );
        const openedThreadId =
          action === "supersede" && newer ? rolloutThread(engine, newer) : undefined;
        if (action === "read-again") {
          void (options.requestSweep?.() ?? Promise.resolve(false))
            .then((read) => {
              if (!read) return reconcileRolloutPhases();
            })
            .catch(reportCardError);
        }
        settleEndedPhases();
        refreshPhaseSending();
        options.onThreadsChanged?.();
        return openedThreadId;
      },
      readPhase(input: { threadId: string; phaseId?: string | undefined }) {
        if (!phasesEnabled) throw new Error("Rollout phases are disabled.");
        const phaseId = input.phaseId ?? phaseStore.latest(input.threadId);
        if (!phaseId) throw new Error("No rollout phase in this thread.");
        const stored = phaseStore.readStored({ threadId: input.threadId, phaseId });
        const evidence = latestPhase();
        const { card } = stored.phase;
        const result = {
          ...stored,
          phase: {
            ...stored.phase,
            targets: stored.phase.targets.map((target) =>
              target.reason === undefined
                ? target
                : {
                    ...target,
                    reason: targetReason(
                      target.reason,
                      card.commit.label,
                      marker(evidence, target.service),
                    ),
                  },
            ),
          },
        };
        const phase = phaseStore.read(phaseId);
        if (
          !phase ||
          !["not-approved", "active", "paused", "finished"].includes(result.phase.state)
        )
          return result;
        const raised = controls(evidence, phase, card);
        return {
          ...result,
          words: liveWords(phase, card, evidence),
          ...(raised ? { raised } : {}),
        };
      },
      reconcileRolloutPhases,
      needsRolloutRead: () => runner?.needsRead(latestPhase()) ?? false,
      async pauseRolloutForQuit() {
        const paused = runner?.pauseForQuit();
        if (!paused) phaseStore.pauseSending();
        if (phasesEnabled) engine.cancelHostTurns();
        if (paused) return paused;
        options.onThreadsChanged?.();
      },
      cancelRolloutQuit() {
        if (runner) return runner.cancelQuit(latestPhase);
        phaseStore.cancelQuit();
        options.onThreadsChanged?.();
      },
      rolloutPower(asleep: boolean) {
        phaseStore.power(asleep);
        if (asleep && phasesEnabled) engine.cancelHostTurns();
        refreshPhaseSending();
        options.onThreadsChanged?.();
        if (!asleep) void options.requestSweep?.().catch(reportCardError);
      },
      rollouts(threadId: string): ThreadRollouts {
        const thread = engine.list().find(({ id }) => id === threadId)?.thread;
        const empty = { threadId, boards: [], sync: false, merge: false };
        if (!thread) return empty;
        const all = cards.listCards();
        const templateThread = thread.scope === "template";
        if (
          !templateThread &&
          !all.some((card) => card.threadId === threadId && rolloutCardTarget(card))
        )
          return empty;
        const saved = options.savedSweep();
        const sweep = saved?.actionEvidence;
        const forks = sweep?.context.fleet.forks ?? scopes.fleetForks();
        const { load } = admissionLanes(sweep);
        let laneRoom: RolloutBoard["laneRoom"] = "not read";
        if (load && !load.unread) {
          const { cap } = load;
          try {
            laneRoom =
              cap === null
                ? "no lane cap set"
                : {
                    available: Math.max(0, cap - occupiedLanes(load, { cards, ...phaseAdmission })),
                    cap,
                  };
          } catch (error) {
            console.error("Could not count the rollout board's lanes.", error);
          }
        }
        const liveRepos = new Set(
          forks.filter(({ repo }) => cards.liveCard(repo)).map(({ repo }) => repo.toLowerCase()),
        );
        const offers = new Set(offerCardTools(thread).map(({ description }) => description.name));
        let phase: RolloutPhaseView | undefined;
        if (phasesEnabled && templateThread && thread.rollout)
          try {
            phase = views.view(threadId, thread.rollout);
          } catch (error) {
            console.error("Could not project the rollout thread's phase.", error);
          }
        const scope = scopes.lookup(thread.scope);
        const fork = scope && scopes.fleetFork(scope);
        return {
          threadId,
          boards: projectRolloutBoards({
            cards: all,
            threadId,
            forks,
            templateThread,
            rollout: thread.rollout,
            sweep: sweep && {
              ...sweep,
              dispatched: dispatchedTemplateForks(cards, sweep.facts, sweep.reads),
            },
            laneRoom,
            readAt: saved?.view.sweptAt,
            liveRepos,
          }),
          sync: offers.has("sync_template"),
          merge: offers.has("merge_pr"),
          ...(fork ? { fork } : {}),
          ...(phase ? { phase } : {}),
        };
      },
      phaseRows() {
        if (!phasesEnabled) return;
        try {
          return views.rows();
        } catch (error) {
          console.error("Could not project the rollout threads' phases.", error);
        }
      },
      async decideCard(input: CardDecision): Promise<CardDecisionResult> {
        if (cardAbort.signal.aborted)
          return {
            threadId: input.threadId,
            cardId: input.cardId,
            decided: false,
            reason: "The host is stopping.",
          };
        const pending = cards.decide(input);
        decisions.add(pending);
        try {
          return await pending;
        } finally {
          decisions.delete(pending);
        }
      },
      reconcileAll,
      dispatched: (facts: Facts, reads: SweepReads) => dispatchedTemplateForks(cards, facts, reads),
      chip: async (id: string) =>
        id.startsWith(FINDING_PREFIX)
          ? packFinding(engine, id, spiRedactor)
          : chipFromSweep(options.savedSweep, id, spiRedactor),
      redact: chipRedactor.text,
      land: async (id: string, request: Parameters<ScopeWorkspaces["land"]>[3]) => {
        return engine.transition(id, async () => {
          const git = await options.git();
          workspaces ??= options.workspaces(git);
          const result = await workspaces.land(db, scopeFor(id), id, request, {
            name: engine.read(id).thread.title,
          });
          if (!result.ok) return result;
          try {
            const scope = scopeFor(id);
            const landingRequest =
              result.landsIn.target === "request" && scope.kind !== "program"
                ? requestFromLanding(result.landsIn, scope)
                : undefined;
            engine.land(id, result.landsIn, landingRequest);
          } catch (error) {
            await result.undo?.();
            throw error;
          }
          return result;
        });
      },
      discard: async (id: string): Promise<DiscardOutcome> => {
        try {
          return await engine.transition(id, async (): Promise<DiscardOutcome> => {
            const { landsIn, pushedHead } = engine.read(id).thread;
            if (!landsIn || landsIn.target === "asking")
              return { outcome: "refused", reason: "The thread has no branch to discard." };
            if (pushedHead) return { outcome: "refused", reason: PUSHED };
            const git = await options.git();
            workspaces ??= options.workspaces(git);
            const clone = workspaces.cloneOf(db, id);
            const pushed = clone && (await pushedUnrecorded(git, { clone }, landsIn));
            if (pushed) return { outcome: "refused", reason: chipRedactor.text(pushed) };
            const { branch } = await workspaces.rollbackLanding(db, id);
            engine.discard(id, branch);
            options.onThreadsChanged?.();
            return { outcome: "discarded", branch };
          });
        } catch (error) {
          return { outcome: "failed", reason: chipRedactor.text(reason(error, "Git failed.")) };
        }
      },
      delete: async (id: string) => {
        return engine.transition(id, async () => {
          const git = await options.git();
          workspaces ??= options.workspaces(git);
          const activeWorkspaces = workspaces;
          const deleted = engine.delete(id, () => {
            const kept = activeWorkspaces.keepWorktree(db, id);
            cards.deleteThread(id);
            phaseStore.deleteThread(id);
            queueDeletion(id);
            return kept;
          });
          refreshPhaseSending();
          return deleted;
        });
      },
      close: () => {
        clearInterval(settlement);
        quiesceCards();
        if (lock.isOpen) lock.close();
      },
      stop: () => {
        quiesceCards();
        stopping ??= Promise.resolve()
          .then(async () => {
            clearInterval(settlement);
            const cardResults = await Promise.allSettled([...decisions, wake, phaseReads]);
            const results = await Promise.allSettled([
              engine.shutdown(),
              adapter?.then((instance) => instance.stop()),
            ]);
            const failure = [...cardResults, ...results].find(
              (result) => result.status === "rejected",
            );
            if (failure) throw failure.reason;
          })
          .finally(() => {
            if (lock.isOpen) lock.close();
          });
        return stopping;
      },
    };
  } catch (error) {
    lock.close();
    throw error;
  }
}
