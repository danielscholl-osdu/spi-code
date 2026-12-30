// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ThreadSummary } from "./store.js";

/** The one word the operator reads; unknown outcomes stay wordless. */
export function statusWord(thread: ThreadSummary): string | undefined {
  if (thread.status === "Waiting on you") return "Waiting";
  if (thread.status === "Working" || thread.status === "Waiting on a job") return thread.status;
  if (thread.status === "Settled") return undefined;
  if (thread.status === "Can't be read") return "Can't be read";
  if (thread.lastOutcome === "completed") return "Done";
  if (thread.lastOutcome === "stopped" || thread.lastOutcome === "cancelled") return "Stopped";
  if (thread.lastOutcome === "failed") return "Failed";
  return undefined;
}
