// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { PROTOCOL_VERSION } from "./watch/messages.js";

const id = z.string().min(1);
const milliseconds = z.number().int().nonnegative();
const jobKey = { threadId: id, jobId: id };
const job = {
  ...jobKey,
  argv: z.array(z.string()),
  startedAt: milliseconds,
  elapsedMs: milliseconds,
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

const running = z.strictObject({ ...job, state: z.literal("running") });
const ended = z.strictObject({
  ...job,
  state: z.literal("ended"),
  endedAt: milliseconds,
  outcome: z.enum(["succeeded", "failed", "cancelled"]),
  exitCode: z.number().int().nullable(),
  reason: z.string().optional(),
});

export const JobSummarySchema = z.discriminatedUnion("state", [running, ended]);
export const JobEndedSchema = ended.extend({ result: JobResultSchema.nullable() });
export const JobStatusSchema = z.discriminatedUnion("state", [running, JobEndedSchema]);

export type JobSummary = z.infer<typeof JobSummarySchema>;
export type JobEnded = z.infer<typeof JobEndedSchema>;
export type JobStatus = z.infer<typeof JobStatusSchema>;
export type JobResult = z.infer<typeof JobResultSchema>;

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
    }),
  ),
]);
