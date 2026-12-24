// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CheckFact, ForkRuns, JobDetail, PastPrFact, PrFact, RunFact } from "../facts.js";
import { failedChecks } from "./checks.js";

const FAILURES: ReadonlySet<string> = new Set(["failure", "timed_out", "startup_failure"]);

export function workflowRunFailed(run: Pick<RunFact, "status" | "conclusion">): boolean {
  return run.status === "completed" && FAILURES.has(run.conclusion ?? "");
}

type WorkflowAttempt = Pick<RunFact, "createdAt" | "attempt" | "status" | "conclusion"> & {
  id?: number;
  startedAt?: string | undefined;
};

/** The job and the commit status that build a sync PR's tree. */
export const SYNC_BUILD = "Sync Build";
const CASCADE_GUARD = "Check for active cascades";

export const failedJob = ({ conclusion }: Pick<JobDetail, "conclusion">) => FAILURES.has(conclusion ?? "");

/** Whether a failed job's cause is still to be read: its log failed to read, or was never asked for. */
export const logUnread = ({ log, reason }: Pick<JobDetail, "log" | "reason">) =>
  log === "failed" || (log === undefined && !reason);

/** The Sync Build commit status among a sync PR's failing checks. */
export const syncBuildStatus = (pr: PrFact): CheckFact | undefined =>
  failedChecks(pr).find(({ name, posted }) => posted && name === SYNC_BUILD);

/** The failed Sync Build job behind a posted status, in its run's current attempt. */
export function syncBuildJob(runs: ForkRuns | undefined, check: CheckFact): JobDetail | undefined {
  if (!check.posted || check.name !== SYNC_BUILD || check.runId === undefined) return undefined;
  const attempt = Object.entries(runs?.syncRunJobs ?? {}).find(([key]) => key.startsWith(`${check.runId}#`));
  return attempt?.[1].find((job) => job.name === SYNC_BUILD && failedJob(job));
}

/**
 * Whether a failed Sync Upstream run is the sync's own failure. It is not when the run stopped at
 * its guard because a cascade is active, nor when only the build of the PR it brought failed and
 * that PR says so or has merged since. Unread jobs leave it a failure.
 */
export function syncItselfFailed(
  runs: ForkRuns | undefined,
  run: Pick<RunFact, "id" | "attempt" | "createdAt">,
  open: PrFact | undefined,
  past: readonly PastPrFact[] | undefined,
): boolean {
  const failed = (runs?.syncRunJobs?.[`${run.id}#${run.attempt}`] ?? []).filter(failedJob);
  if (!failed.length) return true;
  if (failed.every(({ failedStep }) => failedStep === CASCADE_GUARD)) return false;
  if (!failed.every(({ name }) => name === SYNC_BUILD)) return true;
  return open
    ? !failedChecks(open).some(({ name, posted, runId }) => posted && name === SYNC_BUILD && runId === run.id)
    : !past?.some(({ base, mergedAt }) =>
        base === "fork_upstream" && mergedAt && Date.parse(mergedAt) > Date.parse(run.createdAt));
}

/** When a completed run reached its result. */
export function runFailedAt(run: Pick<RunFact, "updatedAt">): string {
  return run.updatedAt;
}

const later = <T extends WorkflowAttempt>(a: { run: T; at: number }, b: { run: T; at: number }) =>
  (a.at - b.at || (a.run.id ?? 0) - (b.run.id ?? 0) || a.run.attempt - b.run.attempt ||
    Number(a.run.conclusion === "success") - Number(b.run.conclusion === "success")) > 0;

/** The failure still active in one workflow's runs, if no later attempt succeeded. */
export function workflowFailure<T extends WorkflowAttempt>(runs: readonly T[]): T | undefined {
  const byRun = new Map<number | T, { run: T; at: number }>();
  for (const run of runs) {
    if (run.status !== "completed" ||
        (run.conclusion !== "success" && !workflowRunFailed(run))) continue;
    const key = run.id ?? run;
    const at = Date.parse(run.startedAt ?? run.createdAt);
    const known = byRun.get(key);
    // A later attempt starts after every earlier one, so the run is as late as its latest known start.
    byRun.set(key, known
      ? { run: run.attempt > known.run.attempt ? run : known.run, at: Math.max(at, known.at) }
      : { run, at });
  }
  let latest: { run: T; at: number } | undefined;
  for (const entry of byRun.values()) if (!latest || later(entry, latest)) latest = entry;
  return latest?.run.conclusion === "success" ? undefined : latest?.run;
}
