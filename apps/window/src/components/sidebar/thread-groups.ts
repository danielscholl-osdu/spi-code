// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { filesWords, sidebarJobWords, threadRequestName } from "@spi-code/contracts";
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
  /** What the newest read says of its request; "not read" when the thread's record says nothing either. */
  request?: "draft" | "open" | "finished" | "not read" | undefined;
  /** How many of its request's checks failed, as last read. */
  failed?: number | undefined;
}

/** A row's second line, what is wrong apart from the rest, and the whole of it for a hover. */
export interface ThreadState {
  words: string;
  tone?: "work" | "error";
  /** Follows the words, in the error tone. */
  failed?: string;
  title?: string;
}

/** The row's second line: what state the thread is in, or nothing. */
export function threadState(
  thread: ThreadSummary,
  { files, request: swept, failed: count }: ThreadReads,
): ThreadState | undefined {
  if (thread.status === "Waiting on you") return { words: "Needs approval" };
  const { request, landsIn, pushedHead } = thread.thread;
  const failed = request && swept !== "finished" && count ? count : undefined;
  const checks = failed && `${failed} ${failed === 1 ? "check" : "checks"} failed`;
  if (thread.jobRunning || thread.status === "Waiting on a job") {
    const words = sidebarJobWords(thread.work);
    return {
      words,
      tone: "work",
      ...(failed && request
        ? {
            failed: `${failed} failed`,
            title: `${words} · ${threadRequestName(request)}: ${checks}`,
          }
        : {}),
    };
  }
  if (thread.agents)
    return { words: `${thread.agents} ${thread.agents === 1 ? "agent" : "agents"}` };
  if (thread.codeNotCopied) return { words: "Sweep only" };
  const changed = files ? { words: `${filesWords(files)} changed` } : undefined;
  const startedFrom = landsIn?.target === "request";
  if (request && checks)
    return { words: `${threadRequestName(request)} · ${checks}`, tone: "error" };
  if (changed && startedFrom && !pushedHead) return changed;
  if (request) {
    // A record with no draft field is a draft SPI Code opened, or an open request it started from.
    const state = swept ?? ((request.draft ?? !startedFrom) ? "draft" : "open");
    if (state === "not read") return { words: threadRequestName(request) };
    const word = { draft: "Draft", open: "Open", finished: "Finished" }[state];
    return { words: `${threadRequestName(request)} · ${word}` };
  }
  return changed;
}

/** The second line with the scope where the group doesn't already say it: last on a row that runs. */
export function threadSub(
  thread: ThreadSummary,
  group: ThreadGroup,
  reads: ThreadReads = {},
): ThreadState | undefined {
  const { scope } = thread.thread;
  const said =
    group.startsWith("service/") || (group === "today" && scope === PROGRAM)
      ? undefined
      : scopeLabel(scope);
  const state = threadState(thread, reads);
  if (!said) return state;
  if (!state) return { words: said };
  if (state.tone !== "work") return { ...state, words: `${said} · ${state.words}` };
  return { ...state, title: `${state.title ?? state.words} · ${said}` };
}
