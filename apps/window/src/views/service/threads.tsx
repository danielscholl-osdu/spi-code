// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { ScopeThreads } from "../../threads/ScopeThreads.js";
import type { ServiceTab, TabProps } from "./tabs.js";

const threadsIn = (threads: TabProps["threads"], id: string, word: string): number =>
  (threads ?? []).filter(({ thread, status }) => thread.scope === id && status === word).length;

export const waitingThreads = (threads: TabProps["threads"], id: string): number =>
  threadsIn(threads, id, "Waiting on you");

function ThreadsPanel({ id }: TabProps) {
  return <ScopeThreads scope={id} />;
}

/** The service's threads; its count is those Waiting on you in amber, else those Working in grey. */
export const THREADS_TAB: ServiceTab = {
  id: "threads",
  label: "Threads",
  count: ({ id, threads }) =>
    threads ? waitingThreads(threads, id) || threadsIn(threads, id, "Working") : null,
  tone: ({ id, threads }) => (waitingThreads(threads, id) > 0 ? "warn" : undefined),
  Panel: ThreadsPanel,
};
