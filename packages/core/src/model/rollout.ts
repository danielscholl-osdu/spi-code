// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { forkOf, githubUrl, SYNC_UPSTREAM_CRON, TEMPLATE_REPO } from "../config.js";
import type { CoreContext } from "../context.js";
import type { ForkRuns, JobDetail, PastPrFact, PrFact, RunFact, TemplateChange } from "../facts.js";
import { type Judgement, judgeRun, type OrderRule } from "../rollout.js";
import { failedJobs, type RerunJudgement, rerunRule } from "./rerun-rule.js";
import { names, stamp, timeClause } from "../util.js";
import { type ForkBorrow, forkBorrow, type ReleaseState } from "./borrow.js";
import { latestChecks } from "./checks.js";
import {
  campaignFrom,
  currentValidation,
  type FailureEvidence,
  mainEvidence,
  prEvidence,
  type StopRecord,
} from "./rollout-stop.js";
import { type LaneLoad, laneRoom, laneWait } from "./lanes.js";
import type { LineModel } from "./lines.js";
import type { NextSyncState } from "./next-sync.js";
import { nextFire, toCrons } from "./schedule.js";
import type { UpstreamModel } from "./upstream.js";
import {
  carriesTemplateTarget,
  type Consequence,
  heldGates,
  templatePosition,
  type TemplateModel,
  type TemplateRow,
} from "./template.js";
import {
  type CampaignMerge,
  pastCovers,
  type Settlement,
  settledDone,
  settleHead,
  settleMerge,
} from "./settled.js";
import type { TemplateReviewPosition } from "./template-proof.js";
import { latestTemplateMerge } from "./verified.js";

export type RolloutPhase = "ready" | "rolling" | "stopped" | "done";
// What the one primary button does next.
export type RolloutNext =
  | "start"
  | "review"
  | "merge"
  | "dispatch"
  | "rerun"
  | "wait"
  | "env"
  | "stopped"
  | "retarget"
  | "release";

export type RolloutStage =
  | "Deliver"
  | "Review"
  | "Merge"
  | "Verify"
  | "Current"
  | "Stopped"
  | "Not read";

export type CellTone = "ok" | "run" | "warn" | "bad" | "idle";

export interface Cell {
  // One or two words; the board lists the note beneath the table.
  text: string;
  tone: CellTone;
  url?: string;
  note?: string;
}

// A run that failed only on the shared environment, owed its one re-run.
export interface EnvRerun {
  service: string;
  repo: string;
  runId: number;
  where: "PR" | "main";
  pr?: number;
  headSha?: string;
  url?: string;
}

export interface RolloutFork {
  service: string;
  repo: string;
  // The template revision this fork's marker names.
  position?: { marker: string; label: string };
  pr?: { number: number; url: string; headSha: string };
  // Its open template-sync PR carries the target.
  carries: boolean;
  onTarget: boolean;
  // The template-sync merge and the main run that shows its outcome.
  merged?: { at: string; number: number; url: string };
  mainRun?: RunFact;
  // What the fork's latest merge in the campaign has proved: absent when it owes nothing.
  settle?: Settlement;
  borrow: ForkBorrow;
  release: ReleaseState;
  // The planned merge wave, numbered from 1 until M4 records waves; `after` names what holds it.
  wave?: { n: number; after?: string };
  validation: Cell;
  review: Cell;
  merge: Cell;
  main: Cell;
  // Approved, green and carrying the target; ordering may still hold it.
  ready: boolean;
  stage: RolloutStage;
  gates: string[];
  gateReasons?: Record<string, string>;
  operatorCodeOwner?: boolean;
  reviewProof?: true;
  note?: string;
  // Forks it merges after that have not merged with a green main run yet.
  heldBy: string[];
  mergeHolds: { reason: string; unread: boolean }[];
  env?: EnvRerun;
  // A proved stop: Stopped until it clears, then recovering until the fork settles on its fix.
  stop?: StopRecord & { state: "stopped" | "recovering" };
  // Its one environment re-run is running now.
  rerunning?: true;
  red?: { run: RunFact; job?: JobDetail; judgement?: Judgement };
  // The last green main run before the merge, to pin back to.
  lastGood?: { sha: string; at: string; url: string };
  released: boolean;
  unread: boolean;
  // Why no fleet button touches it: a mirror never runs Sync Template.
  skip?: string;
  phaseEvidence?: {
    mainMarker?: string;
    prsRead: boolean;
    // The open list was read whole, whatever else of the repository was cut.
    openRead?: boolean;
    // The repository's read succeeded, cut or not.
    repoRead?: boolean;
    pr?: PrFact;
    autoMerge?: boolean;
    nextSync?: NextSyncState;
    sync: "idle" | "active" | "not-read";
    syncUrl?: string;
    mergePress?: string;
    past?: readonly PastPrFact[];
    headSettlement?: Settlement;
    latestMerge?: CampaignMerge;
    latestSettlement?: Settlement;
  };
}

export interface ReachingChange {
  change: TemplateChange & { label?: string };
  consequences: Consequence[] | null;
  paths: string[];
}

