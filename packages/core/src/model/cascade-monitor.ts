// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ForkRuns } from "../facts.js";
import type { UpFork } from "./upstream.js";

/** The workflow's schedule, and the word for it in every text about the monitor. */
export const CASCADE_MONITOR = Object.freeze({ everyMs: 3_600_000, every: "hourly" });
const GRACE = 15 * 60_000;

export function cascadeMonitor(fork: UpFork, runs: ForkRuns | undefined, now: Date) {
  if (fork.phase !== "merged" || !fork.syncMerged || !runs) return undefined;
  const merge = Date.parse(fork.syncMerged.at);
  if (!Number.isFinite(merge) || merge > now.getTime()) return undefined;
  if (runs.cascade.some((run) => Date.parse(run.createdAt) >= merge)) return undefined;
  const { everyMs } = CASCADE_MONITOR;
  const monitor = (Math.floor(merge / everyMs) + 1) * everyMs;
  const deadline = monitor + GRACE;
  const overdue = now.getTime() >= deadline;
  if (runs.cascadeReadAt === null ||
      (runs.cascadeReadAt !== undefined && !(Date.parse(runs.cascadeReadAt) >= (overdue ? deadline : merge))))
    return undefined;
  return {
    merge: fork.syncMerged,
    at: new Date(monitor).toISOString(),
    deadline: new Date(deadline).toISOString(),
    overdue,
  };
}
