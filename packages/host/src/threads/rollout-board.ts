// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type Card,
  type RolloutBoard,
  type RolloutBoardRow,
  rolloutCardTarget,
} from "@spi-code/contracts";
import {
  buildModel,
  type CoreContext,
  type Facts,
  forkFacts,
  githubUrl,
  projectTemplateMerges,
  type ReadRecord,
  type RolloutFork,
  type RunFact,
  SWEEP_MS,
  type SweepReads,
  TEMPLATE_REPO,
  templateDispatchRunId,
  templatePosition,
  VERIFY_WORDS,
  verifyWait,
} from "@spi-code/core";
import { pressedTemplateMerges } from "../sweep/template-dispatch.js";

type Merge = ReturnType<typeof projectTemplateMerges>["pullRequests"][number];
type Required = Merge["evidence"]["requiredChecks"];
type Fork = { id: string; repo: string };
type Sweep = {
  facts: Facts;
  context: CoreContext;
  reads: SweepReads;
  modelReads?: SweepReads | undefined;
  dispatched?: Record<string, string> | undefined;
};
type Board = RolloutBoard & { cardIds: string[] };
const NOT_READ = "not read";
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const LIVE: ReadonlySet<string> = new Set([
  "pending",
  "waiting",
  "approved",
  "executing",
  "unknown",
]);
const TERMINAL: ReadonlySet<string> = new Set([
  "binding failed",
  "declined",
  "not applied",
  "invalidated",
]);
const REVIEW_HOLDS: ReadonlySet<string> = new Set(["needs review", "merge state BLOCKED"]);

function checkCount(required: Required): RolloutBoardRow["checks"] {
  if (
    !Array.isArray(required) ||
    required.some(({ state }) => state === NOT_READ || state === "source not proved")
  )
    return NOT_READ;
  return {
    green: required.filter(({ state }) => state === "green").length,
    total: required.length,
  };
}

function reasonNotRead(merge: Merge): string | undefined {
  const { requiredChecks, approvalAtHead, reviewDecision } = merge.evidence;
  const unread = merge.bindingHolds.filter(({ unread }) => unread);
  if (unread.length) return [...new Set(unread.map(({ reason }) => reason))].join(". ");
  if (merge.read === NOT_READ) return "pull request not read";
  if (checkCount(requiredChecks) === NOT_READ) return "required checks not read";
  if (reviewDecision === NOT_READ) return "review decision not read";
  if (approvalAtHead === NOT_READ) return "bound approval not read";
}

function prEvidence({ evidence }: Merge): string[] {
  const details: string[] = [];
  if (evidence.base !== NOT_READ) details.push(`base ${evidence.base}`);
  if (Array.isArray(evidence.requiredChecks)) {
    for (const check of evidence.requiredChecks) {
      const apps = "sources" in check ? check.sources.length : 0;
      const note = "detail" in check && check.detail ? ` (${check.detail})` : "";
      details.push(
        `${check.context}: ${check.state}${apps > 1 ? ` from ${apps} apps` : ""}${note}`,
      );
    }
  }
  if (evidence.approvalAtHead === true) details.push("approved at this head");
  for (const { context, status } of evidence.unrequiredChecks)
    details.push(`${context}: ${status.toLowerCase().replaceAll("_", " ")} (not required)`);
  return details;
}

function positionFor(marker: string | undefined, target: string, history: string[], main?: string) {
  if (!marker || !COMMIT.test(marker)) return undefined;
  if (marker === target || marker === main) return 0;
  return templatePosition({ history, target: { sha: target, at: "", label: target } }, marker);
}

function fresh(records: readonly ReadRecord[], now: number) {
  const latest = Math.max(...records.map(({ observedAt }) => Date.parse(observedAt)));
  return (
    Number.isFinite(latest) &&
    latest <= now &&
    now - latest <= 2 * SWEEP_MS &&
    records
      .filter(({ observedAt }) => Date.parse(observedAt) === latest)
      .every(
        (read) =>
          !read.inferred &&
          read.failure === undefined &&
          read.retainedFrom === undefined &&
          read.completeness.kind === "complete",
      )
  );
}

function prLink(repo: string, number: number) {
  return { number, url: githubUrl(repo, `/pull/${number}`) };
}

