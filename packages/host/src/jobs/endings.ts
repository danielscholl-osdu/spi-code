// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CheckRead, JobEnded, JobEnding, JobStatus } from "@spi-code/contracts";
import { z } from "zod";
import { groupOf, verdictOf } from "../tools/gh-checks.js";

const OUTCOMES: Record<Exclude<JobEnding, "exited">, JobEnded["outcome"]> = {
  could_not_start: "failed",
  interrupted: "failed",
  stopped: "cancelled",
  cancelled: "cancelled",
  quit: "cancelled",
  passed: "succeeded",
  failed: "failed",
  no_checks: "succeeded",
  not_read: "failed",
  timed_out: "cancelled",
  head_moved: "cancelled",
};

export const outcomeOf = (ending: JobEnding, exitCode: number | null): JobEnded["outcome"] =>
  ending === "exited" ? (exitCode === 0 ? "succeeded" : "failed") : OUTCOMES[ending];

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const legacyResult = z.object({
  repo: z.string().min(1),
  number: z.int().positive(),
  head: sha,
  state: z.enum(["completed", "pending", "none", "unknown"]),
  wait: z.enum(["completed", "head_moved", "timed_out"]),
  currentHead: sha.optional(),
  checks: z.array(
    z.object({
      name: z.string().min(1),
      state: z.string(),
      conclusion: z.string().nullable(),
      link: z.string().nullable(),
    }),
  ),
});

const unproven = (wait: JobEnded): JobEnded =>
  wait.outcome === "succeeded"
    ? {
        ...wait,
        outcome: "cancelled",
        exitCode: null,
        reason: "This older record does not prove how the checks ended.",
      }
    : wait;

/**
 * A check wait recorded before waits were their own kind, whose stored outcome says succeeded even
 * when a check failed. What its result proves gives the ending; otherwise it has none, and it does
 * not say succeeded.
 */
export function legacyWait(job: JobStatus): JobStatus {
  if (job.kind || job.state !== "ended" || job.argv[0] !== "wait_checks") return job;
  const wait = { ...job, kind: "wait" as const };
  const parsed = legacyResult.safeParse(job.result?.kind === "json" ? job.result.value : undefined);
  if (!parsed.success) return unproven(wait);
  const { repo, number, head, state, checks, currentHead, wait: ended } = parsed.data;
  const target = { ...wait, wait: { forge: "github" as const, repository: repo, number, head } };
  const complete =
    state !== "unknown" &&
    !checks.some((check) => check.state === "completed" && !check.conclusion);
  const read: CheckRead = {
    state: "read",
    at: job.endedAt,
    head,
    settled: state !== "pending",
    rows: checks.map(({ name, conclusion, link }) => ({
      name,
      group: groupOf(!!conclusion, conclusion),
      link,
    })),
  };
  let ending: JobEnding | undefined;
  if (complete) ending = ended === "completed" ? verdictOf(read, head) : ended;
  else if (read.rows.some(({ group }) => group === "failed")) ending = "failed";
  if (!ending) return unproven(target);
  return {
    ...target,
    ending,
    outcome: outcomeOf(ending, null),
    exitCode: null,
    ...(complete ? { checks: read } : {}),
    ...(ending === "head_moved" && currentHead ? { movedTo: currentHead } : {}),
  };
}
