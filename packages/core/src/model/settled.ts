// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { PAST_PR_PAGE } from "../config.js";
import type { ReadRecord } from "../evidence/index.js";
import type { Facts, ForkRuns, PastPrFact, RunFact } from "../facts.js";
import type { ForkBorrow } from "./borrow.js";

/** How long a merge waits for its main run before a proved path-filtered push counts as settled. */
export const PATH_FILTER_GRACE_MS = 600_000;
/** The main runs the reader takes per fork. */
export const MAIN_RUNS_READ = 5;

export interface CampaignMerge {
  number: number;
  at: string;
  url: string;
  sha?: string;
}

/** One fork's latest campaign merge, judged by its own run or a proved repair on main. */
export type Settlement =
  | { state: "settled"; how: "green" | "unvalidated"; at: string; run?: RunFact; repairedFrom?: RunFact }
  | { state: "pending"; why: "running" | "awaiting" | "filtered"; run?: RunFact }
  | { state: "red"; run: RunFact; repairUnread?: true; newerMainRunning?: true }
  | { state: "held"; reason: string; atLeast?: true };

const held = (reason: string, atLeast = false): Settlement => ({
  state: "held",
  reason,
  ...(atLeast ? { atLeast: true as const } : {}),
});

function newest(runs: readonly RunFact[]): RunFact | undefined {
  return [...runs].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.attempt - a.attempt,
  )[0];
}

export function mergeRun(sha: string, runs: ForkRuns): RunFact | undefined {
  return newest(runs.main.filter((run) => run.sha === sha));
}

function isMainValidation(run: RunFact): boolean {
  return run.branch === "main" && run.event === "push" && run.name === "Validation" &&
    run.path === ".github/workflows/validate.yml" && Number.isFinite(Date.parse(run.createdAt));
}

function latestLaterMainRun(runs: ForkRuns, merge: CampaignMerge, red: RunFact): RunFact | undefined {
  if (cutShort(runs) || red.status !== "completed" || !red.conclusion || red.conclusion === "success" || !isMainValidation(red)) return;
  if (!Number.isFinite(Date.parse(merge.at))) return;
  if (!runs.main.every(isMainValidation) || new Set(runs.main.map((run) => run.id)).size !== runs.main.length) return;
  // The newest-first window covers the merge if it contains the red run without a created-time tie.
  const redAt = Date.parse(red.createdAt);
  if (!runs.main.some((run) => run.id === red.id) ||
      runs.main.some((run) => run.id !== red.id && Date.parse(run.createdAt) === redAt)) return;
  const later = runs.main.filter((run) => Date.parse(run.createdAt) > redAt);
  const latest = newest(later);
  if (!latest || latest.sha === merge.sha ||
      later.some((run) => run.id !== latest.id && Date.parse(run.createdAt) === Date.parse(latest.createdAt))) return;
  return latest;
}

function greenRepair(run: RunFact | undefined, red: RunFact): RunFact | undefined {
  return run?.status === "completed" && run.conclusion === "success" &&
    Date.parse(run.updatedAt) > Date.parse(red.updatedAt) ? run : undefined;
}

/** Time only selects which run to inspect. Neither time nor run order proves ancestry. */
export function repairCandidate(runs: ForkRuns, merge: CampaignMerge, red: RunFact): RunFact | undefined {
  return greenRepair(latestLaterMainRun(runs, merge, red), red);
}

// Every run created after the merge is in the list when the list is whole, or reaches back past the merge.
// A run created with the merge does not prove it: the merge's own run may sit just past the list's end.
function covers(runs: ForkRuns, mergedAt: string): boolean {
  const history = runs.history?.main;
  if (history?.complete) return true;
  if (history?.from !== undefined) return Date.parse(history.from) < Date.parse(mergedAt);
  return !history && runs.main.length < MAIN_RUNS_READ;
}

// GitHub gave fewer runs than the read asks for and has more, so any run may be missing. A full window with older
// runs past it is not cut: `covers` says whether it reaches the merge, and a proved push needs no run in it.
function cutShort(runs: ForkRuns): boolean {
  return runs.history?.main?.complete === false && runs.main.length < MAIN_RUNS_READ;
}

/**
 * A fork's past PRs hold every merge updated since `since` when the read was whole and either the page is short
 * or its least recently updated row predates `since`. Equality does not prove it: a merge at `since` may sit
 * just past the page's end.
 */
export function pastCovers(
  past: readonly PastPrFact[] | undefined,
  since: number,
  read = true,
): boolean {
  if (!past || !read) return false;
  if (past.length < PAST_PR_PAGE) return true;
  const times = past.map((pr) => (pr.updatedAt === undefined ? Number.NaN : Date.parse(pr.updatedAt)));
  return !times.some(Number.isNaN) && Math.min(...times) < since;
}

