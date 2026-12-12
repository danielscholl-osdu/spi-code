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
  stop: Omit<StopRecord, "why" | "url" | "target" | "from" | "fix">,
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

/** A template PR's newest Validation run on its head: the run with the highest id, its latest check per job. */
export function currentValidation(pr: PrFact): { runId: number; checks: CheckFact[] } | undefined {
  const all = pr.checks.filter((c) => c.workflow === VALIDATION && c.name !== SUMMARY_JOB);
  if (all.length === 0 || all.some((c) => c.runId === undefined)) return undefined;
  const runId = Math.max(...all.map((c) => c.runId as number));
  return { runId, checks: latestChecks(all.filter((c) => c.runId === runId)) };
}

/**
 * A template PR's own Validation, from its newest run alone and each job's own attempt: a real failure stops
 * even beside an annotated job, a second environment failure stops, a first one is owed a re-run, and a job
 * not read or not decided offers nothing.
 */
export function prEvidence(input: {
  pr: PrFact;
  details: Record<string, JobDetail>;
  read: (repo: string, id: number) => boolean;
  deployable: boolean;
}): FailureEvidence | undefined {
  const { pr } = input;
  const current = currentValidation(pr);
  if (!current) {
    const failed = failedOf(pr.checks.filter((c) => c.workflow === VALIDATION && c.name !== SUMMARY_JOB));
    return failed.length > 0 ? { kind: "undecided" } : undefined;
  }
  const { runId, checks } = current;
  const detail = (c: CheckFact) =>
    input.read(pr.repo, c.id) ? input.details[`${pr.repo}#${c.id}`] : undefined;
  const pending = checks.filter((c) => c.status !== "COMPLETED");
  if (pending.length > 0) {
    return pending.some((c) => (detail(c)?.attempt ?? 1) > 1) ? { kind: "rerunning", runId } : undefined;
  }
  const failed = failedOf(checks);
  const first = failed[0];
  if (!first) return undefined;
  const jobs = failed.map(detail);
  if (jobs.some((j) => j === undefined)) return { kind: "unread" };
  const known = jobs as JobDetail[];
  if (failedJobs(known).length === 0 || known.some((j) => j.attempt === undefined)) {
    return { kind: "undecided" };
  }
  const attempt = Math.max(...known.map((j) => j.attempt as number));
  const at =
    failed
      .flatMap((c) => (c.completedAt ? [c.completedAt] : []))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? pr.updatedAt;
  const rerun = rerunRule({ attempt, jobs: known, complete: true, deployable: input.deployable });
  return judged(rerun, { where: "PR", at, run: runId, pr: pr.number, head: pr.headSha }, first.url);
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

/** When the campaign began: the target's time, or the earliest a kept stop or kept start recorded. */
export function campaignFrom(
  targetAt: string,
  stops: Record<string, StopRecord> | undefined,
  kept?: { from: string },
): string {
  return [
    targetAt,
    ...Object.values(stops ?? {}).flatMap((s) => (s.from ? [s.from] : [])),
    ...(kept ? [kept.from] : []),
  ].sort((a, b) => Date.parse(a) - Date.parse(b))[0] as string;
}

/**
 * The stops and campaign start a sweep leaves for the next one, so a gap in what it reads never clears a
 * proved stop or an unsettled wave: with no rollout drawn because the template was not read, both stay.
 */
export function keepStops(
  facts: Facts,
  model: {
    rollout?: { stopRecords: Record<string, StopRecord>; campaignFrom?: string };
    template: TemplateModel;
  },
): void {
  const { head, target, rows } = model.template;
  const read = !!head && !!target && rows.length > 0;
  const kept = model.rollout?.stopRecords ?? (read ? {} : facts.rolloutStops);
  if (kept && Object.keys(kept).length > 0) facts.rolloutStops = kept;
  else delete facts.rolloutStops;
  const from = model.rollout
    ? model.rollout.campaignFrom
    : read
      ? undefined
      : facts.rolloutCampaign?.from;
  if (from) facts.rolloutCampaign = { from };
  else delete facts.rolloutCampaign;
}
