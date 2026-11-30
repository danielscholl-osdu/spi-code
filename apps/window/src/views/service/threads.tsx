// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { activeThreadCount, ScopeThreads } from "../../threads/ScopeThreads.js";
import type { ServiceTab, TabProps } from "./tabs.js";

export const waitingThreads = (threads: TabProps["threads"], id: string): number =>
  (threads ?? []).filter(({ thread, status }) => thread.scope === id && status === "Waiting on you")
    .length;

function ThreadsPanel({ id }: TabProps) {
  return <ScopeThreads scope={id} />;
}

/** The service's threads; its count is those Waiting on you or Working, amber while one waits. */
export const THREADS_TAB: ServiceTab = {
  id: "threads",
  label: "Threads",
  count: ({ id, threads }) => activeThreadCount(threads, id),
  tone: ({ id, threads }) => (waitingThreads(threads, id) > 0 ? "warn" : undefined),
  Panel: ThreadsPanel,
};
