// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { landsInLabel } from "../../threads/LandsInChip.js";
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

/** Whether a thread still shows in a folded group. */
export function showsFolded(
  { id, status, lastOutcome, unread }: ThreadSummary,
  kept: ReadonlySet<string>,
): boolean {
  if (kept.has(id)) return true;
  if (status === "Waiting on you" || status === "Working" || status === "Can't be read")
    return true;
  if (status !== "Open" || lastOutcome === undefined) return false;
  return lastOutcome === "failed" || unread;
}

/** The row's sub-line: where it lands, after its scope where the group doesn't already say it. */
export function threadSub(thread: ThreadSummary, group: ThreadGroup): string {
  const lands = landsInLabel(thread);
  const { scope } = thread.thread;
  if (group === "upstream") return lands === "Upstream" ? "" : lands;
  if (group.startsWith("service/")) return lands;
  if (group === "today" && scope === PROGRAM) return lands;
  return `${scopeLabel(scope)} · ${lands}`;
}
