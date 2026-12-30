// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { PROTOCOL_VERSION } from "./watch/messages.js";

const id = z.string().min(1);
const milliseconds = z.number().int().nonnegative();
const sha = z.string().regex(/^[a-f0-9]{40}$/u);

/** passed: success or neutral; skipped: skipped; failed: every other completed conclusion; running: not completed. */
export const CheckGroupSchema = z.enum(["failed", "running", "passed", "skipped"]);
export const CheckRowSchema = z.strictObject({
  name: z.string().min(1),
  group: CheckGroupSchema,
  /** An https link to the check on the forge; null when GitHub gave none. */
  link: z.string().nullable(),
  /** The workflow a GitHub Actions check run belongs to, when it was read. */
  workflow: z.string().min(1).optional(),
});

/**
 * One read of a head's checks. A read cut short by paging, or with a completed row that has no
 * conclusion, is not_read, never a partial count. settled is false while any source on the head
 * (check runs, commit statuses, workflow runs) is unfinished, even when no row shows it yet.
 */
export const CheckReadSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("read"),
    at: milliseconds,
    head: sha,
    settled: z.boolean(),
    rows: z.array(CheckRowSchema),
  }),
  z.strictObject({
    state: z.literal("not_read"),
    at: milliseconds,
    head: sha.optional(),
    reason: z.string(),
  }),
]);

export type CheckGroup = z.infer<typeof CheckGroupSchema>;
export type CheckRow = z.infer<typeof CheckRowSchema>;
export type CheckRead = z.infer<typeof CheckReadSchema>;
export interface CheckCounts {
  failed: number;
  running: number;
  done: number;
}

export function checkCounts(rows: readonly CheckRow[]): CheckCounts {
  const counts = { failed: 0, running: 0, done: 0 };
  for (const { group } of rows)
    if (group === "failed") counts.failed++;
    else if (group === "running") counts.running++;
    else counts.done++;
  return counts;
}

/** "1 failed · 6 running · 8 done": failed first, parts that are zero left out, "No checks" for none. */
export function checkCountWords({ failed, running, done }: CheckCounts): string {
  const parts = [
    failed ? `${failed} failed` : "",
    running ? `${running} running` : "",
    done ? `${done} done` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "No checks";
}

/** The pull request a wait job waits on, and the head it waits on. */
export const WaitTargetSchema = z.strictObject({
  forge: z.literal("github"),
  repository: z.string().min(1),
  number: z.int().positive(),
  head: sha,
});

/**
 * How a job ended. A command: exited (outcome by exit code), could_not_start (never ran),
 * interrupted (ran and ended with no exit code and no Stop: a signal, a log write failure),
 * stopped, cancelled (never ran: stopped while queued, or queued when SPI Code quit), quit (SPI Code
 * quit or restarted while it ran: effects unknown). A wait: passed, failed, no_checks, not_read,
 * stopped, timed_out, head_moved, quit.
 */
export const JobEndingSchema = z.enum([
  "exited",
  "could_not_start",
  "interrupted",
  "stopped",
  "cancelled",
  "quit",
  "passed",
  "failed",
  "no_checks",
  "not_read",
  "timed_out",
  "head_moved",
]);
export type JobEnding = z.infer<typeof JobEndingSchema>;

/**
 * Whether Copilot has had a job's ending. held: no turn has been given it yet, so the next turn
 * will be; given: a running turn was given it; reported: a turn given it ended without being
 * stopped. A stopped turn puts the ending back to held.
 */
export const JobDeliverySchema = z.enum(["held", "given", "reported"]);
export type JobDelivery = z.infer<typeof JobDeliverySchema>;

const jobKey = { threadId: id, jobId: id };
const job = {
  ...jobKey,
  argv: z.array(z.string()),
  startedAt: milliseconds,
  elapsedMs: milliseconds,
  /** Absent on records written before waits were their own kind: a command. */
  kind: z.enum(["command", "wait"]).optional(),
  wait: WaitTargetSchema.optional(),
  /** What the operator reads for the job, redacted ("spi test legal"); absent: "spi " + argv. */
  label: z.string().min(1).optional(),
  /** A command that waited behind another: when it was queued. startedAt is when it ran. */
  queuedAt: milliseconds.optional(),
  /** The newest output line, redacted and at most 200 characters: stdout, or stderr on failure. */
  lastLine: z.string().optional(),
};

export const JobResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("json"), value: z.json() }),
  z.strictObject({
    kind: z.literal("text"),
    stdout: z.string(),
    stderr: z.string(),
    truncated: z.boolean(),
  }),
]);

