// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ThreadSummary } from "./store.js";

/** The word the operator reads for a thread's status; a settled thread reads Done. */
export const statusWord = (status: ThreadSummary["status"]): string =>
  status === "Settled" ? "Done" : status;
