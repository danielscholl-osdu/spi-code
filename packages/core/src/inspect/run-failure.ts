// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ReadRecord } from "../evidence/index.js";
import type { ForkRuns, RunFact } from "../facts.js";
import { classOf } from "../model/attribution.js";
import { failedCheckNext } from "../model/next.js";
import { failurePath } from "../model/queue.js";
import { failedSyncJobs, logUnread, SYNC_BUILD, workflowRunFailed } from "../model/workflow-failure.js";
import type { Voice } from "../voice.js";
import { FAILED_JOB_LOG } from "./item-evidence.js";

type Read = Pick<ReadRecord, "source" | "object">;

export interface RunFailure<R extends Read = ReadRecord> {
  /** The failed job and step, when the run's jobs were read. */
  job?: { path: string; url: string };
  reason?: string;
  next: string;
  notRead: string[];
  /** The reads behind the run, its jobs and their logs. */
  evidence: R[];
}

/** A failed Sync Upstream run's current attempt as the sweep read it. */
export function syncRunFailure<R extends Read>(
  runs: ForkRuns | undefined, repo: string, run: RunFact, reads: readonly R[], voice: Voice,
): RunFailure<R> | undefined {
  if (!workflowRunFailed(run)) return undefined;
  const failed = failedSyncJobs(runs, run);
  // The job a status reports comes first, so the run and its PR give the same reason and gap.
  const job = failed.find(({ name }) => name === SYNC_BUILD) ??
    failed.find(({ failedStep }) => failedStep) ?? failed[0];
  const base = `repos/${repo}/actions/runs/${run.id}`;
  const evidence = reads.filter(({ source, object }) =>
    (source === repo && object === "fork-runs") || object === base ||
    object.startsWith(`${base}/attempts/${run.attempt}/jobs?`) ||
    failed.some(({ id }) => object === `repos/${repo}/actions/jobs/${id}/logs` ||
      object.startsWith(`repos/${repo}/check-runs/${id}/annotations`)));
  const path = job && failurePath({ check: job.name, step: job.failedStep });
  const cls = job ? classOf(job.name, "sync", job.failedStep, job) : "UNREAD";
  return {
    ...(job && path ? { job: { path, url: job.url } } : {}),
    ...(job?.reason ? { reason: job.reason } : {}),
    next: `${failedCheckNext(cls, path, job?.reason, voice)}.`,
    notRead: !job || logUnread(job) ? [FAILED_JOB_LOG] : [],
    evidence,
  };
}
