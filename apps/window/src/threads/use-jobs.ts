// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { JobSummary } from "@spi-code/contracts";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { jobKey, jobsStore } from "./jobs-store.js";

/** A thread's jobs as last listed, and whether the host that listed them is away. */
export function useJobs(threadId: string): {
  jobs: readonly JobSummary[] | undefined;
  lost: boolean;
} {
  const listed = useStore(jobsStore, (state) => state.lists[threadId]);
  const known = useStore(jobsStore, (state) => state.known[threadId]);
  return { jobs: listed ?? known, lost: !listed && known !== undefined };
}

export const useStopping = (threadId: string, jobId: string) =>
  useStore(jobsStore, (state) => !!state.stopping[jobKey(threadId, jobId)]);

/** The running jobs whose line in a conversation is on screen, by `jobKey`. */
export const jobLines = createStore<{ shown: ReadonlySet<string> }>()(() => ({
  shown: new Set<string>(),
}));

/** Keeps `jobLines` true to one line until the returned function ends it. */
export function watchLine(element: HTMLElement, key: string): () => void {
  const say = (on: boolean) =>
    jobLines.setState(({ shown }) => {
      if (shown.has(key) === on) return { shown };
      const next = new Set(shown);
      if (on) next.add(key);
      else next.delete(key);
      return { shown: next };
    });
  if (typeof IntersectionObserver === "undefined") say(true);
  const observer =
    typeof IntersectionObserver === "undefined"
      ? undefined
      : new IntersectionObserver((seen) => say(seen.at(-1)?.isIntersecting ?? false), {
          threshold: 0.6,
        });
  observer?.observe(element);
  return () => {
    observer?.disconnect();
    say(false);
  };
}
