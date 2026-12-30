// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type CheckGroup,
  type CheckRead,
  type CheckRow,
  checkCounts,
  checkCountWords,
  type JobSummary,
} from "@spi-code/contracts";
import type { JobLog } from "../../threads/jobs-store.js";

const GROUPS: readonly [CheckGroup, string][] = [
  ["failed", "Failed"],
  ["running", "Running"],
  ["passed", "Passed"],
  ["skipped", "Skipped"],
];

/** The kept rows by group, failed first; a group with no rows is left out. */
export const checkGroups = (rows: readonly CheckRow[]) =>
  GROUPS.map(([group, label]) => ({
    group,
    label,
    rows: rows.filter((row) => row.group === group),
  })).filter((group) => group.rows.length > 0);

/** The read's counts. While a source was unfinished they say running, never "No checks" or done alone. */
export function readWords({ rows, settled }: Extract<CheckRead, { state: "read" }>): string {
  const counts = checkCounts(rows);
  if (settled || counts.running) return checkCountWords(counts);
  return rows.length ? `${checkCountWords(counts)} · running` : "Running";
}

const NAMED = 3;

/** "CodeQL, Deploy Gate, Docker Push and 5 more". */
export function nameList(names: readonly string[]): string {
  const more = names.length - NAMED;
  const shown = more > 0 ? [...names.slice(0, NAMED), `${more}\u00a0more`] : names;
  const last = shown.at(-1) ?? "";
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${last}` : last;
}

export type LogStanding =
  | "queued"
  | "never_ran"
  | "reading"
  | "not_read"
  | "not_available"
  | "following"
  | "nothing_kept"
  | "complete";

/** Whether the job's process started, so there is a log to read. */
export const hasLog = (job: JobSummary) =>
  job.state === "running" ||
  (job.state === "ended" && job.ending !== "could_not_start" && job.ending !== "cancelled");

/**
 * How much of a job's log is held. Only an ended job whose every stream was read to its end after
 * it ended is complete. A log with a stream the host does not have is not available, and one with
 * no text only kept nothing.
 */
export function logStanding(
  job: JobSummary,
  streams: readonly (JobLog | undefined)[],
): LogStanding {
  if (!hasLog(job)) return job.state === "queued" ? "queued" : "never_ran";
  if (streams.some((log) => log?.reason)) return "not_read";
  if (job.state === "running") {
    if (streams.some((log) => log?.gone)) return "not_available";
    return streams.every((log) => log?.eof) ? "following" : "reading";
  }
  if (!streams.every((log) => log?.final)) return "reading";
  if (streams.some((log) => log?.gone)) return "not_available";
  return streams.some((log) => log?.text) ? "complete" : "nothing_kept";
}

export interface LogBlock {
  /** Lines before this block. */
  from: number;
  parts: readonly { warning: boolean; text: string }[];
}

const BLOCK_LINES = 200;
const WARNING = /^\[WARN(?:ING)?\]/u;

/** A log in blocks of lines, so a page that arrives lays out only the last block again. */
export function logBlocks(text: string): readonly LogBlock[] {
  if (!text) return [];
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  const blocks: LogBlock[] = [];
  for (let from = 0; from < lines.length; from += BLOCK_LINES) {
    const parts: { warning: boolean; text: string }[] = [];
    for (const line of lines.slice(from, from + BLOCK_LINES)) {
      const warning = WARNING.test(line);
      const last = parts.at(-1);
      if (last?.warning === warning) last.text += `${line}\n`;
      else parts.push({ warning, text: `${line}\n` });
    }
    blocks.push({ from, parts });
  }
  return blocks;
}
