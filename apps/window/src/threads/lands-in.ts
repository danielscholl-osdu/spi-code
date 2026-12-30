// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { branchOf, threadRequestName } from "@spi-code/contracts";
import { PROGRAM } from "./scopes.js";
import type { ThreadSummary } from "./store.js";

const LABELS = {
  "fork-main": "Fork · main",
  "fork-integration": "Fork · fork_integration",
  upstream: "Upstream",
} as const;

/** Where the thread lands; one from before that was recorded changes nothing. */
export function landsInLabel({ thread: { landsIn } }: ThreadSummary): string {
  const landing = branchOf(landsIn);
  if (!landing) return "Asking";
  return landing.target === "request" ? threadRequestName(landing) : LABELS[landing.target];
}

/** Whether a thread in this scope can have a branch for Copilot to edit. */
export const canBranch = (scope: string) => scope !== PROGRAM;