export interface RolloutModel {
  phase: RolloutPhase;
  next: RolloutNext;
  held?: string;
  // When the environment stopped reading deployable.
  heldSince?: string;
  head?: { sha: string; tag?: string; ahead?: number };
  target: { sha: string; at: string; label: string; url: string };
  // The oldest position a fork still runs, when it is not the target.
  from?: { sha: string; label: string };
  // Every change past the oldest fork position, and how many of them touch synced paths.
  changes: ReachingChange[];
  reaching: number;
  consequences: Consequence[];
  // The change reaches images, actions or workflows, so each PR and each merge borrows a lane.
  borrows: boolean;
  // Forks of the last wave that cannot be proved settled: the next merge move waits on them.
  hold?: { service: string; reason: string; atLeast?: true }[];
  lanes: {
    cap: number | null;
    busy: number;
    room: number;
    needed: number;
    waves: number | null;
    unread?: string;
  };
  ordering: OrderRule[];
  phaseEvidence?: {
    history: string[];
    ahead: Record<string, number>;
    laneLoad: LaneLoad;
  };
  forks: RolloutFork[];
  reviewPosition?: TemplateReviewPosition;
  total: number;
  merged: number;
  mainGreen: number;
  // Forks Stopped now; with the recovering ones they are the recovery cohort, which alone moves.
  stops: RolloutFork[];
  // The stops the next sweep keeps, by fork repository.
  stopRecords: Record<string, StopRecord>;
  // A campaign start older than the target the next sweep keeps while a merge since it is unsettled.
  campaignFrom?: string;
  // What the next press of each verb would touch, in board order, after merges take their room.
  mergeNext: RolloutFork[];
  mergeWaits: RolloutFork[];
  dispatchNext: RolloutFork[];
  dispatchWaits: RolloutFork[];
  envReruns: EnvRerun[];
  /** Every carrying PR whose sole gate is review, admitted to the combined move. */
  reviewNext: RolloutFork[];
  /** Carrying PRs the existing Today/inspector projections show as awaiting review. */
  reviews: RolloutFork[];
  started?: string;
  finished?: string;
  released: number;
  // Some forks' release or marker was not read, so the count is a lower bound.
  releasedAtLeast?: true;
  rerunsUsed: string[];
  schedule: {
    upstream?: string;
    // Forks whose next upstream sync opens a PR; `upstreamMaybe` of them carry only filtered paths
    // and may open none, `upstreamUpdates` update the one they have open, `upstreamUnproved` of which
    // may already hold every commit, and `upstreamHalts` halt instead. The sync stops on an active
    // cascade on `upstreamCascades`. The rest is unknown for `upstreamUnread` forks.
    upstreamForks: number;
    upstreamUpdates?: number;
    upstreamUnproved?: number;
    upstreamMaybe: number;
    upstreamHalts: string[];
    upstreamCascades?: string[];
    upstreamUnread?: number;
    template?: string;
    templateOpens: number;
    templateOpeners: string[];
  };
}

// A stop counts for merges this recent; older red mains are the line's own item.
const STOP_WINDOW_MS = 7 * 86_400_000;
// A finished rollout stays on the board this long, to offer Fleet Release.
const DONE_WINDOW_MS = 24 * 3_600_000;
const VALIDATION = "Validation";

function cell(text: string, tone: CellTone, url?: string, note?: string): Cell {
  return { text, tone, ...(url ? { url } : {}), ...(note ? { note } : {}) };
}

function lastGoodBefore(runs: ForkRuns | undefined, at: string): RolloutFork["lastGood"] {
  const run = runs?.main.find(
    (r) => r.conclusion === "success" && Date.parse(r.createdAt) < Date.parse(at),
  );
  return run ? { sha: run.sha, at: run.createdAt, url: run.url } : undefined;
}

// The lanes judge a main run by the same rule as main: a real job or an unread list is never re-run.
function judgementOf(rerun: RerunJudgement | undefined, failed: readonly JobDetail[]): Judgement | undefined {
  if (!rerun || rerun.state === "not-read") return undefined;
  return rerun.state === "real" ? { class: "real", response: "stop" } : judgeRun(failed);
}

function mainCell(run: RunFact | undefined, judgement: Judgement | undefined, now: Date, context: CoreContext): Cell {
  if (!run) return cell("unread", "idle", undefined, "main run not read");
  if (run.status !== "completed") return cell("running", "run", run.url);
  if (run.conclusion === "success") {
    return run.attempt > 1
      ? cell(`green ×${run.attempt}`, "ok", run.url, `main run green on attempt ${run.attempt}`)
      : cell("green", "ok", run.url);
  }
  if (!judgement)
    return cell(
      "red",
      "warn",
      run.url,
      `main run red${timeClause(run.updatedAt, now, context, " at ")}, failed jobs still being read`,
    );
  return judgement.class === "environment"
    ? cell("env", "warn", run.url, `main run hit an environment failure on attempt ${run.attempt}`)
    : cell("red", "bad", run.url);
}

function settleCell(
  settle: Settlement | undefined,
  run: RunFact | undefined,
  judgement: Judgement | undefined,
  now: Date,
  context: CoreContext,
): Cell {
  if (run) return mainCell(run, judgement, now, context);
  if (settle?.state === "settled")
    return cell("no CI run", "idle", undefined, "path-filtered push: no main run expected");
  if (settle?.state === "pending") return cell("waiting", "run", undefined, "main run not started yet");
  if (settle?.state === "held") return cell("unread", "idle", undefined, settle.reason);
  return cell("·", "idle");
}

const laneCell = (what: string, lanes: LaneLoad): Cell =>
  cell("lane", "idle", undefined, lanes.unread ? laneWait(lanes) : `${what} ${laneWait(lanes)}`);

function validationCell(
  row: TemplateRow,
  carries: boolean,
  lanes: LaneLoad,
): { cell: Cell } {
  const pr = row.pr;
  if (!pr) {
    if (row.syncing) return { cell: cell("syncing", "run", row.syncing.url) };
    if (row.dispatched) {
      return {
        cell: cell("dispatched", "run", undefined, "Sync Template dispatched, holding a lane"),
      };
    }
    return { cell: laneCell("Sync Template", lanes) };
  }
  if (!carries) {
    if (row.syncing) return { cell: cell("syncing", "run", row.syncing.url) };
    return {
      cell: cell("behind", "warn", pr.url, `its PR carries ${row.target ?? "an older template"}`),
    };
  }
  const validation = latestChecks(pr.checks).filter((c) => c.workflow === VALIDATION);
  if (validation.some((c) => c.status !== "COMPLETED")) {
    return { cell: cell("running", "run", pr.url, "Validation running, holding a lane") };
  }
  const env = row.failures.find((f) => !f.hidden && f.cls === "ENV");
  if (env?.judgement?.response === "rerun-failed") {
    return {
      cell: cell(
        "env",
        "warn",
        env.url ?? pr.url,
        "Validation hit an environment failure on attempt 1, owed one re-run",
      ),
    };
  }
  if (env?.judgement?.response === "stop") {
    return {
      cell: cell(
        "red",
        "bad",
        env.url ?? pr.url,
        `Validation red: ${env.judgement.note ?? "real failure"}`,
      ),
    };
  }
  if (env) {
    return {
      cell: cell(
        "env",
        "warn",
        env.url ?? pr.url,
        "Validation failed on the environment's own hold",
      ),
    };
  }
  const own = row.failures.find((f) => !f.hidden && f.cls !== "POLICY" && f.cls !== "ENV");
  if (own || row.verdict === "red") {
    return {
      cell: cell("red", "bad", own?.url ?? pr.url, own ? `Validation red: ${own.cls}` : undefined),
    };
  }
  if (row.verdict === "pending") return { cell: cell("running", "run", pr.url) };
  return { cell: cell("green", "ok", pr.url) };
}

