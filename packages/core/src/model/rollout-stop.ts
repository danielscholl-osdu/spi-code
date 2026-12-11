// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ReadRecord } from "../evidence/index.js";
import type { CheckFact, Facts, JobDetail, PrFact, RolloutStopFact, RunFact } from "../facts.js";
import { FAILED_CONCLUSIONS, latestChecks } from "./checks.js";
import { failedJobs, type RerunJudgement, rerunRule, SUMMARY_JOB } from "./rerun-rule.js";
import type { TemplateModel } from "./template.js";

/** A stop the rollout proved: a real failure, or an environment failure on its second attempt. */
export type StopRecord = RolloutStopFact;

/** What one fork's newest delivery says about a failure, from this sweep's facts alone. */
export type FailureEvidence =
  | { kind: "stop"; record: StopRecord }
  | { kind: "env"; runId: number; at: string; url?: string; job?: JobDetail }
  | { kind: "rerunning"; runId: number }
  | { kind: "unread" }
  | { kind: "undecided" };

const VALIDATION = "Validation";

function failedOf(checks: readonly CheckFact[]): CheckFact[] {
  return checks.filter((c) => c.status === "COMPLETED" && FAILED_CONCLUSIONS.has(c.conclusion ?? ""));
}

function judged(
  rerun: RerunJudgement,
  stop: Omit<StopRecord, "why" | "url">,
  url: string | undefined,
): FailureEvidence {
  const at = { ...(url || rerun.job?.url ? { url: rerun.job?.url ?? url } : {}) };
  if (rerun.state === "real") return { kind: "stop", record: { ...stop, why: "real", ...at } };
  if (rerun.state === "retried" && rerun.verdict === "Environment")
    return { kind: "stop", record: { ...stop, why: "environment", ...at } };
  if (rerun.state === "eligible" || rerun.state === "held") {
    return {
      kind: "env",
      runId: stop.run,
      at: stop.at,
      ...at,
      ...(rerun.job ? { job: rerun.job } : {}),
    };
  }
  return { kind: "undecided" };
}

/** Whether a PR job's detail came from this sweep's read, not a failed or retained one. */
export function detailsRead(
  records: readonly ReadRecord[] | undefined,
): (repo: string, id: number) => boolean {
  return (repo, id) =>
    !(records ?? []).some(
      (r) =>
        (r.object === `repos/${repo}/actions/jobs/${id}` ||
          r.object.startsWith(`repos/${repo}/check-runs/${id}/`)) &&
        (r.failure !== undefined || r.retainedFrom !== undefined),
    );
}

/**
 * A template PR's own Validation: a real failure stops even beside an annotated job, a second environment
 * failure stops, a first one is owed a re-run, and a job not read or not decided offers nothing.
 */
export function prEvidence(input: {
  pr: PrFact;
  details: Record<string, JobDetail>;
  read: (repo: string, id: number) => boolean;
  deployable: boolean;
}): FailureEvidence | undefined {
  const { pr } = input;
  const all = pr.checks.filter((c) => c.workflow === VALIDATION && c.name !== SUMMARY_JOB);
  const latest = latestChecks(all);
  const tries = (c: CheckFact) => all.filter((o) => o.runId === c.runId && o.name === c.name);
  if (latest.some((c) => c.status !== "COMPLETED")) {
    const again = latest.find(
      (c) =>
        c.status !== "COMPLETED" &&
        c.runId !== undefined &&
        failedOf(tries(c).filter((o) => o.id < c.id)).length > 0,
    );
    return again?.runId !== undefined ? { kind: "rerunning", runId: again.runId } : undefined;
  }
  const failed = failedOf(latest);
  const first = failed[0];
  if (!first?.runId) return failed.length > 0 ? { kind: "undecided" } : undefined;
  const jobs = failed.map((c) => input.details[`${pr.repo}#${c.id}`]);
  const complete = failed.every((c, i) => jobs[i] !== undefined && input.read(pr.repo, c.id));
  const known = jobs.filter((j): j is JobDetail => j !== undefined);
  const attempt = Math.max(1, ...failed.map((c) => tries(c).length));
  const at =
    failed
      .flatMap((c) => (c.completedAt ? [c.completedAt] : []))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? pr.updatedAt;
  if (!complete) return { kind: "unread" };
  if (failedJobs(known).length === 0) return { kind: "undecided" };
  const rerun = rerunRule({
    attempt,
    jobs: known.map((j) => ({ ...j, attempt: Math.max(attempt, j.attempt ?? 1) })),
    complete,
    deployable: input.deployable,
  });
  return judged(
    rerun,
    { where: "PR", at, run: first.runId, pr: pr.number, head: pr.headSha },
    first.url,
  );
}

/** A campaign merge's red main run, judged by the same rule as main's own line. */
export function mainEvidence(input: {
  run: RunFact;
  jobs: readonly JobDetail[] | undefined;
  rerun: RerunJudgement | undefined;
  complete: boolean;
}): FailureEvidence {
  const { run, rerun } = input;
  if (!input.jobs || !input.complete) return { kind: "unread" };
  if (!rerun) return { kind: "undecided" };
  return judged(rerun, { where: "main", at: run.updatedAt, run: run.id }, run.url);
}

/**
 * The stops a sweep leaves for the next one, so a gap in what it reads never clears a proved stop: with no
 * rollout drawn because the template was not read, the last sweep's stops stay as they were.
 */
export function keepStops(
  facts: Facts,
  model: { rollout?: { stopRecords: Record<string, StopRecord> }; template: TemplateModel },
): void {
  const { head, target, rows } = model.template;
  const read = !!head && !!target && rows.length > 0;
  const kept = model.rollout?.stopRecords ?? (read ? {} : facts.rolloutStops);
  if (kept && Object.keys(kept).length > 0) facts.rolloutStops = kept;
  else delete facts.rolloutStops;
}