/** Whether the repository read behind a fork's past PRs finished and returned every node, not a held or failed one. */
export function pastPrsRead(records: readonly ReadRecord[] | undefined, repo: string): boolean {
  if (!records) return true;
  return records
    .filter((r) => r.source === "github" && r.object === repo)
    .every(
      (r) =>
        r.failure === undefined && r.retainedFrom === undefined && r.completeness.kind === "complete",
    );
}

const unspoiled = (r: ReadRecord) => r.failure === undefined && r.retainedFrom === undefined;

/**
 * A fork's past PRs and whether they were read whole, both taken from the same persisted list. The sweep
 * keeps each list's own read beside its rows; a cut on some other nested connection of the repository does
 * not spoil it, but a failed or held repository read still does. Without list data, the repository's rows and read.
 */
export function pastHistory(
  github: Facts["github"]["data"],
  records: readonly ReadRecord[] | undefined,
  repo: string,
  legacy: readonly PastPrFact[] | undefined,
): { rows: readonly PastPrFact[] | undefined; read: boolean; at?: string | undefined } {
  const list = github?.lists?.[repo]?.pastPrs;
  const own = (records ?? []).filter((r) => r.source === "github" && r.object === repo);
  if (!list) return { rows: legacy, read: pastPrsRead(records, repo), at: own[0]?.observedAt };
  return {
    at: list.read.observedAt,
    rows: list.data?.rows,
    read:
      !!list.data &&
      unspoiled(list.read) &&
      list.read.completeness.kind === "complete" &&
      own.every(unspoiled),
  };
}

/**
 * The one decision that a fork's merge settled, for the board, the Template tab, the phases and spi_template. It needs
 * a template merge into main (`latestTemplateMerge`), main's runs read whole and lately (`mainRunsRead`), and a green
 * run or a path-filter proof of that merge's own commit. A proof is of a fixed commit, so it has no age; the runs do.
 */
export function settleMerge(input: {
  merge: CampaignMerge;
  runs: ForkRuns | undefined;
  runsRead: boolean;
  borrow?: ForkBorrow;
  repair?: { head: string | undefined; marker: string | undefined; read: boolean };
  now: Date;
}): Settlement {
  const { merge, runs, now } = input;
  if (!merge.sha) return held("merge SHA not read", true);
  if (!runs || !input.runsRead) return held("main runs not read", true);
  const run = mergeRun(merge.sha, runs);
  if (cutShort(runs) && (!run || run.conclusion === "success")) return held("main run list cut short", true);
  if (run) {
    if (run.status !== "completed") return { state: "pending", why: "running", run };
    if (run.conclusion === "success") return { state: "settled", how: "green", at: run.updatedAt, run };
    const later = input.repair && latestLaterMainRun(runs, merge, run);
    const candidate = greenRepair(later, run);
    const proof = runs.mainRepair;
    if (
      candidate && proof && input.repair?.read &&
      proof.head === input.repair.head && proof.marker === input.repair.marker &&
      proof.mergeSha === merge.sha && proof.mergeRun === run.id && proof.mergeAttempt === run.attempt &&
      proof.run === candidate.id && proof.attempt === candidate.attempt && proof.sha === candidate.sha
    ) {
      return { state: "settled", how: "green", at: candidate.updatedAt, run: candidate, repairedFrom: run };
    }
    return {
      state: "red",
      run,
      ...(candidate ? { repairUnread: true } : {}),
      ...(later?.status === "in_progress" ? { newerMainRunning: true } : {}),
    };
  }
  const push = input.borrow?.push;
  const filtered = push?.sha === merge.sha && push.proved.run && !push.run;
  const until = Date.parse(merge.at) + PATH_FILTER_GRACE_MS;
  if (filtered) {
    return now.getTime() < until
      ? { state: "pending", why: "filtered" }
      : { state: "settled", how: "unvalidated", at: new Date(until).toISOString() };
  }
  if (!covers(runs, merge.at)) return held("main run history capped", true);
  return now.getTime() < until
    ? { state: "pending", why: "awaiting" }
    : held("expected main run absent");
}

/** What Validation says of main's current head alone, from its runs read whole and lately; no other run stands in. */
export function settleHead(
  head: string | undefined, runs: ForkRuns | undefined, runsRead: boolean,
): Settlement {
  if (!head || !runs || !runsRead || cutShort(runs)) return held("main runs not read", true);
  const run = newest(runs.main.filter((candidate) => candidate.sha === head && isMainValidation(candidate)));
  if (!run) return held("expected main run absent");
  if (run.status !== "completed") return { state: "pending", why: "running", run };
  return run.conclusion === "success"
    ? { state: "settled", how: "green", at: run.updatedAt, run }
    : { state: "red", run };
}

export function settledDone(settlement: Settlement | undefined): boolean {
  return settlement === undefined || settlement.state === "settled";
}