function reviewCell(row: TemplateRow): Cell {
  const decision = row.pr?.reviewDecision;
  if (decision === "APPROVED") return cell("approved", "ok");
  if (decision === "CHANGES_REQUESTED")
    return cell("changes", "bad", undefined, "changes requested");
  if (decision === "REVIEW_REQUIRED") return cell("review", "warn", undefined, "needs review");
  return cell("not needed", "idle");
}

export function upstreamOpens(
  next: UpstreamModel["schedule"],
): Omit<RolloutModel["schedule"], "upstream" | `template${string}`> {
  return {
    upstreamForks: next.opens.length,
    ...(next.updates.length ? { upstreamUpdates: next.updates.length } : {}),
    ...(next.unproved ? { upstreamUnproved: next.unproved } : {}),
    upstreamMaybe: next.maybe ?? 0,
    upstreamHalts: next.halts.map(({ service }) => service),
    ...(next.cascades ? { upstreamCascades: next.cascades } : {}),
    ...(next.unread ? { upstreamUnread: next.unread } : {}),
  };
}

// Each change past the oldest fork position, with what it reaches in a fork.
function reachingChanges(t: TemplateModel): ReachingChange[] {
  const reach = new Map<string, { consequences: Consequence[]; paths: string[] } | null>();
  for (const step of t.steps) for (const [sha, r] of Object.entries(step.reach)) reach.set(sha, r);
  return t.changes
    .filter((c) => c.forks > 0)
    .map((change) => {
      const r = reach.get(change.sha);
      return {
        change,
        consequences: r === undefined || r === null ? null : r.consequences,
        paths: r?.paths ?? [],
      };
    });
}

function earliest(times: readonly (string | undefined)[]): string | undefined {
  const ok = times.filter((t): t is string => !!t && Number.isFinite(Date.parse(t)));
  return ok.sort((a, b) => Date.parse(a) - Date.parse(b))[0];
}

