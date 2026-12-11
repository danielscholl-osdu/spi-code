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

/** One fork's latest campaign merge, judged by the main run on its own merge SHA and never by time. */
export type Settlement =
  | { state: "settled"; how: "green" | "unvalidated"; at: string; run?: RunFact }
  | { state: "pending"; why: "running" | "awaiting" | "filtered"; run?: RunFact }
  | { state: "red"; run: RunFact }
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

// Every run created after the merge is in the list when the list is whole, or reaches back past the merge.
function covers(runs: ForkRuns, mergedAt: string): boolean {
  const history = runs.history?.main;
  if (history?.complete) return true;
  if (history?.from !== undefined) return Date.parse(history.from) <= Date.parse(mergedAt);
  return !history && runs.main.length < MAIN_RUNS_READ;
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
): { rows: readonly PastPrFact[] | undefined; read: boolean } {
  const list = github?.lists?.[repo]?.pastPrs;
  if (!list) return { rows: legacy, read: pastPrsRead(records, repo) };
  const own = (records ?? []).filter((r) => r.source === "github" && r.object === repo);
  return {
    rows: list.data?.rows,
    read:
      !!list.data &&
      unspoiled(list.read) &&
      list.read.completeness.kind === "complete" &&
      own.every(unspoiled),
  };
}

export function settleMerge(input: {
  merge: CampaignMerge;
  runs: ForkRuns | undefined;
  runsRead: boolean;
  borrow?: ForkBorrow;
  now: Date;
}): Settlement {
  const { merge, runs, now } = input;
  if (!merge.sha) return held("merge SHA not read", true);
  if (!runs || !input.runsRead) return held("main runs not read", true);
  const run = newest(runs.main.filter((candidate) => candidate.sha === merge.sha));
  if (run) {
    if (run.status !== "completed") return { state: "pending", why: "running", run };
    return run.conclusion === "success"
      ? { state: "settled", how: "green", at: run.updatedAt, run }
      : { state: "red", run };
  }
  if (!covers(runs, merge.at)) return held("main run history capped", true);
  const push = input.borrow?.push;
  const filtered = push?.sha === merge.sha && push.proved.run && !push.run;
  const until = Date.parse(merge.at) + PATH_FILTER_GRACE_MS;
  if (filtered) {
    return now.getTime() < until
      ? { state: "pending", why: "filtered" }
      : { state: "settled", how: "unvalidated", at: new Date(until).toISOString() };
  }
  return now.getTime() < until
    ? { state: "pending", why: "awaiting" }
    : held("expected main run absent");
}

export function settledDone(settlement: Settlement | undefined): boolean {
  return settlement === undefined || settlement.state === "settled";
}