function prNumber(card: Card | undefined) {
  const args = card?.args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  const { number } = args;
  if (typeof number === "number" && Number.isSafeInteger(number) && number > 0) return number;
}

function syncResult(card: Card | undefined, sweep: Sweep | undefined, repo: string, now: number) {
  if (!card) return undefined;
  const url = card.outcome?.runUrl;
  const runId = url && templateDispatchRunId(repo, url);
  const listed =
    sweep &&
    !sweep.facts.runs.error &&
    fresh(
      (sweep.reads.runs ?? []).filter(
        ({ source, object }) =>
          source === repo && (object === "template-runs" || object === "fork-runs"),
      ),
      now,
    );
  const run =
    listed && runId && sweep.facts.runs.data?.[repo]?.template.find(({ id }) => id === runId);
  const active = !!run && run.status !== "completed";
  const completion = (run && !active ? run.conclusion : undefined) ?? card.outcome?.workflowResult;
  const result = active ? run.status.replaceAll("_", " ") : completion;
  const failed = completion && completion.toLowerCase() !== "success" ? completion : undefined;
  return {
    active,
    failed,
    ...(runId ? { url } : {}),
    result: result || (card.state === "applied" ? "not read yet" : card.state),
  };
}

function classify(
  card: Card | undefined,
  merge: Merge | undefined,
  position: number | undefined,
  read: boolean,
  completed: "Done" | "Merged, verifying" | undefined,
  active: boolean,
  failed: string | undefined,
  live: boolean,
  canSync: boolean,
  canMerge: boolean,
  after: readonly string[] | undefined,
): Pick<RolloutBoardRow, "group" | "reason" | "action"> {
  const onTarget = position === 0;
  if (!read || (!completed && merge && position === undefined))
    return { group: "Not read", reason: "not read" };
  if (completed) return { group: completed };
  const unread = merge && onTarget && reasonNotRead(merge);
  if (unread) return { group: "Not read", reason: unread };
  const reviewOnly =
    merge?.evidence.reviewDecision === "REVIEW_REQUIRED" &&
    merge.bindingHolds.every(
      (hold) => REVIEW_HOLDS.has(hold.reason) || merge.rolloutHolds.includes(hold),
    );
  const rolloutHolds = onTarget ? merge?.rolloutHolds.filter(({ unread }) => !unread) : undefined;
  const orderReason = after?.length ? `merges after ${after.join(", ")}` : undefined;
  const reason = rolloutHolds
    ?.map((hold) => hold.reason)
    .filter((text) => text !== orderReason)
    .join(". ");
  const rolloutReason = reason ? { reason } : {};
  if (card?.state === "unknown") return { group: "Not read", reason: "outcome not known" };
  if (card?.state === "pending") return { group: "Waiting for you", ...rolloutReason };
  if (card?.state === "waiting") return { group: "Held", ...rolloutReason };
  if (card && LIVE.has(card.state)) return { group: "Running" };
  if (onTarget && rolloutHolds?.length && !reviewOnly) return { group: "Held", ...rolloutReason };
  if (active) return { group: "Running", ...(!merge ? { reason: "PR not read yet" } : {}) };
  if (card && TERMINAL.has(card.state)) {
    const action = live
      ? undefined
      : card.tool === "merge_pr" && onTarget && canMerge && merge?.eligible
        ? "merge"
        : canSync
          ? "sync"
          : undefined;
    return {
      group: "Held",
      reason: card.outcome?.reason ?? card.state,
      ...(action ? { action } : {}),
    };
  }
  if (!merge && failed)
    return { group: "Held", reason: failed, ...(canSync && !live ? { action: "sync" } : {}) };
  if (!merge && card?.tool === "sync_template" && card.state === "applied")
    return { group: "Running", reason: "PR not read yet" };
  if (merge && !onTarget)
    return {
      group: "Held",
      reason: `PR carries ${merge.templateCommit?.slice(0, 7)}, not the target`,
    };
  if (!merge) return { group: "Not started", ...(canSync && !live ? { action: "sync" } : {}) };
  const { requiredChecks } = merge.evidence;
  if (
    Array.isArray(requiredChecks) &&
    requiredChecks.some(({ state }) => state === "pending") &&
    requiredChecks.every(({ state }) => state === "pending" || state === "green")
  )
    return merge.evidence.reviewDecision === "REVIEW_REQUIRED"
      ? { group: "Needs your review on GitHub", action: "review", ...rolloutReason }
      : { group: "Running", reason: "checks running" };
  if (merge.eligible && canMerge)
    return { group: "Ready to merge", ...(!live ? { action: "merge" } : {}) };
  if (reviewOnly)
    return {
      group: "Needs your review on GitHub",
      action: "review",
      ...rolloutReason,
    };
  return { group: "Held", reason: merge.heldReason };
}

