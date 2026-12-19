// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type Card,
  type RolloutBoard,
  type RolloutBoardRow,
  rolloutCardTarget,
} from "@spi-code/contracts";
import {
  type CoreContext,
  type EffectiveTemplateTarget,
  effectiveTemplateTarget,
  type Facts,
  githubUrl,
  projectTemplateMerges,
  type ReadRecord,
  SWEEP_MS,
  type SweepReads,
  TEMPLATE_REPO,
  templateDispatchRunId,
  templatePosition,
} from "@spi-code/core";

type Merge = ReturnType<typeof projectTemplateMerges>["pullRequests"][number];
type Required = Merge["evidence"]["requiredChecks"];
type Fork = { id: string; repo: string };
type Sweep = { facts: Facts; context: CoreContext; reads: SweepReads };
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

function positionFor(
  marker: string | undefined,
  target: string,
  mains: ReadonlySet<string>,
  template: EffectiveTemplateTarget,
) {
  if (!marker || !COMMIT.test(marker)) return undefined;
  if (marker === target || mains.has(marker)) return 0;
  return templatePosition(
    { history: template.history, target: { sha: target, at: "", label: target } },
    marker,
  );
}

function fresh(records: readonly ReadRecord[], now: number) {
  const latest = Math.max(...records.map(({ observedAt }) => Date.parse(observedAt)));
  return (
    Number.isFinite(latest) &&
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
  done: boolean,
  active: boolean,
  failed: string | undefined,
  live: boolean,
  canSync: boolean,
): Pick<RolloutBoardRow, "group" | "reason" | "action"> {
  const onTarget = position === 0;
  if (!read || (merge && position === undefined)) return { group: "Not read", reason: "not read" };
  const unread = merge && onTarget && reasonNotRead(merge);
  if (unread) return { group: "Not read", reason: unread };
  if (done) return { group: "Done" };
  if (card?.state === "pending") return { group: "Waiting for you" };
  if (card && LIVE.has(card.state)) return { group: "Running" };
  if (active) return { group: "Running", ...(!merge ? { reason: "PR not read yet" } : {}) };
  if (card && TERMINAL.has(card.state)) {
    const action = live
      ? undefined
      : card.tool === "merge_pr" && onTarget && merge?.eligible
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
  const { reviewDecision, requiredChecks } = merge.evidence;
  if (Array.isArray(requiredChecks) && requiredChecks.some(({ state }) => state === "pending"))
    return { group: "Running", reason: merge.heldReason };
  if (merge.eligible) return { group: "Ready to merge", ...(!live ? { action: "merge" } : {}) };
  if (
    reviewDecision === "REVIEW_REQUIRED" &&
    merge.heldReason?.split(". ").every((hold) => REVIEW_HOLDS.has(hold))
  )
    return { group: "Needs your review on GitHub", action: "review" };
  return { group: "Held", reason: merge.heldReason };
}

export function projectRolloutBoards({
  cards,
  threadId,
  forks,
  sweep,
  laneRoom,
  readAt,
  liveRepos,
}: {
  cards: readonly Card[];
  threadId: string;
  forks: readonly Fork[];
  sweep?: Sweep | undefined;
  laneRoom: RolloutBoard["laneRoom"];
  readAt?: string | undefined;
  liveRepos: ReadonlySet<string>;
}): Board[] {
  const targets = new Map<string, Set<string>>();
  for (const card of cards) {
    const target = rolloutCardTarget(card);
    if (!target || card.tool !== "sync_template") continue;
    const mains = targets.get(target) ?? new Set<string>();
    const main = card.bindings.find(({ name }) => name === "templateMain")?.value;
    if (typeof main === "string" && COMMIT.test(main)) mains.add(main);
    targets.set(target, mains);
  }
  const known = cards.filter((card) => rolloutCardTarget(card));
  if (!known.some((card) => card.threadId === threadId)) return [];
  const github = sweep && !sweep.facts.github.error ? sweep.facts.github.data : undefined;
  const now = sweep?.context.clock.now().getTime() ?? 0;
  const reads = sweep?.reads;
  const templateFacts = sweep?.facts.template.error ? undefined : sweep?.facts.template.data;
  const template = effectiveTemplateTarget(
    github?.repos[TEMPLATE_REPO],
    templateFacts,
    reads?.github,
    reads?.template,
  );
  const beforeLast = template.history.at(-2);
  const last = template.history.at(-1);
  // The collector appends the base of a compare even when its first-parent walk never reached it.
  if (
    beforeLast &&
    !Object.values(templateFacts?.compares ?? {}).some(({ changes }) =>
      changes.some(({ sha, parent }) => sha === beforeLast && parent === last),
    )
  )
    template.history = template.history.slice(0, -1);
  const merges = sweep && projectTemplateMerges(sweep.facts, sweep.context, sweep.reads, now);
  const fleetRepos = new Set(forks.map(({ repo }) => repo.toLowerCase()));
  const boards: Board[] = [];
  for (const [target, mains] of targets) {
    const position = (marker: string | undefined) => positionFor(marker, target, mains, template);
    const members = known.filter((card) => {
      const marker = rolloutCardTarget(card);
      return card.tool === "sync_template" ? marker === target : position(marker) === 0;
    });
    const cardIds = members.filter((card) => card.threadId === threadId).map(({ id }) => id);
    if (!cardIds.length) continue;
    const fleet = new Map(forks.map((fork) => [fork.repo.toLowerCase(), fork]));
    const cardsByFork = new Map<string, Card[]>();
    for (const card of members) {
      const { repo } = card.target;
      const key = repo.toLowerCase();
      if (!fleet.has(key)) fleet.set(key, { id: repo, repo });
      const stack = cardsByFork.get(key) ?? [];
      stack.push(card);
      cardsByFork.set(key, stack);
    }
    const rows = [...fleet.values()].map(({ id: service, repo }): RolloutBoardRow => {
      const own = cardsByFork.get(repo.toLowerCase()) ?? [];
      const card = own.at(-1);
      const syncCard = own.filter(({ tool }) => tool === "sync_template").at(-1);
      const mergeCard = own.filter(({ tool }) => tool === "merge_pr").at(-1);
      const sync = syncResult(syncCard, sweep, repo, now);
      const prs = merges ? merges.pullRequests.filter((pr) => pr.repo === repo) : [];
      const covering = prs.filter((pr) => position(pr.templateCommit) === 0);
      const merge =
        (covering.length === 1 ? covering[0] : undefined) ??
        (prs.length === 1 ? prs[0] : undefined);
      const number = prNumber(mergeCard);
      const history = github?.lists?.[repo]?.pastPrs;
      const repository = github?.repos[repo];
      const merged =
        number &&
        history &&
        fresh([history.read], now) &&
        history.data?.rows.some((pr) => pr.number === number && pr.mergedAt);
      const done = !!merged || mergeCard?.state === "applied" || position(repository?.marker) === 0;
      const repositoryRead = fresh(
        (reads?.github ?? []).filter(
          ({ source, object }) => source === "github" && object === repo,
        ),
        now,
      );
      const read =
        fleetRepos.has(repo.toLowerCase()) &&
        !!repository &&
        !!merges &&
        !merges.forksNotRead.includes(repo) &&
        repositoryRead &&
        (!prs.length || !!merge) &&
        (done || !!merge || !!card || position(repository.marker) !== undefined);
      const classified = classify(
        card,
        merge,
        position(merge?.templateCommit),
        read,
        done,
        sync?.active ?? false,
        sync?.failed,
        liveRepos.has(repo.toLowerCase()),
        template.target?.sha === target,
      );
      const pr = merge
        ? prLink(repo, merge.number)
        : number && done
          ? prLink(repo, number)
          : undefined;
      const evidence = merge?.evidence;
      const review =
        classified.group === "Done"
          ? undefined
          : evidence?.approvalAtHead === true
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
      return {
        service,
        repo,
        ...classified,
        card,
        pr,
        review,
        carried,
        ...(merge ? { prEvidence: prEvidence(merge) } : {}),
        ...(sync ? { sync: { result: sync.result, url: sync.url } } : {}),
        ...(evidence ? { checks: checkCount(evidence.requiredChecks) } : {}),
      };
    });
    boards.push({ target, readAt, laneRoom, rows, cardIds });
  }
  return boards;
}