/** A command waiting for the thread's running command to end. startedAt equals queuedAt. */
const queued = z.strictObject({ ...job, state: z.literal("queued") });
const running = z.strictObject({ ...job, state: z.literal("running") });
const ended = z.strictObject({
  ...job,
  state: z.literal("ended"),
  endedAt: milliseconds,
  outcome: z.enum(["succeeded", "failed", "cancelled"]),
  exitCode: z.number().int().nullable(),
  reason: z.string().optional(),
  /** Absent on records written before endings were kept. */
  ending: JobEndingSchema.optional(),
  /** A wait: the last read it made, kept when it stopped or timed out. */
  checks: CheckReadSchema.optional(),
  /** A wait that ended because the head moved: the head it moved to. */
  movedTo: sha.optional(),
  /** Absent on records written before delivery was kept: reported. */
  delivery: JobDeliverySchema.optional(),
  /** When delivery became reported. */
  reportedAt: milliseconds.optional(),
});

export const JobSummarySchema = z.discriminatedUnion("state", [queued, running, ended]);
export const JobEndedSchema = ended.extend({ result: JobResultSchema.nullable() });
export const JobStatusSchema = z.discriminatedUnion("state", [queued, running, JobEndedSchema]);

export type JobSummary = z.infer<typeof JobSummarySchema>;
export type JobEnded = z.infer<typeof JobEndedSchema>;
export type JobStatus = z.infer<typeof JobStatusSchema>;
export type JobResult = z.infer<typeof JobResultSchema>;

/** A thread's own request as the card reads it from the forge. read is null when it was not read. */
export const RequestChecksSchema = z.strictObject({
  threadId: id,
  request: z
    .strictObject({
      forge: z.enum(["github", "gitlab"]),
      repository: z.string().min(1),
      number: z.int().positive(),
      /** From the same read as the checks; absent when it was not read. */
      state: z.enum(["open", "draft", "merged", "closed"]).optional(),
      base: z.string().min(1).optional(),
    })
    .nullable(),
  read: CheckReadSchema.nullable(),
});
export type RequestChecks = z.infer<typeof RequestChecksSchema>;

const envelope = <T extends string, K extends "request" | "response", S extends z.ZodType>(
  type: T,
  kind: K,
  payload: S,
) =>
  z.strictObject({
    version: z.literal(PROTOCOL_VERSION),
    id,
    type: z.literal(type),
    kind: z.literal(kind),
    payload,
  });

export const JobStreamSchema = z.enum(["stdout", "stderr"]);
export type JobStream = z.infer<typeof JobStreamSchema>;

export const JobMessageSchema = z.discriminatedUnion("type", [
  envelope("thread.jobs", "request", z.strictObject({ threadId: id })),
  envelope(
    "thread.jobs.result",
    "response",
    z.strictObject({ threadId: id, jobs: z.array(JobSummarySchema) }),
  ),
  envelope("thread.job.stop", "request", z.strictObject(jobKey)),
  envelope("thread.job.stopped", "response", z.strictObject({ ...jobKey, stopped: z.boolean() })),
  envelope(
    "thread.job.log",
    "request",
    z.strictObject({
      ...jobKey,
      stream: JobStreamSchema,
      offset: milliseconds.optional(),
    }),
  ),
  envelope(
    "thread.job.log.result",
    "response",
    z.strictObject({
      ...jobKey,
      stream: JobStreamSchema,
      text: z.string(),
      nextOffset: milliseconds,
      eof: z.boolean(),
      /** false when the job or its log file is gone: never drawn as an empty finished log. */
      available: z.boolean().optional(),
    }),
  ),
  envelope("thread.request.checks", "request", z.strictObject({ threadId: id })),
  envelope("thread.request.checks.result", "response", RequestChecksSchema),
]);