/** A stop's words from its record, so a recovery row keeps it after the fork leaves Stopped. */
function stopWords(stop: NonNullable<RolloutFork["stop"]>): string {
  const failed =
    stop.why === "environment"
      ? "the environment failed again"
      : stop.where === "main"
        ? VERIFY_WORDS.failed
        : "CI failed on its PR";
  return stop.state === "recovering" ? `${failed} · recovering` : failed;
}

function binding(card: Card | undefined, name: string) {
  return card?.bindings.find((entry) => entry.name === name)?.value;
}

/** What main did after a fork's merge of an older rollout's commit, from the facts that rollout's phase counts it by. */
function mainProof(fork: ReturnType<typeof forkFacts> | undefined): {
  state: "green" | "red" | "running" | "unread";
  text: string;
  run?: RunFact | undefined;
} {
  const settle = fork?.settlement;
  if (settle?.state === "red") return { state: "red", text: VERIFY_WORDS.failed, run: settle.run };
  if (fork?.done && settle?.state === "settled")
    return {
      state: "green",
      text: settle.how === "green" ? "CI passed" : VERIFY_WORDS.filtered,
      run: settle.run,
    };
  if (settle?.state === "pending" && settle.why !== "awaiting")
    return { state: "running", text: VERIFY_WORDS[settle.why], run: settle.run };
  return { state: "unread", text: VERIFY_WORDS.held };
}

const MAIN_WORDS: Readonly<Record<string, string>> = {
  unread: VERIFY_WORDS.held,
  running: VERIFY_WORDS.running,
  waiting: VERIFY_WORDS.awaiting,
  "no CI run": VERIFY_WORDS.filtered,
  red: VERIFY_WORDS.failed,
  env: VERIFY_WORDS.failed,
};

/** What the main run did after the merge, in Next move's words (T22). */
function verifyRun(fork: RolloutFork | undefined, provisional: boolean) {
  if (provisional) return { text: NOT_READ };
  if (!fork || (!fork.onTarget && !fork.merged)) return undefined;
  const wait = verifyWait(fork);
  if (wait) return { text: VERIFY_WORDS[wait.state], ...(wait.run ? { url: wait.run } : {}) };
  const { text, url } = fork.main;
  if (text === "·") return undefined;
  return { text: text.startsWith("green") ? "CI passed" : (MAIN_WORDS[text] ?? text), url };
}

const short = (commit: string | undefined) =>
  commit && COMMIT.test(commit) ? commit.slice(0, 7) : commit;

/** The row's words, as Next move says them; a card waiting on the operator is drawn by the window. */
function rowWords(
  row: RolloutBoardRow,
  checksRunning: boolean,
): Pick<RolloutBoardRow, "status" | "lead"> {
  const { card, group, reason, verify } = row;
  const merged = row.merged ? `merged ${row.merged.slice(0, 7)}` : "merged";
  switch (group) {
    case "Ready to merge":
      return { status: "approved · checks passed", lead: "approved" };
    case "Needs your review on GitHub":
      return { status: `review required · checks ${checksRunning ? "running" : "passed"}` };
    case "Waiting for you":
      return { status: reason ?? "merge card waiting for you" };
    case "Held":
      return card?.state === "waiting"
        ? { status: `approved · ${reason ?? "waits for its turn"}`, lead: "approved" }
        : { status: reason ?? "held" };
    case "Running":
      if (card && LIVE.has(card.state))
        return card.tool === "merge_pr"
          ? { status: "approved · sending the merge", lead: "approved" }
          : { status: "starting the sync" };
      if (reason === "checks running")
        return row.review === "approved"
          ? { status: "approved · checks running", lead: "approved" }
          : { status: "checks running" };
      return { status: reason ? `sync running · ${reason}` : "sync running" };
    case "Not started":
      return { status: "no PR" };
    case "Not read":
      if (reason === "outcome not known")
        return { status: "outcome not known · merge sent, GitHub did not answer" };
      if (reason === VERIFY_WORDS.held) return { status: `${merged} · ${VERIFY_WORDS.held}` };
      return { status: !reason || reason === NOT_READ ? NOT_READ : `not read · ${reason}` };
    case "Merged, verifying":
    case "Done":
      return { status: verify ? `${merged} · ${verify.text}` : merged };
  }
}

