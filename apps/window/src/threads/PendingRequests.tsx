// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { useStore } from "zustand";
import { onFork, type PendingRequest, pendingRequests } from "./request-ownership.js";
import { threadStore } from "./store.js";

export function usePendingRequests(
  sweep: ViewSnapshot | null | undefined,
  scope?: string,
): PendingRequest[] {
  const threads = useStore(threadStore, (state) => state.threads);
  return pendingRequests(threads, sweep).filter(
    ({ thread }) => scope === undefined || thread.thread.scope === scope,
  );
}

/** A fork's pending requests on its own forge paths. */
export function useForkPending(
  sweep: ViewSnapshot,
  fork: string,
  forge?: "github" | "gitlab",
): PendingRequest[] {
  return usePendingRequests(sweep, fork).filter(
    ({ request }) =>
      (forge === undefined || request.forge === forge) && onFork(sweep, fork, request),
  );
}
