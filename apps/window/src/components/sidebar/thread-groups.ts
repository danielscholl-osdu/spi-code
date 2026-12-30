// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { filesWords, threadRequestName } from "@spi-code/contracts";
import { PROGRAM, scopeLabel } from "../../threads/scopes.js";
import type { ThreadSummary } from "../../threads/store.js";
import { isServiceScope } from "./service-rows.js";

/** `today`, `upstream`, `service/<id>` or `other`: the sidebar group a thread nests under. */
export type ThreadGroup = string;

export const OTHER_THREADS = "other";

/** Where a thread nests; a settled thread nests nowhere, it is in the Settled list. */
export function threadGroup({ status, thread }: ThreadSummary): ThreadGroup | null {
  if (status === "Settled") return null;
  if (status === "Can't be read") return OTHER_THREADS;
  if (isServiceScope(thread.scope)) return `service/${thread.scope}`;
  return thread.startedOn === "upstream" ? "upstream" : "today";
}

export type ThreadEnd = "waiting" | "failed" | "working" | "unread" | "age";

/** What a row's end says: it asks, failed, works, holds an unread answer, else its age. */
export function threadEnd({ status, lastOutcome, unread }: ThreadSummary): ThreadEnd | undefined {
  if (status === "Can't be read") return undefined;
  if (status === "Waiting on you") return "waiting";
  if (status === "Open" && lastOutcome === "failed") return "failed";
  if (status === "Working") return "working";
  return status === "Open" && unread ? "unread" : "age";
}

/** Whether a thread still shows in a folded group. */
export function showsFolded(
  { id, status, lastOutcome, unread }: ThreadSummary,
  kept: ReadonlySet<string>,
): boolean {
  if (kept.has(id)) return true;
  if (
    status === "Waiting on you" ||
    status === "Working" ||
    status === "Waiting on a job" ||
    status === "Can't be read"
  )
    return true;
  if (status !== "Open" || lastOutcome === undefined) return false;
  return lastOutcome === "failed" || unread;
}

/** What the window has read of a thread beside the host's list. */
export interface ThreadReads {
  /** Its changed files, once its worktree was read. */
  files?: number | undefined;
  /** What the newest sweep says of its request. */
  request?: "draft" | "open" | "finished" | undefined;
}

/** The row's second line: what state the thread is in, or nothing. */
export function threadState(
  thread: ThreadSummary,
  { files, request: swept }: ThreadReads,
): string | undefined {
  if (thread.status === "Waiting on you") return "Needs approval";
  if (thread.status === "Waiting on a job") return thread.status;
  if (thread.agents) return `${thread.agents} ${thread.agents === 1 ? "agent" : "agents"}`;
  if (thread.codeNotCopied) return "Sweep only";
  const { request, landsIn, pushedHead } = thread.thread;
  const changed = files ? `${filesWords(files)} changed` : undefined;
  const startedFrom = landsIn?.target === "request";
  if (changed && startedFrom && !pushedHead) return changed;
  if (request) {
    // SPI Code opens drafts only; a thread started from a request found it open.
    const state = swept ?? (startedFrom ? "open" : "draft");
    const word = { draft: "Draft", open: "Open", finished: "Finished" }[state];
    return `${threadRequestName(request)} · ${word}`;
  }
  return changed;
}

/** The second line with the scope ahead of it where the group doesn't already say it. */
export function threadSub(
  thread: ThreadSummary,
  group: ThreadGroup,
  reads: ThreadReads = {},
): string {
  const { scope } = thread.thread;
  const said =
    group.startsWith("service/") || (group === "today" && scope === PROGRAM)
      ? undefined
      : scopeLabel(scope);
  return [said, threadState(thread, reads)].filter((words) => words !== undefined).join(" · ");
}
