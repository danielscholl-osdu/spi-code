// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Tool } from "@microsoft/copilot-sdk";
import type {
  CardDecision,
  CardDecisionResult,
  RequestChecks,
  RolloutPage,
} from "@spi-code/contracts";
import type { Exec, ExecOptions, Facts, SweepReads } from "@spi-code/core";
import {
  accessModeOf,
  type RuntimeEvents,
  ThreadEngine,
  type ThreadPush,
  type ToolOutputRedactor,
  type TurnRequest,
  type WorkspacePreparation,
} from "@spi-code/threads";
import { MergePrReconciler } from "../cards/merge-pr-reconcile.js";
import { CardStore } from "../cards/store.js";
import {
  type CommittedSweepCoverage,
  SyncTemplateReconciler,
} from "../cards/sync-template-reconcile.js";
import type { CopilotRuntime } from "../copilot/runtime.js";
import { liveText, profiles, remember, rememberEnvironment } from "../exec/live-redactor.js";
import { readSendCredential, type SendExec, sendExec } from "../exec/send-credential.js";
import { givesEndings, holdUndelivered, noticeOf } from "../jobs/delivery.js";
import { SpiJobs } from "../jobs/spi-jobs.js";
import { shellRunner } from "../jobs/spi-process.js";
import { jobOffers } from "../jobs/tools.js";
import type { CommitIdentity, PrivilegedGit } from "../scopes/git.js";
import type { ScopeRegistry } from "../scopes/registry.js";
import type { ScopeWorkspaces } from "../scopes/workspace.js";
import { glabEnv } from "../setup/status.js";
import {
  dispatchedTemplateForks,
  type MergeSweepCoverage,
  releaseCoveredMergeLanes,
} from "../sweep/template-dispatch.js";
import { ghOffer, ownRequest } from "../tools/gh.js";
import { GitHubChecks } from "../tools/gh-checks.js";
import type { LogRedactor } from "../tools/log-credentials.js";
import { type OpenRequest, openRequestOffer } from "../tools/open-request.js";
import { rolloutStatusOffers } from "../tools/rollout-status.js";
import { runLogOffers } from "../tools/run-log.js";
import { spiGuideTool } from "../tools/spi-guide.js";
import { spiReadTools, spiToolProvider } from "../tools/spi-reads.js";
import {
  BRANCH_BASES,
  CONTINUE_ON_BRANCH,
  type StartBranch,
  startBranchOffers,
} from "../tools/start-branch.js";
import { updatePlanOffers } from "../tools/update-plan.js";
import { type AskingTurnWorkspace, CopilotThreadAdapter } from "./adapter.js";
import { type FileDiff, readChanges, readFileDiff, type ThreadChanges } from "./changes.js";
import { pathRuleForWorktree, withPathOwners } from "./changes-owner.js";
import { chipFromSweep } from "./context/draft.js";
import { FINDING_PREFIX, packFinding } from "./context/finding.js";
import { readGuides } from "./context/guides.js";
import { chipAttachments, threadContext } from "./context/provider.js";
import { redactSpiText, type SpiRedactor } from "./context/redaction.js";
import type { LatestSweep } from "./context/sweep.js";
import { rerunEvents } from "./events.js";
import { operatorIdentity } from "./identity.js";
import {
  observePublication,
  PUSHED,
  type PublicationOutcome,
  preparePublication,
  publishChanges,
  pushedUnrecorded,
  requestFromLanding,
} from "./publication.js";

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
  /** The PATH a command runs with: the operator's own, then the app's tools. */
  commandPath?: () => Promise<string | undefined>;
  /** How long a call waits for its command; the job runner's own limit when omitted. */
  commandWaitMs?: number;
  /** The operator's name and email for a commit; undefined when they are not known. */
  identity?: () => Promise<CommitIdentity | undefined>;
  onThreadsChanged?: () => void;
  /** What the Rollout page shows; undefined until GitHub has been read. */
  rolloutPage?: () => RolloutPage | undefined;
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
    const cardExec = sendExec(exec, forgeCwd, cardAbort.signal);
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
    const jobs = new SpiJobs(
      db,
      shellRunner(options.env, options.commandPath),
      options.commandWaitMs,
      () => {
        if (!cardAbort.signal.aborted) options.onThreadsChanged?.();
      },
      (threadId, jobId) => engine.jobDelivery(threadId, jobId),
    );
    const jobApprovals = new Map<string, RuntimeEvents>();
    const commandOffers = jobOffers(
      jobs,
      ({ threadId, turnId }) => ({
        supervised: accessModeOf(engine.read(threadId).thread) !== "auto-accept-edits",
        events: jobApprovals.get(turnId),
      }),
      async (id) => (await worktreeOf(id))?.target.worktree.cwd ?? threadFolder(id),
    );
    let workspaces: ScopeWorkspaces | undefined;
    let cards: CardStore | undefined;
    const guides = () => readGuides(dirname(storePath));
    const tools = (scope?: string) => [
      ...spiReadTools(options.savedSweep, spiRedactor, undefined, () => cards, scope),
      spiGuideTool(spiRedactor, guides()),
    ];
    const rolloutPage = () => options.rolloutPage?.();
    const checks = new GitHubChecks(cardExec, forgeCwd);
    const github = ghOffer(
      checks,
      jobs,
      () => scopes.githubRepos(),
      (id) => engine.read(id).thread,
    );
    const turnTools = spiToolProvider(tools, (thread) => [
      ...commandOffers.map((offer) => givesEndings(offer, () => engine)),
      openRequestOffer((turn, details) => publish(turn.threadId, { turn, ...details })),
      ...updatePlanOffers,
      givesEndings(github, () => engine),
      ...startBranchOffers(scopes.lookup(thread.scope), startBranch),
      ...rolloutStatusOffers({ page: rolloutPage, redact: spiRedactor.value }),
      ...runLogOffers(scopes.lookup(thread.scope), () => scopes.list(), {
        latest: options.savedSweep,
        page: rolloutPage,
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
    const startBranch: StartBranch = ({ threadId, turnId, signal }, { base, name }) =>
      engine.landInTurn(threadId, turnId, async (record) => {
        const { landsIn, pushedHead, title } = engine.read(threadId).thread;
        const landing = landsIn?.target === "asking" ? undefined : landsIn;
        const target = BRANCH_BASES[base];
        if (landing?.target === "request")
          throw new Error(
            `${landing.branch} is an open request's branch, so another destination is a new thread.`,
          );
        const pushed = `${landing?.branch} was pushed, so another destination is a new thread.`;
        if (landing && pushedHead) throw new Error(pushed);
        if (landing?.target === target)
          return { branch: landing.branch, already: true, moves: branched.has(turnId) };
        const git = await options.git();
        workspaces ??= options.workspaces(git);
        const clone = workspaces.cloneOf(db, threadId);
        const held = async () => {
          if (!landing || !clone) return "The thread's recorded worktree is unavailable.";
          const found = await pushedUnrecorded(git, { clone }, landing);
          if (found === PUSHED || engine.read(threadId).thread.pushedHead) return pushed;
          return (
            found ?? (jobs.busy(threadId) ? "A job of this thread is still running." : undefined)
          );
        };
        const result = await workspaces.land(
          db,
          scopeFor(threadId),
          threadId,
          { target },
          {
            signal,
            name: name ? chipRedactor.text(name) : title,
            ...(landing ? { replaces: { landing, held, record } } : {}),
          },
        );
        if (!result.ok || result.landsIn.target === "asking") {
          const why = chipRedactor.text(result.ok ? "No branch was started." : result.error);
          throw new Error(
            landing
              ? `The restart was refused, and this thread stays on ${landing.branch}. ${why}`
              : why,
          );
        }
        if (!landing)
          try {
            record(result.landsIn);
          } catch (error) {
            await result.undo?.();
            throw error;
          }
        branched.add(turnId);
        options.onThreadsChanged?.();
        return {
          branch: result.landsIn.branch,
          moves: true,
          ...(landing ? { left: { branch: landing.branch, worktree: landing.worktree } } : {}),
        };
      });
    /** The thread's own folder in the app's data, where nothing of a repository is kept. */
    const threadFolder = async (id: string) => {
      const folder = join(await (await options.git()).dataRoot(), "thread-temp", id);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      return realpath(folder);
    };
    /** Why a turn has no copy of its repository, by turn id. */
    const notCopied = new Map<string, string>();
    const resolveWorkspace = async (
      { threadId, turnId, thread, signal }: TurnRequest,
      preparation: WorkspacePreparation,
    ): Promise<AskingTurnWorkspace> => {
      const scope = scopes.lookup(thread.scope);
      if (!scope) throw new Error("Thread scope is unavailable.");
      const git = await options.git();
      workspaces ??= options.workspaces(git);
      const { landsIn } = thread;
      const prepared = await workspaces.prepareThread(db, scope, threadId, landsIn, {
        signal,
        onPrepare: ({ phase, operation, error }) =>
          phase === "started"
            ? preparation.started(operation)
            : preparation.finished(error && copyFailure(error)),
      });
      signal.throwIfAborted();
      const asking = !landsIn || landsIn.target === "asking";
      if (!prepared.ok) {
        if (!asking) throw new Error(prepared.error);
        notCopied.set(turnId, copyFailure(prepared.error));
      }
      const tempPath = await threadFolder(threadId);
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
      guides,
      notCopied: (turnId) => {
        const failure = notCopied.get(turnId);
        notCopied.delete(turnId);
        return failure;
      },
    });
    /** The turns in which Copilot started the thread's branch, which go on in its worktree. */
    const branched = new Set<string>();
    const publicationApprovals = new Map<string, RuntimeEvents["requestApproval"]>();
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
          jobApprovals.set(input.turnId, events);
          publicationApprovals.set(input.turnId, events.requestApproval);
          try {
            let stopped = await runtime.run(input, events);
            while (!stopped && branched.delete(input.turnId)) {
              input.signal.throwIfAborted();
              events.rerun();
              const request = {
                ...input,
                thread: engine.read(input.threadId).thread,
                message: { ...input.message, prompt: CONTINUE_ON_BRANCH, attachments: [] },
              };
              stopped = await runtime.run(
                {
                  ...request,
                  workspace: await resolveWorkspace(request, { started() {}, finished() {} }),
                  context: context.prepare(request),
                  tools: turnTools.offer(request),
                },
                events,
              );
            }
            return stopped;
          } finally {
            jobApprovals.delete(input.turnId);
            branched.delete(input.turnId);
            publicationApprovals.delete(input.turnId);
          }
        },
      },
      workspace: { resolve: resolveWorkspace },
      context,
      tools: turnTools,
      hasRunningJob: (id) => jobs.busy(id) !== undefined,
      jobResult: (id, jobId) => {
        const job = jobs.get(id, jobId);
        return job?.state === "ended" ? job.result : undefined;
      },
      ...(options.onThreadsChanged ? { onHostTurnChanged: options.onThreadsChanged } : {}),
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
      recoverDeletedThread: queueDeletion,
    });
    holdUndelivered(jobs.ledger, engine);
    const stopJobNotices = jobs.onEnded((job) => engine.postJobNotice(job.threadId, noticeOf(job)));
    cards = new CardStore(db, engine, spiRedactor.value, options.onThreadsChanged, (card) => {
      if (card.tool === "sync_template" || card.tool === "merge_pr")
        void options.requestSweep?.().catch(() => {
          if (!cardAbort.signal.aborted)
            console.error("Could not request a sweep after a template write.");
        });
    });
    const reconciler = new SyncTemplateReconciler(cards, cardExec);
    const mergeReconciler = new MergePrReconciler(cards, cardExec);
    const reportCardError = (error: unknown) => {
      if (!cardAbort.signal.aborted) options.onCardError?.(error);
    };
    let wake = Promise.resolve();
    const reconcileAll = (covered?: CommittedSweepCoverage, coveredMerge?: MergeSweepCoverage) => {
      if (cardAbort.signal.aborted) return;
      const reconciled = Promise.all([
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
    const decisions = new Set<Promise<CardDecisionResult>>();
    const quiesceCards = () => {
      reconciler.stop();
      mergeReconciler.stop();
      cardAbort.abort();
      cards.stopWaiting();
      stopJobNotices();
    };
    reconcileAll();
    const settlement = setInterval(
      () => {
        try {
          if (engine.autoSettle() > 0) options.onThreadsChanged?.();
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
    const pushedTo = (id: string) => {
      const pushes = engine
        .eventsSince(id, 0)
        .flatMap((event) => (event.type === "thread.pushed" ? [event.remote] : []));
      return pushes[pushes.length - 1];
    };
    const identity = options.identity ?? (() => operatorIdentity(options.env));
    const publish = async (
      id: string,
      input:
        | ({ turn: TurnRequest } & Parameters<OpenRequest>[1])
        | {
            head: string;
            remoteHead: string | null;
            githubConfirmation: string | undefined;
            title: string | undefined;
            updates: number | undefined;
          },
    ): Promise<PublicationOutcome> => {
      const copilot = "turn" in input ? input : undefined;
      const operator = "head" in input ? input : undefined;
      if (operator && engine.isRunning(id))
        return { outcome: "refused", reason: "A turn is running. Publish when it finishes." };
      const action = async (
        recordPush: (publication: ThreadPush) => void,
      ): Promise<PublicationOutcome> => {
        const summary = engine.read(id);
        const atLanding = summary.thread.landsIn;
        if (!atLanding || atLanding.target === "asking")
          return { outcome: "refused", reason: "An Asking thread has nothing to push." };
        await mkdir(forgeCwd, { recursive: true, mode: 0o700 });
        const prepared = await preparePublication(
          publicationExec,
          scopeFor(id),
          summary.thread,
          forgeCwd,
          pushedTo(id),
        );
        if (!prepared.ok)
          return {
            outcome: "refused",
            reason:
              "reason" in prepared.publication
                ? prepared.publication.reason
                : "The thread has no worktree.",
          };
        const at = await worktreeOf(id);
        if (!at) return { outcome: "refused", reason: "The thread has no worktree." };
        const message = copilot?.message ?? operator?.title;
        const result = await publishChanges(
          publicationExec,
          at.git,
          at.target,
          id,
          input.title ?? summary.thread.title,
          at.base,
          operator?.head,
          operator?.remoteHead,
          prepared,
          forgeCwd,
          operator?.githubConfirmation,
          message ? { message, identity } : undefined,
          operator?.updates,
          copilot && {
            body: copilot.body,
            signal: copilot.turn.signal,
            approve: async (detail) => {
              if (accessModeOf(engine.read(id).thread) === "auto-accept-edits") return true;
              return (
                (await publicationApprovals.get(copilot.turn.turnId)?.({
                  approvalId: randomUUID(),
                  kind: "publication",
                  detail,
                })) ?? false
              );
            },
          },
        );
        if (result.pushedHead) {
          const { remote, branch } = prepared.publication;
          recordPush({
            head: result.pushedHead,
            branch,
            ...(copilot ? { by: "copilot" as const } : {}),
            ...(remote === "origin" ? { remote } : {}),
            ...(remote === "operator" ? { remote: "operator-fork" as const } : {}),
            ...(result.opened ? { opened: result.opened } : {}),
            ...(result.request ? { request: result.request } : {}),
          });
          options.onThreadsChanged?.();
        }
        return result.publication;
      };
      try {
        return copilot
          ? await engine.publishInTurn(id, copilot.turn.turnId, action)
          : await engine.transition(id, () =>
              action((publication) => engine.publish(id, publication)),
            );
      } catch (error) {
        return {
          outcome: "failed",
          reason: chipRedactor.text(reason(error, "Publishing failed.")),
        };
      }
    };
    let stopping: Promise<void> | undefined;
    return {
      jobs,
      /** The thread's own request as its forge has it now. GitLab is not read. */
      requestChecks: async (threadId: string): Promise<RequestChecks> => {
        const own = ownRequest(engine.read(threadId).thread);
        if (own?.forge !== "github") return { threadId, request: own ?? null, read: null };
        const pull = { repo: own.repository, number: own.number };
        const { read, ...facts } = await checks.request(pull, cardAbort.signal);
        return { threadId, request: { ...own, ...facts }, read };
      },
      reopen: async (id: string) => {
        (await adapter)?.reopen(id);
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
            pushedTo(id),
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
      publish: (
        id: string,
        head: string,
        remoteHead: string | null,
        githubConfirmation?: string,
        title?: string,
        updates?: number,
      ) => publish(id, { head, remoteHead, githubConfirmation, title, updates }),
      engine,
      cards,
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
          if (jobs.busy(id))
            return { outcome: "refused", reason: "Wait for the job to finish before discarding." };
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
        if (jobs.busy(id)) throw new Error("Wait for the job to finish before deleting.");
        return engine.transition(id, async () => {
          const git = await options.git();
          workspaces ??= options.workspaces(git);
          const activeWorkspaces = workspaces;
          return engine.delete(id, () => {
            const kept = activeWorkspaces.keepWorktree(db, id);
            cards.deleteThread(id);
            queueDeletion(id);
            return kept;
          });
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
            const cardResults = await Promise.allSettled([...decisions, wake]);
            const results = await Promise.allSettled([
              engine.shutdown(),
              jobs.close(),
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