function latest(times: readonly (string | undefined)[]): string | undefined {
  const ok = times.filter((t): t is string => !!t && Number.isFinite(Date.parse(t)));
  return ok.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

// Numbers the merges still to come: a borrowing merge takes one of the cap's places in a wave, and a
// fork behind an ordering rule goes after its predecessors. Waves are drawn only when there is more
// than one, and never on a fork whose borrow fact was not read, since a paced plan would be a guess.
// `offset` counts the wave already merged, which M4 will replace with the ledger's own numbers.
function planWaves(forks: readonly RolloutFork[], cap: number | null, offset: number): number | null {
  const wave = new Map<string, number>();
  const filled = new Map<number, number>();
  const coming = forks.filter((f) => !f.onTarget && !f.skip && f.stage !== "Not read");
  for (const f of [...coming.filter((c) => c.heldBy.length === 0), ...coming.filter((c) => c.heldBy.length > 0)]) {
    let n = Math.max(1, ...f.heldBy.map((a) => (wave.get(a) ?? 0) + 1));
    const lane = cap !== null && f.borrow.merge;
    while (lane && (filled.get(n) ?? 0) >= cap) n++;
    wave.set(f.service, n);
    if (lane) filled.set(n, (filled.get(n) ?? 0) + 1);
  }
  const count = wave.size > 0 ? Math.max(...wave.values()) : null;
  if (count === null || count < 2) return count;
  for (const f of coming) {
    if ((cap !== null && !f.borrow.proved.merge) || f.stop) continue;
    const n = (wave.get(f.service) as number) + offset;
    f.wave = {
      n,
      ...(f.heldBy.length > 0 ? { after: `Wave ${n}: merges after ${names(f.heldBy)} are settled` } : {}),
    };
  }
  return count;
}

// The rollout of osdu-spi main to the fleet, or undefined when main carries nothing a
// fork lacks that reaches it and no rollout has just stopped or finished.
export function buildRollout(input: {
  template: TemplateModel;
  lines: readonly LineModel[];
  runs: Record<string, ForkRuns> | undefined;
  lanes: LaneLoad;
  ordering?: readonly OrderRule[];
  // Why the shared environment takes no new lanes right now, when it is held, and since when.
  held?: string;
  heldSince?: string;
  upstream: UpstreamModel["schedule"];
  // The stops the last sweep proved, by fork repository.
  stops?: Record<string, StopRecord>;
  // The campaign start the last sweep kept for a wave still unsettled when its stops cleared.
  campaign?: { from: string };
  // Failed PR jobs by "repo#check id", and whether this sweep read each one itself.
  details?: Record<string, JobDetail>;
  detailRead?: (repo: string, id: number) => boolean;
  // Whether each fork's open PRs and their checks came whole from this sweep's own read.
  prsRead?: Record<string, boolean>;
  phaseEvidence?: {
    autoMerge: (pr: PrFact) => boolean | undefined;
    // Whether the repository's read, which holds main's marker, succeeded, cut or not.
    repoRead: (repo: string) => boolean;
    // Whether its open list would show a template pull request as one.
    openRead: (repo: string) => boolean;
    // Whether its past PRs, read in one answer with main's marker, were read in the last ten minutes.
    pastRecent: (repo: string) => boolean;
  };
  // Each fork's three borrow facts by repository, and what proves its main runs and release were read.
  borrows?: Record<string, ForkBorrow>;
  runsRead?: Record<string, boolean>;
  // Whether each fork's main runs were read lately enough to settle a merge.
  mainRead?: Record<string, boolean>;
  repairs?: Record<string, { head: string | undefined; read: boolean }>;
  // Whether each fork's past PRs came from a read that finished and returned every node.
  historyRead?: Record<string, boolean>;
  // The past PRs each fork's history read returned, in place of its line's when given.
  past?: Record<string, readonly PastPrFact[] | undefined>;
  releases?: Record<string, ReleaseState>;
  pressed?: Record<string, string>;
  now: Date;
}, context: CoreContext): RolloutModel | undefined {
  const { template: t, lines, runs, lanes, now } = input;
  const head = t.head;
  const target = t.target;
  if (!head || !target || t.rows.length === 0) return undefined;
  const label = target.label;
  const changes = reachingChanges(t);
  const reaching = changes.filter((c) => c.consequences === null || c.consequences.length > 0);
  const found = new Set(reaching.flatMap((c) => c.consequences ?? []));
  const consequences = (
    ["images", "actions", "workflows", "settings", "fork resources"] as const
  ).filter((c) => found.has(c));

  const byService = new Map(lines.map((l) => [l.fork.id, l]));
  // A retarget keeps the campaign's start while a stop it proved, or a merge made since, is unsettled.
  const from = Date.parse(campaignFrom(target.at, input.stops, input.campaign));
  const unreadHistory = new Set<string>();
  const unreadFailure = new Set<string>();
  const unreadMergeFailure = new Set<string>();
  const staleEvidence = new Set<string>();
  const observedMerge = new Map<string, string | undefined>();
  const forks: RolloutFork[] = t.rows.map((row) => {
    const line = byService.get(row.service);
    const forkRuns = runs?.[row.repo];
    const carries = !!row.pr && carriesTemplateTarget(
      { target, history: t.history, ahead: t.ahead },
      row.pr.headMarker,
    );
    const prediction = t.nextSyncProjection?.forks.find(
      (candidate) => candidate.service === row.service,
    );
    const past = input.past && row.repo in input.past ? input.past[row.repo] : line?.past;
    const merge = latestTemplateMerge(past);
    const borrow = input.borrows?.[row.repo] ?? forkBorrow(undefined, undefined);
    const recent =
      !!merge?.mergedAt && now.getTime() - Date.parse(merge.mergedAt) <= STOP_WINDOW_MS;
    const mirror = forkOf(row.repo, context.fleet.forks)?.mirror;
    const campaign: CampaignMerge | undefined =
      merge?.mergedAt
        ? {
            number: merge.number,
            at: merge.mergedAt,
            url: merge.url,
            ...(merge.mergeSha ? { sha: merge.mergeSha } : {}),
          }
        : undefined;
    const repair = input.repairs?.[row.repo];
    const judged = campaign
      ? settleMerge({
          merge: campaign,
          runs: forkRuns,
          runsRead: input.mainRead?.[row.repo] ?? forkRuns !== undefined,
          borrow,
          ...(repair ? { repair: { ...repair, marker: row.marker } } : {}),
          now,
        })
      : undefined;
    // A merge belongs to the campaign once the target existed, however old; an earlier red one stays
    // for the stop window, until its fork settles again.
    const found =
      campaign &&
      (Date.parse(campaign.at) >= from || (recent && judged?.state === "red"))
        ? judged
        : undefined;
    const atTarget = row.behind === 0 && !row.pr && !row.prsIncomplete;
    // A merge moves main past what the next sync was read from, but its own CI is still what the fork waits on.
    const unsettledMerge =
      atTarget && prediction?.state === "stale" && !!found && !settledDone(found);
    const predictionUnread =
      !!t.nextSyncProjection &&
      (!prediction || prediction.state === "unknown" || (prediction.state === "stale" && !unsettledMerge));
    const onTarget =
      atTarget &&
      (!t.nextSyncProjection || prediction?.state === "nothing" || unsettledMerge);
    // An absent or green merge settles only when the history reaches back to the campaign start, behind
    // or on target: a newer merge, red or green, may have fallen off the page.
    const historyUnread =
      !mirror &&
      mirror !== null &&
      (!found || found.state === "settled") &&
      !pastCovers(past, from, input.historyRead?.[row.repo] ?? true);
    if (historyUnread) unreadHistory.add(row.service);
    const settle: Settlement | undefined = historyUnread
      ? { state: "held", reason: "merge history not read", atLeast: true }
      : found;
    observedMerge.set(row.repo, merge?.mergedAt);
    const run = settle && "run" in settle ? settle.run : undefined;
    const jobs = settle?.state === "red" ? forkRuns?.mainRunJobs?.[String(settle.run.id)] : undefined;
    const failed = failedJobs(jobs);
    const rerun =
      settle?.state === "red" && settle.run.conclusion === "failure" && failed.length > 0
        ? rerunRule({
            attempt: settle.run.attempt,
            jobs,
            complete: !forkRuns?.mainJobsCut?.includes(`${settle.run.id}#${settle.run.attempt}`),
            deployable: !input.held,
          })
        : undefined;
    const judgement = judgementOf(rerun, failed);
    const v = validationCell(row, carries, lanes);
    const gates = heldGates(row);
    const complete = !!run && !forkRuns?.mainJobsCut?.includes(`${run.id}#${run.attempt}`);
    const mainFail: FailureEvidence | undefined =
      recent && settle?.state === "red" && run?.conclusion === "failure"
        ? mainEvidence({ run, jobs, rerun, complete })
        : run && run.status !== "completed" && run.attempt > 1
          ? { kind: "rerunning", runId: run.id }
          : undefined;
    const kept = input.stops?.[row.repo];
    // A PR read kept from an earlier sweep, or cut short, neither proves nor clears a failure.
    const stale =
      !!row.pr && (!(input.prsRead?.[row.repo] ?? true) || !!row.pr.checksCut);
    const prFail: FailureEvidence | undefined =
      carries && row.pr
        ? stale && (kept || currentValidation(row.pr)?.checks.some((c) => c.status !== "COMPLETED" || c.conclusion !== "SUCCESS"))
          ? { kind: "unread" }
          : prEvidence({
              pr: row.pr,
              details: input.details ?? {},
              read: stale ? () => false : input.detailRead ?? (() => true),
              deployable: !input.held,
            })
        : undefined;
    if (stale && (kept || prFail?.kind === "unread")) staleEvidence.add(row.service);
    const proved: StopRecord | undefined =
      prFail?.kind === "stop"
        ? { ...prFail.record, ...(row.pr?.headMarker ? { target: row.pr.headMarker } : {}) }
        : mainFail?.kind === "stop"
          ? { ...mainFail.record, ...(row.marker ? { target: row.marker } : {}) }
          : undefined;
    const evidence = proved ? undefined : prFail ?? mainFail;
    const settledAfter = (stop: StopRecord) =>
      settle?.state === "settled" && !(settle.repairedFrom && stop.where === "PR" && row.pr) &&
      !!merge?.mergedAt && Date.parse(merge.mergedAt) > Date.parse(stop.at);
    // A red merge can have raised a stop even before the campaign start. Read its own settlement.
    const greenRerun =
      kept?.where === "main" &&
      !!kept.target &&
      row.marker === kept.target &&
      row.behind !== undefined &&
      !!campaign &&
      pastCovers(past, Date.parse(campaign.at), input.historyRead?.[row.repo] ?? true) &&
      judged?.state === "settled" &&
      judged.how === "green" &&
      !judged.repairedFrom &&
      judged.run?.id === kept.run &&
      judged.run.attempt > 1 &&
      Date.parse(judged.at) > Date.parse(kept.at);
    const greenRepair =
      kept?.where === "main" && !!kept.target && row.marker === kept.target &&
      judged?.state === "settled" && judged.repairedFrom?.id === kept.run &&
      Date.parse(judged.at) > Date.parse(kept.at);
    const stopCleared = kept && (settledAfter(kept) || greenRerun || greenRepair);
    const greenFix =
      carries &&
      !!row.pr &&
      !stale &&
      v.cell.tone === "ok" &&
      !gates.includes("checks not read");
    const begun = { from: kept?.from ?? new Date(from).toISOString() };
    const record: StopRecord | undefined = proved
      ? kept && !kept.recovering && !stopCleared && Date.parse(kept.at) < Date.parse(proved.at)
        ? { ...proved, at: kept.at, ...begun }
        : { ...proved, ...begun }
      : kept && !stopCleared
        ? kept.recovering
          ? kept
          : kept.where === "PR" && greenFix && row.pr?.headSha !== kept.head
            ? { ...kept, recovering: true, ...(row.pr?.headMarker ? { fix: row.pr.headMarker } : {}) }
            : kept
        : undefined;
    // Its campaign merge's main run is red and owes no re-run, whether or not that proves a stop.
    const red =
      run && mainFail && mainFail.kind !== "env" && mainFail.kind !== "rerunning"
        ? { run, ...(failed[0] ? { job: failed[0] } : {}), ...(judgement ? { judgement } : {}) }
        : undefined;
    const env: Omit<EnvRerun, "service" | "repo"> | undefined =
      evidence?.kind === "env"
        ? evidence === prFail && row.pr
          ? { runId: evidence.runId, where: "PR", pr: row.pr.number, headSha: row.pr.headSha, url: evidence.url }
          : { runId: evidence.runId, where: "main", url: evidence.url }
        : undefined;
    const failureUnread = !record && evidence?.kind === "unread";
    if (failureUnread) unreadFailure.add(row.service);
    if (failureUnread || (!record && prFail?.kind === "undecided"))
      unreadMergeFailure.add(row.service);
    const marker = row.pr?.headMarker;
    const targetAt = t.history.indexOf(target.sha);
    const markerPosition = templatePosition(
      { target, history: t.history, ahead: t.ahead },
      marker,
    );
    const olderTarget =
      markerPosition !== undefined && markerPosition > 0
        ? row.target ?? (marker === row.marker ? row.label : undefined)
        : undefined;
    const markerAhead = row.marker ? t.ahead[row.marker] : undefined;
    const templateOnlyAhead =
      !!row.marker &&
      (
        t.history.indexOf(row.marker) >= 0 &&
        0 < t.history.indexOf(row.marker) &&
        t.history.indexOf(row.marker) <= targetAt ||
        markerAhead !== undefined &&
        0 < markerAhead &&
        markerAhead <= targetAt
      );
    const markerUnread =
      row.behind === undefined ||
      !!row.pr && !carries && !olderTarget;
    const prsUnread = !row.pr && row.prsIncomplete === true;
    const stage: RolloutStage = record && !record.recovering
      ? "Stopped"
      : row.behind === undefined || markerUnread || prsUnread || predictionUnread || failureUnread
        ? "Not read"
        : onTarget
          ? settledDone(settle)
            ? "Current"
            : "Verify"
          : !carries
            ? "Deliver"
            : gates.length === 0
              ? "Merge"
              : "Review";
    const note =
      markerUnread || prsUnread || failureUnread
        ? "Evidence"
        : olderTarget
          ? `PR carries ${/\+\d+$/.exec(olderTarget)?.[0] ?? olderTarget}`
          : onTarget && templateOnlyAhead
            ? "template only ahead"
            : settle?.state === "settled" && onTarget
              ? settle.how === "unvalidated"
                ? "no CI run"
                : "green on main"
              : settle?.state === "held" && onTarget
                ? settle.reason
                : undefined;
    const fork: RolloutFork = {
      service: row.service,
      repo: row.repo,
      ...(row.marker && row.label ? { position: { marker: row.marker, label: row.label } } : {}),
      ...(row.pr
        ? { pr: { number: row.pr.number, url: row.pr.url, headSha: row.pr.headSha } }
        : {}),
      carries,
      onTarget,
      ...(merge?.mergedAt && (onTarget || red)
        ? { merged: { at: merge.mergedAt, number: merge.number, url: merge.url } }
        : {}),
      ...(run && (onTarget || red) ? { mainRun: run } : {}),
      ...(settle ? { settle } : {}),
      borrow,
      release: input.releases?.[row.repo] ?? "unread",
      validation: onTarget
        ? cell("green", "ok")
        : prFail?.kind === "stop"
          ? cell(
              "red",
              "bad",
              prFail.record.url ?? row.pr?.url,
              prFail.record.why === "real"
                ? "Validation red on its own code"
                : "Validation hit an environment failure again after its re-run",
            )
          : v.cell,
      review: onTarget ? cell("reviewed", "ok") : carries ? reviewCell(row) : cell("·", "idle"),
      merge: cell("·", "idle"),
      main: onTarget || red ? settleCell(settle, run, judgement, now, context) : cell("·", "idle"),
      ready: carries && gates.length === 0,
      stage,
      gates,
      ...(row.proof?.reasons ? { gateReasons: row.proof.reasons } : {}),
      ...(row.proof?.operatorCodeOwner !== undefined
        ? { operatorCodeOwner: row.proof.operatorCodeOwner }
        : {}),
      ...(row.proof ? { reviewProof: true as const } : {}),
      ...(note ? { note } : {}),
      heldBy: [],
      mergeHolds: [],
      ...(env ? { env: { service: row.service, repo: row.repo, ...env } } : {}),
      ...(record ? { stop: { ...record, state: record.recovering ? "recovering" : "stopped" } } : {}),
      ...(evidence?.kind === "rerunning" ? { rerunning: true as const } : {}),
      ...(red ? { red } : {}),
      ...(merge?.mergedAt && (onTarget || red)
        ? (() => {
            const good = lastGoodBefore(forkRuns, merge.mergedAt as string);
            return good ? { lastGood: good } : {};
          })()
        : {}),
      released: input.releases?.[row.repo] === "at",
      unread: row.behind === undefined || markerUnread || predictionUnread || failureUnread,
      ...(mirror ? { skip: "mirror" } : mirror === null ? { skip: "sync mode unread" } : {}),
      ...(input.phaseEvidence ? {
        phaseEvidence: {
          mainMarker: templatePosition(
            { target, history: t.history, ahead: t.ahead },
            row.marker,
            input.phaseEvidence.repoRead(row.repo),
          ) === undefined ? undefined : row.marker,
          prsRead: input.prsRead?.[row.repo] === true && !row.prsIncomplete,
          openRead: input.phaseEvidence.repoRead(row.repo) && !row.prsIncomplete &&
            (!!row.pr || input.phaseEvidence.openRead(row.repo)),
          repoRead: input.phaseEvidence.repoRead(row.repo),
          pr: row.pr,
          autoMerge: row.pr && input.phaseEvidence.autoMerge(row.pr),
          nextSync: prediction?.state ?? (t.nextSyncProjection ? "unknown" : undefined),
          sync: row.syncing || row.dispatched
            ? "active" as const
            : input.runsRead?.[row.repo] === true && forkRuns ? "idle" as const : "not-read" as const,
          syncUrl: row.syncing?.url,
          mergePress: input.pressed?.[row.repo],
          past: input.historyRead?.[row.repo] === true && input.phaseEvidence.pastRecent(row.repo)
            ? past : undefined,
          headSettlement: settleHead(
            input.repairs?.[row.repo]?.head, forkRuns, input.mainRead?.[row.repo] ?? forkRuns !== undefined,
          ),
          latestMerge: campaign,
          latestSettlement: judged,
        },
      } : {}),
    };
    if (onTarget && merge?.mergedAt) {
      fork.merge = cell(stamp(merge.mergedAt, now, context) ?? "merged", "ok", merge.url);
    } else if (onTarget) fork.merge = cell("on main", "ok");
    return fork;
  });

  const green = (f: RolloutFork) =>
    f.onTarget && f.settle?.state === "settled" && f.settle.how === "green";
  const settled = (f: RolloutFork) => f.onTarget && settledDone(f.settle);
  // Nothing to take a lane: every fork is settled, or its PR and merge are proved not to borrow.
  const takesLane = (f: RolloutFork) =>
    settled(f)
      ? f.borrow.merge && f.borrow.proved.merge
      : f.onTarget
        ? f.borrow.merge
        : f.borrow.pr || f.borrow.merge;
  const borrows = forks.some(takesLane);
  const ordering = (input.ordering ?? []).filter((r) => forks.some((f) => f.service === r.service));
  for (const rule of borrows ? ordering : []) {
    const fork = forks.find((f) => f.service === rule.service);
    if (!fork || fork.onTarget) continue;
    const held = rule.after.filter((a) => {
      const before = forks.find((f) => f.service === a);
      return before !== undefined && !settled(before);
    });
    fork.heldBy = [...new Set([...fork.heldBy, ...held])];
  }

  const cohort = forks.filter((f) => f.stop);
  const stops = cohort.filter((f) => f.stop?.state === "stopped");
  const inCohort = new Set(cohort.map((f) => f.service));
  const total = forks.length;
  const merged = forks.filter((f) => f.onTarget).length;
  const allOn = forks.every((f) => f.onTarget);
  const lastMerged = latest(forks.map((f) => f.merged?.at));
  const finished = latest(forks.map((f) => (f.settle?.state === "settled" ? f.settle.at : undefined)));
  const recentDone =
    allOn && !!lastMerged && now.getTime() - Date.parse(lastMerged) <= DONE_WINDOW_MS;
  const provedTemplateOnly =
    allOn &&
    t.steps.some((step) => step.changes.length > 0) &&
    t.steps.every((step) =>
      step.unread === 0 && step.templateOnly === step.changes.length);
  if (
    reaching.length === 0 &&
    cohort.length === 0 &&
    !recentDone &&
    !provedTemplateOnly
  ) return undefined;

  const moving = forks.some((f) => f.carries || (!f.onTarget && f.validation.tone === "run"));
  const phase: RolloutPhase =
    cohort.length > 0
      ? "stopped"
      : forks.every(settled)
        ? "done"
        : merged === 0 && !moving
          ? "ready"
          : "rolling";

  // Merges take the free lanes first; dispatches get what is left.
  const room = laneRoom(lanes);
  // While a stop holds, only the recovery cohort moves, and only on evidence this sweep read itself.
  const moves = (f: RolloutFork) =>
    (phase !== "stopped" || inCohort.has(f.service)) && !staleEvidence.has(f.service);
  const mergeable = forks.filter(
    (f) =>
      f.ready &&
      !f.skip &&
      f.heldBy.length === 0 &&
      moves(f) &&
      !lanes.inflight.some((l) => l.repo === f.repo),
  );
  // The last wave is every fork merged since the campaign started, until M4 records waves; a press
  // the sweep has not seen land is a member too.
  // The red merge a stopped fork's fix supersedes: exactly the main run its stop was proved on.
  const superseded = new Set<string>();
  const hold = forks.flatMap((f): NonNullable<RolloutModel["hold"]> => {
    const sent = input.pressed?.[f.repo];
    const seen = observedMerge.get(f.repo);
    if (sent && !(seen && Date.parse(seen) >= Date.parse(sent))) {
      return [{ service: f.service, reason: "merge not seen yet" }];
    }
    if (f.settle?.state === "red" && f.stop?.where === "main" && f.stop.run === f.settle.run.id) {
      superseded.add(f.service);
    }
    return f.settle && f.settle.state !== "settled"
      ? [{
          service: f.service,
          reason:
            f.settle.state === "held"
              ? f.settle.reason
              : f.settle.state === "red"
                ? f.settle.newerMainRunning ? "newer main run running" :
                  f.settle.repairUnread ? "later main repair proof not read" :
                  unreadFailure.has(f.service) ? "failed jobs not read" : "main run red"
                : f.settle.why === "running"
                  ? "main run running"
                  : f.settle.why === "filtered"
                    ? "path-filtered push inside the grace"
                    : "main run not started",
          ...((f.settle.state === "held" && f.settle.atLeast) ||
            (f.settle.state === "red" && f.settle.repairUnread) || unreadFailure.has(f.service)
            ? { atLeast: true as const }
            : {}),
        }]
      : [];
  });
  // The red merge a recovery repairs never holds a recovery PR; every other unsettled or unseen merge does.
  const gate = phase === "stopped" ? hold.filter((h) => !superseded.has(h.service)) : hold;
  const settleReason = `merges after ${gate.map(({ service }) => service).join(", ")} ${gate.length === 1 ? "settles" : "settle"}`;
  for (const f of forks) {
    if (f.onTarget) continue;
    if (phase === "stopped" && !inCohort.has(f.service)) {
      for (const { service, stop } of cohort) {
        if (stop) f.mergeHolds.push({ reason: `merges paused: ${service} ${stop.state} on ${stop.where}`, unread: false });
      }
    }
    if (f.heldBy.length)
      f.mergeHolds.push({ reason: `merges after ${f.heldBy.join(", ")}`, unread: false });
    if (gate.length)
      f.mergeHolds.push({ reason: settleReason, unread: gate.some(({ atLeast }) => !!atLeast) });
    for (const service of unreadMergeFailure) {
      if (service !== f.service && !gate.some((h) => h.service === service && h.atLeast))
        f.mergeHolds.push({ reason: `${service}: failed jobs not read`, unread: true });
    }
  }
  // A merge waits on a held environment only when it borrows; the move and the cell both ask this.
  const envHeld = (f: RolloutFork) => !!input.held && f.borrow.merge;
  const lanePicks = mergeable.filter((f) => f.borrow.merge);
  const laneNext = gate.length > 0 ? [] : lanePicks.slice(0, Math.min(lanePicks.length, room));
  const mergeNext =
    gate.length > 0
      ? []
      : mergeable.filter((f) => (!f.borrow.merge || laneNext.includes(f)) && !envHeld(f));
  const mergeWaits = mergeable.filter((f) => !mergeNext.includes(f));
  // A target proved newer than the one a stopped fork failed at, or than its fix PR carries.
  const at = (sha: string | undefined) => (sha ? t.history.indexOf(sha) : -1);
  const newer = (sha: string | undefined) =>
    at(target.sha) >= 0 && at(sha) >= 0 && at(target.sha) < at(sha);
  // A retarget syncs only the stopped forks that still need the target and have nothing carrying it.
  const dispatchable = forks.filter(
          (f) =>
            moves(f) &&
            (!f.stop || newer(f.stop.state === "recovering" ? f.stop.fix ?? f.stop.target : f.stop.target)) &&
            !f.onTarget &&
            !f.unread &&
            !f.skip &&
            !f.carries &&
            f.validation.tone !== "run" &&
            f.stage !== "Not read" &&
            !lanes.inflight.some((l) => l.repo === f.repo),
        );
  const left = Math.max(0, room - laneNext.length);
  const dispatchNext = dispatchable.slice(0, Math.min(dispatchable.length, left));
  const dispatchWaits = dispatchable.slice(dispatchNext.length);

  if (phase === "stopped") {
    for (const f of forks) if (!f.onTarget && !moves(f))
      f.merge = cell("paused", "idle", undefined, f.mergeHolds[0]?.reason);
  }
  for (const f of mergeNext) f.merge = cell("next", "warn", undefined, "merges on the next press");
  for (const f of mergeWaits) {
    f.merge =
      envHeld(f)
        ? cell("env", "idle", undefined, "merges once the environment is deployable")
        : gate.length > 0
          ? cell("held", "idle", undefined, settleReason)
          : laneCell("merge", lanes);
  }
  for (const f of forks) {
    if (f.onTarget || !f.carries || f.heldBy.length === 0 || !moves(f)) continue;
    f.merge = cell("held", "idle", undefined, `merges after ${f.heldBy.join(", ")}`);
  }
  for (const f of dispatchWaits) {
    if (!f.pr) f.validation = laneCell("Sync Template", lanes);
  }
  for (const f of dispatchNext) {
    if (f.pr) continue;
    f.validation = input.held
      ? cell("env", "idle", undefined, "dispatches once the environment is deployable")
      : cell("next", "warn", undefined, "Sync Template dispatches on the next press");
  }

  // A PR still to validate takes a lane for that and one for its merge; a green one only the merge.
  const needed = forks.reduce((n, f) => {
    if (f.onTarget) return n;
    const own = f.carries && f.validation.tone === "ok" ? 0 : f.borrow.pr ? 1 : 0;
    return n + own + (f.borrow.merge ? 1 : 0);
  }, 0);
  const togo = forks.filter((f) => !f.onTarget).length;
  const waves = planWaves(
    forks,
    borrows ? lanes.cap : null,
    forks.some((f) => f.settle && !unreadHistory.has(f.service)) ? 1 : 0,
  );
  const fire = nextFire(toCrons([SYNC_UPSTREAM_CRON]), now);
  const stepFrom = t.steps[t.steps.length - 1];

  // An environment failure is re-run once, after the other lanes drain, on a deployable environment.
  const drained = lanes.inflight.length === 0 && !lanes.unread && !input.held;
  const envReruns = forks.flatMap((f) => (f.env && moves(f) ? [f.env] : []));
  // A recovery PR joins the review list only when it carries the target and passes the normal gates.
  const reviewNext = forks.filter(
    (f) =>
      (f.stage === "Review" || (f.stage === "Stopped" && f.carries)) &&
      moves(f) &&
      f.gates.length === 1 &&
      f.gates[0] === "needs review" &&
      !f.skip,
  );
  // A stop waits on a fix forward until its fork's newest delivery is underway.
  const awaitingFix = stops.some(
    (f) =>
      f.validation.tone !== "run" &&
      !dispatchWaits.includes(f) &&
      (!f.carries || f.validation.tone === "bad"),
  );
  const chosen: RolloutNext =
    phase === "done"
      ? "release"
      : phase === "stopped"
        ? mergeNext.length > 0
          ? "merge"
          : reviewNext.length > 0 && gate.length === 0
            ? "review"
            : dispatchNext.length > 0
              ? "retarget"
              : envReruns.length > 0 && drained
                ? "rerun"
                : awaitingFix
                  ? "stopped"
                  : "wait"
        : mergeNext.length > 0
          ? "merge"
          : reviewNext.length > 0 && hold.length === 0
            ? "review"
          : dispatchNext.length > 0
            ? phase === "ready"
              ? "start"
              : "dispatch"
            : envReruns.length > 0 && drained
              ? "rerun"
              : phase === "ready"
                ? "start"
                : "wait";
  // A held environment takes no new lane: nothing that deploys is offered until it reads deployable.
  const next: RolloutNext =
    input.held &&
    borrows &&
    ["start", "review", "dispatch", "rerun", "retarget", "wait"].includes(chosen)
      ? "env"
      : chosen;

  return {
    phase,
    next,
    ...(input.held ? { held: input.held } : {}),
    ...(input.held && input.heldSince ? { heldSince: input.heldSince } : {}),
    head: {
      sha: head.sha,
      ...(t.latestTag && t.mainAhead !== undefined
        ? { tag: t.latestTag, ahead: t.mainAhead }
        : {}),
    },
    target: {
      sha: target.sha,
      at: target.at,
      label,
      url: githubUrl(TEMPLATE_REPO, `/commit/${target.sha}`),
    },
    ...(stepFrom && stepFrom.marker !== target.sha
      ? { from: { sha: stepFrom.marker, label: stepFrom.label } }
      : {}),
    changes,
    reaching: reaching.length,
    consequences,
    borrows,
    ...(hold.length > 0 ? { hold } : {}),
    lanes: {
      cap: lanes.cap,
      busy: lanes.inflight.length,
      room: Number.isFinite(room) ? room : togo,
      needed,
      waves,
      ...(lanes.unread ? { unread: lanes.unread } : {}),
    },
    ordering,
    ...(input.phaseEvidence ? {
      phaseEvidence: { history: t.history, ahead: t.ahead, laneLoad: lanes },
    } : {}),
    forks,
    ...(t.reviewPosition ? { reviewPosition: t.reviewPosition } : {}),
    total,
    merged,
    mainGreen: forks.filter(green).length,
    stops,
    stopRecords: Object.fromEntries(
      cohort.map((f) => {
        const { state: _state, ...record } = f.stop as NonNullable<RolloutFork["stop"]>;
        return [f.repo, record];
      }),
    ),
    ...(from < Date.parse(target.at) && hold.length > 0
      ? { campaignFrom: new Date(from).toISOString() }
      : {}),
    mergeNext,
    mergeWaits,
    dispatchNext,
    dispatchWaits,
    envReruns,
    reviewNext,
    reviews: forks.filter(
      (f) => f.carries && (f.review.tone === "warn" || f.review.tone === "bad"),
    ),
    ...(() => {
      const started = earliest(
        forks.flatMap((f) => [
          f.carries ? t.rows.find((r) => r.service === f.service)?.pr?.createdAt : undefined,
          f.onTarget ? f.merged?.at : undefined,
          t.rows.find((r) => r.service === f.service)?.syncing?.createdAt,
          t.rows.find((r) => r.service === f.service)?.dispatched,
        ]),
      );
      return started ? { started } : {};
    })(),
    ...(phase === "done" && finished ? { finished } : {}),
    released: forks.filter((f) => f.released).length,
    ...(forks.some((f) => f.release === "unread") ? { releasedAtLeast: true as const } : {}),
    rerunsUsed: forks
      .filter((f) => f.onTarget && ((f.settle?.state === "settled" ? f.settle.repairedFrom : undefined)?.attempt ?? f.mainRun?.attempt ?? 1) > 1)
      .map((f) => f.service),
    schedule: {
      ...(fire !== undefined ? { upstream: new Date(fire).toISOString() } : {}),
      ...upstreamOpens(input.upstream),
      ...(t.nextSync ? { template: t.nextSync } : {}),
      templateOpens:
        t.nextSyncProjection?.opens ??
        forks.filter((f) => !f.onTarget && !f.pr && f.validation.tone !== "run").length,
      templateOpeners:
        t.nextSyncProjection?.opening ??
        forks
          .filter((f) => !f.onTarget && !f.pr && f.validation.tone !== "run")
          .map(({ service }) => service),
    },
  };
}
