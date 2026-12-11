// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ForkRuns, RunFact } from "../facts.js";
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
  const filtered = input.borrow?.proved.run === true && input.borrow.run === false;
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
