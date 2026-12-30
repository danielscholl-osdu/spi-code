// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { JobEndedSchema, type JobSummary } from "@spi-code/contracts";
import type { JobEntry, TimelineEntry, ToolCall } from "./types.js";

export type EndedJob = Extract<JobSummary, { state: "ended" }>;

const parsed = (result: unknown): unknown => {
  if (typeof result !== "string") return result;
  try {
    return JSON.parse(result) as unknown;
  } catch {
    return undefined;
  }
};

const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object" && !Array.isArray(value) ? Reflect.get(value, key) : undefined;

/** The job an spi call started, by its result: its id, and how it ended when it ended at once. */
export function startedJob(
  args: unknown,
  result: unknown,
): { jobId: string; argv: string[]; ended?: EndedJob } | undefined {
  const value = parsed(result);
  const jobId = field(value, "jobId");
  if (typeof jobId !== "string" || !jobId) return undefined;
  const given = field(args, "argv");
  const argv = Array.isArray(given) ? given.filter((word) => typeof word === "string") : [];
  const ended = JobEndedSchema.safeParse(value);
  if (!ended.success || ended.data.jobId !== jobId) return { jobId, argv };
  const { result: _, ...summary } = ended.data;
  return { jobId, argv, ended: summary };
}

const OUTCOME: Record<EndedJob["outcome"], string> = {
  succeeded: "Done",
  failed: "Failed",
  cancelled: "Stopped",
};

/** "Running", "Done", "Failed, exit 2", "Stopped". */
export function jobWords(job: JobSummary | undefined, stopping: boolean): string | undefined {
  if (stopping && job?.state !== "ended") return "Stopping";
  if (!job) return undefined;
  if (job.state === "running") return "Running";
  const code = job.outcome === "failed" && job.exitCode !== null ? `, exit ${job.exitCode}` : "";
  return `${OUTCOME[job.outcome]}${code}`;
}

/**
 * The entries with each job the host lists that no call drew, at the end of the turn it started in:
 * a call stopped before its job id came back, or a draft Fusion set aside, leaves its job running
 * with no row. While an spi call runs, the newest such job may be that call's when it started
 * after the call's turn did, so it waits for the call.
 */
export function ledgerJobs(
  entries: readonly TimelineEntry[],
  threadId: string,
  listed: readonly JobSummary[] | undefined,
): readonly TimelineEntry[] {
  if (!listed?.length) return entries;
  const drawn = new Set(entries.flatMap((entry) => (entry.kind === "job" ? [entry.jobId] : [])));
  const unmatched = listed
    .filter(({ jobId }) => !drawn.has(jobId))
    .sort((a, b) => a.startedAt - b.startedAt);
  const turns = entries.flatMap((entry) =>
    entry.kind === "turn" && entry.startedAt !== undefined
      ? [{ turnId: entry.turnId, startedAt: entry.startedAt }]
      : [],
  );
  const active = entries.find(
    (entry): entry is ToolCall =>
      entry.kind === "call" && entry.name === "spi" && entry.status === "running",
  );
  if (active) {
    const since = turns.find(({ turnId }) => turnId === active.turnId)?.startedAt;
    const newest = unmatched.at(-1);
    if (newest && (since === undefined || newest.startedAt >= since)) unmatched.pop();
  }
  if (!unmatched.length) return entries;
  const last = new Map<string, number>();
  for (const [at, entry] of entries.entries())
    if ("turnId" in entry && entry.turnId) last.set(entry.turnId, at);
  const after = new Map<number, JobEntry[]>();
  for (const job of unmatched) {
    const turnId = turns.filter(({ startedAt }) => startedAt <= job.startedAt).at(-1)?.turnId ?? "";
    const at = last.get(turnId) ?? entries.length - 1;
    const row: JobEntry = {
      kind: "job",
      id: `job:${job.jobId}`,
      turnId,
      threadId,
      jobId: job.jobId,
      argv: job.argv,
    };
    after.set(at, [...(after.get(at) ?? []), row]);
  }
  const joined: TimelineEntry[] = [...(after.get(-1) ?? [])];
  for (const [at, entry] of entries.entries()) joined.push(entry, ...(after.get(at) ?? []));
  return joined;
}