export function projectRolloutBoards({
  cards,
  threadId,
  templateThread = false,
  rollout: followed,
  forks,
  sweep,
  laneRoom,
  readAt,
  liveRepos,
}: {
  cards: readonly Card[];
  threadId: string;
  templateThread?: boolean;
  /** The template commit a rollout thread follows, whose board it draws in place of the current one. */
  rollout?: string | undefined;
  forks: readonly Fork[];
  sweep?: Sweep | undefined;
  laneRoom: RolloutBoard["laneRoom"];
  readAt?: string | undefined;
  liveRepos: ReadonlySet<string>;
}): Board[] {
  const known = cards.flatMap((card) => {
    const commit = rolloutCardTarget(card);
    return commit ? [{ card, commit }] : [];
  });
  if (!templateThread && !known.some(({ card }) => card.threadId === threadId)) return [];

  const github = sweep && !sweep.facts.github.error ? sweep.facts.github.data : undefined;
  const now = sweep?.context.clock.now().getTime() ?? 0;
  const model =
    sweep &&
    buildModel(
      sweep.facts,
      new Date(now),
      {
        reads: sweep.modelReads ?? sweep.reads,
        rolloutPhaseEvidence: true,
        pressed: pressedTemplateMerges(cards, readAt ?? sweep.facts.sweep?.at),
        ...(sweep.dispatched ? { dispatched: sweep.dispatched } : {}),
      },
      sweep.context,
    );
  const rollout = model?.rollout;
  const template = model?.template;
  let history = template?.history ?? [];
  const beforeLast = history.at(-2);
  const last = history.at(-1);
  // A compare can name a base the first-parent walk did not reach.
  if (
    beforeLast &&
    !Object.values(sweep?.facts.template.data?.compares ?? {}).some(({ changes }) =>
      changes.some(({ sha, parent }) => sha === beforeLast && parent === last),
    )
  )
    history = history.slice(0, -1);
  const current = rollout?.target.sha ?? template?.target?.sha ?? NOT_READ;
  const headRead = fresh(
    (sweep?.reads.github ?? []).filter(
      ({ source, object }) => source === "github" && object === TEMPLATE_REPO,
    ),
    now,
  );
  const fleetRepos = new Set(forks.map(({ repo }) => repo.toLowerCase()));
  const merges =
    sweep && model && projectTemplateMerges(sweep.facts, sweep.context, sweep.reads, now, model);

  /** A fork judged as the phase on this commit judges it. */
  const phaseFacts = (repo: string, sha: string) => {
    if (!sweep) return;
    const fork = rollout?.forks.find((row) => row.repo === repo);
    const { markers, compares = {} } = sweep.facts.template.data ?? {};
    const at = (
      (rollout?.target.sha === sha ? rollout.target : markers?.[sha]) ??
      Object.values(compares)
        .flatMap(({ changes }) => changes)
        .find((change) => change.sha === sha)
    )?.at;
    return rollout && fork && at
      ? forkFacts(fork, rollout, { commit: { sha, label: sha, at } })
      : undefined;
  };

  const threadTarget = templateThread ? (followed ?? current) : undefined;
  const byTarget = new Map<string, Card[]>();
  if (threadTarget) byTarget.set(threadTarget, []);
  for (const { card, commit } of known) {
    const target = binding(card, "templateTarget");
    // Merge cards bind the PR's marker and, separately, the rollout it covered when raised.
    const key =
      card.tool === "merge_pr" &&
      typeof target === "string" &&
      COMMIT.test(target) &&
      template?.target?.sha === target &&
      positionFor(commit, target, history) === 0
        ? target
        : commit;
    const members = byTarget.get(key) ?? [];
    members.push(card);
    byTarget.set(key, members);
  }

  const boards: Board[] = [];
  for (const [target, members] of byTarget) {
    const cardIds = members.filter((card) => card.threadId === threadId).map(({ id }) => id);
    if (!cardIds.length && target !== threadTarget) continue;
    const primary = target === rollout?.target.sha;
    const templateRows = new Map(template?.rows.map((row) => [row.repo, row]));
    const fleet = new Map<string, { fork: Fork; model?: RolloutFork }>();
    for (const row of rollout?.forks ?? []) {
      if (fleetRepos.has(row.repo.toLowerCase()))
        fleet.set(row.repo.toLowerCase(), {
          fork: { id: row.service, repo: row.repo },
          model: row,
        });
    }
    for (const fork of forks) {
      const key = fork.repo.toLowerCase();
      if (!fleet.has(key)) fleet.set(key, { fork });
    }
    const cardsByFork = new Map<string, Card[]>();
    for (const card of members) {
      const { repo } = card.target;
      const key = repo.toLowerCase();
      if (!fleet.has(key)) fleet.set(key, { fork: { id: repo, repo } });
      const stack = cardsByFork.get(key) ?? [];
      stack.push(card);
      cardsByFork.set(key, stack);
    }

    const landed = new Set<string>();
    const rows = [...fleet.values()].map(
      ({ fork: { id: service, repo }, model: fork }): RolloutBoardRow => {
        const own = cardsByFork.get(repo.toLowerCase()) ?? [];
        const card = own.filter(({ state }) => LIVE.has(state)).at(-1) ?? own.at(-1);
        const syncCard = own.filter(({ tool }) => tool === "sync_template").at(-1);
        const mergeCard = own.filter(({ tool }) => tool === "merge_pr").at(-1);
        const run = syncResult(syncCard, sweep, repo, now);
        const prs = merges?.pullRequests.filter((pr) => pr.repo === repo) ?? [];
        const main = binding(syncCard, "templateMain");
        const position = (marker: string | undefined) =>
          positionFor(marker, target, history, typeof main === "string" ? main : undefined);
        const covering = prs.filter((pr) =>
          primary ? position(pr.templateCommit) === 0 : pr.templateCommit === target,
        );
        const merge =
          covering.length === 1 ? covering[0] : prs.length === 1 && primary ? prs[0] : undefined;
        const number = prNumber(mergeCard);
        const head = binding(mergeCard, "headSha");
        const staleCard =
          mergeCard === card &&
          !!card &&
          LIVE.has(card.state) &&
          !!merge &&
          (number !== merge.number ||
            (typeof head === "string" && head !== merge.evidence.headSha));
        const receipt = mergeCard?.state === "applied" ? mergeCard.outcome?.mergeSha : undefined;
        const pastList = github?.lists?.[repo]?.pastPrs;
        const past = pastList && fresh([pastList.read], now) ? pastList.data?.rows : undefined;
        const phase = primary || target !== current ? phaseFacts(repo, target) : undefined;
        const settling =
          phase?.settlement?.state === "pending" && phase.settlement.why !== "awaiting";
        const proved = phase?.done || (primary && phase?.landed && settling);
        const mainMerge = fork?.merged ?? (primary && proved ? phase?.campaign : undefined);
        const recorded =
          mainMerge &&
          past?.find(
            ({ number, mergedAt }) => number === mainMerge.number && mergedAt === mainMerge.at,
          );
        const confirmedReceipt = receipt
          ? past?.find((pr) => pr.number === number && pr.mergeSha === receipt && !!pr.mergedAt)
          : undefined;
        const receiptForTarget =
          confirmedReceipt?.templateCommit === target ? confirmedReceipt : undefined;
        const confirms = primary
          ? !!confirmedReceipt && recorded === confirmedReceipt
          : !!receiptForTarget;
        const repositoryRead = fresh(
          (sweep?.reads.github ?? []).filter(
            ({ source, object }) => source === "github" && object === repo,
          ),
          now,
        );
        const templateRow = templateRows.get(repo);
        const marker = positionFor(templateRow?.marker, target, history);
        const fallback = !rollout || !primary;
        const onMarker =
          fallback &&
          marker === 0 &&
          (target === current ? !prs.length && !templateRow?.pr : !covering.length);
        const proof =
          proved || phase?.owed || (onMarker && target !== current) ? mainProof(phase) : undefined;
        const markerDone = proof ? proof.state === "green" : onMarker;
        const provisional = !!receipt && !confirms && !markerDone;
        const verify = verifyRun(primary ? fork : undefined, provisional);
        const movement =
          !primary || !fork
            ? "unavailable"
            : fork.stage === "Stopped"
              ? "stopped"
              : fork.skip
                ? "unavailable"
                : "open";
        const stopped = movement === "stopped";
        const liveCard = card && card.state !== "unknown" && LIVE.has(card.state);
        const completed =
          provisional ||
          proof?.state === "running" ||
          (primary && fork?.stage === "Verify") ||
          (stopped && fork?.onTarget && !liveCard)
            ? "Merged, verifying"
            : markerDone || (primary && fork?.stage === "Current")
              ? "Done"
              : undefined;
        // The Template tab calls a fork Current on a history of any age; a phase needs one read lately.
        const unproved = !!phase?.campaign && !phase.historyRead;
        const read =
          headRead &&
          !!template?.head &&
          !!template.target &&
          !!templateRow &&
          fleetRepos.has(repo.toLowerCase()) &&
          !!github?.repos[repo] &&
          !!merges &&
          !unproved &&
          (proved ||
            (!merges.forksNotRead.includes(repo) &&
              repositoryRead &&
              (fallback
                ? templateRow.behind !== undefined &&
                  !templateRow.prsIncomplete &&
                  (marker !== undefined || !!merge)
                : !!fork &&
                  fork.stage !== "Not read" &&
                  !fork.unread &&
                  (!prs.length || !!merge))));
        const validation = primary && read ? fork?.validation : undefined;
        const delivery =
          read &&
          !merge &&
          !fork?.pr &&
          !run?.active &&
          templateRow?.delivery.state === "failed" &&
          templateRow.delivery.run &&
          templateRow.delivery.run.url !== run?.url &&
          Date.parse(templateRow.delivery.run.createdAt) > (syncCard?.approvedAt ?? 0)
            ? templateRow.delivery.run
            : undefined;
        const failedSync = delivery ? "sync failed" : run?.failed;
        const sync =
          (delivery ? { result: delivery.conclusion ?? "failure", url: delivery.url } : run) ??
          (validation ? { result: validation.text, url: validation.url } : undefined);
        const active = run?.active ?? (validation?.tone === "run" && !fork?.pr);
        const after = primary ? fork?.heldBy : undefined;
        const canMove = movement === "open";
        const classified = classify(
          card,
          merge,
          position(merge?.templateCommit),
          read,
          completed,
          active,
          failedSync,
          liveRepos.has(repo.toLowerCase()),
          canMove,
          movement !== "unavailable" &&
            !!fork?.pr &&
            fork.pr.number === merge?.number &&
            fork.pr.headSha === merge.evidence.headSha,
          after,
        );
        const pr =
          number && (provisional || (markerDone && receipt))
            ? prLink(repo, number)
            : primary && completed && mainMerge
              ? prLink(repo, mainMerge.number)
              : confirmedReceipt
                ? prLink(repo, confirmedReceipt.number)
                : merge
                  ? prLink(repo, merge.number)
                  : undefined;
        const evidence =
          !read || staleCard || (provisional && merge?.number !== number)
            ? undefined
            : merge?.evidence;
        const review =
          evidence?.approvalAtHead === true
            ? "approved"
            : evidence?.approvalAtHead === NOT_READ
              ? NOT_READ
              : evidence?.reviewDecision === "REVIEW_REQUIRED"
                ? "needs review"
                : undefined;
        const carried =
          merge?.templateCommit !== target && position(merge?.templateCommit) === 0
            ? merge?.templateCommit
            : undefined;
        const redRead =
          primary &&
          fork?.settle?.state === "red" &&
          repositoryRead &&
          fresh(
            (sweep?.reads.runs ?? []).filter(
              ({ source, object }) => source === repo && object === "fork-runs",
            ),
            now,
          );
        const merged =
          (provisional ? undefined : receipt) ?? (primary ? recorded?.mergeSha : undefined);
        const verified =
          proof && proof.state !== "unread"
            ? { text: proof.text, ...(proof.run ? { url: proof.run.url } : {}) }
            : read || provisional || redRead
              ? verify
              : undefined;
        const stop = stopped
          ? (fork?.note ?? (fork?.stop ? stopWords(fork.stop) : "stopped"))
          : primary && fork?.stop
            ? stopWords(fork.stop)
            : proof?.state === "red"
              ? VERIFY_WORDS.failed
              : undefined;
        const checksRunning =
          Array.isArray(merge?.evidence.requiredChecks) &&
          merge.evidence.requiredChecks.some(({ state }) => state === "pending");
        const opens =
          !merge && rollout?.schedule.templateOpeners.includes(service)
            ? rollout.schedule.template
            : undefined;
        if ((markerDone || proof?.state === "red" || (completed && !provisional)) && read)
          landed.add(repo);
        const row: RolloutBoardRow = {
          service,
          repo,
          ...classified,
          ...(stopped &&
          !provisional &&
          classified.group !== "Not read" &&
          classified.action !== "merge" &&
          !liveCard
            ? {
                group: "Held" as const,
                action: undefined,
                reason: fork?.note ?? classified.reason ?? "stopped",
              }
            : {}),
          ...(proof?.state === "red" && classified.group !== "Not read"
            ? { group: "Held" as const, reason: "stopped", action: undefined }
            : {}),
          ...(proof?.state === "unread" && !provisional
            ? { group: "Not read" as const, reason: VERIFY_WORDS.held, action: undefined }
            : {}),
          ...(!proof && completed === "Merged, verifying" && verified?.text === VERIFY_WORDS.held
            ? { group: "Not read" as const, reason: VERIFY_WORDS.held, action: undefined }
            : {}),
          ...(provisional
            ? {
                group: "Not read" as const,
                reason: "merge sent by this card · GitHub has not confirmed it yet",
                action: undefined,
              }
            : {}),
          ...(staleCard
            ? {
                group: "Not read" as const,
                reason: "card head no longer proved",
                action: undefined,
              }
            : {}),
          card,
          pr,
          review,
          carried,
          merged,
          verify: verified,
          after: after?.length ? after : undefined,
          ...(evidence && merge
            ? { prEvidence: prEvidence(merge), checks: checkCount(evidence.requiredChecks) }
            : {}),
          ...(sync
            ? {
                sync: {
                  result: sync.result,
                  url: sync.url,
                  ...(primary && read && (fork?.onTarget || fork?.carries) ? { synced: true } : {}),
                },
              }
            : {}),
        };
        const version = short(merge?.templateCommit ?? templateRow?.marker);
        const since =
          stop || row.group === "Held"
            ? fork?.stop?.at
            : row.group === "Merged, verifying"
              ? fork?.merged?.at
              : merge
                ? templateRow?.pr?.createdAt
                : undefined;
        return {
          ...row,
          ...rowWords(row, checksRunning),
          ...(stop ? { stop, tone: "stopped" as const } : {}),
          ...(!stop && failedSync && row.group === "Held" ? { tone: "failed" as const } : {}),
          ...(version ? { version } : {}),
          ...(since ? { since } : {}),
          ...(opens && row.group === "Not started" ? { opens } : {}),
          ...(row.merged
            ? {
                receipt:
                  receipt &&
                  row.merged === receipt &&
                  mergeCard?.outcome?.merge?.source !== "outside"
                    ? ("card" as const)
                    : ("outside" as const),
              }
            : {}),
        };
      },
    );
    const state =
      !readAt || target === NOT_READ || !model
        ? ("Not read" as const)
        : rows.length > 0 && rows.every(({ group }) => group === "Done")
          ? ("Current" as const)
          : ("Rolling out" as const);
    boards.push({
      target,
      readAt,
      state,
      onTarget: rows.filter(({ repo, group }) => landed.has(repo) && group !== "Not read").length,
      ...(COMMIT.test(target) ? { compare: githubUrl(TEMPLATE_REPO, `/commit/${target}`) } : {}),
      laneRoom,
      rows,
      cardIds,
    });
  }
  return boards;
}
