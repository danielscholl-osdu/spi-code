// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { JobStream, JobSummary } from "@spi-code/contracts";
import { useEffect } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { hasLog } from "../panels/thread/job-tab.js";
import { type JobLog, jobKey, jobsStore, logKey, POLL_MS } from "./jobs-store.js";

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

/** Asks the host once whether it still holds an ended command's log; undefined once it does. */
export function useEndedLog(threadId: string, jobId: string): "asked" | "gone" | undefined {
  const job = useStore(jobsStore, ({ lists }) =>
    lists[threadId]?.find((listed) => listed.jobId === jobId),
  );
  const log = useStore(jobsStore, ({ logs }) => logs[logKey(threadId, jobId, "stdout")]);
  const asks = job?.state === "ended" && job.kind !== "wait" && hasLog(job) && !log;
  useEffect(() => {
    if (asks) jobsStore.getState().readLog(threadId, jobId, "stdout", true);
  }, [threadId, jobId, asks]);
  if (log?.gone) return "gone";
  return !log || (log.reading && !log.nextOffset) ? "asked" : undefined;
}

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

/** Reads a stream to its end, then every two seconds while the job runs, and once more when it ended. */
export function useStream(job: JobSummary, stream: JobStream): JobLog | undefined {
  const { threadId, jobId, state } = job;
  const log = useStore(jobsStore, (jobs) => jobs.logs[logKey(threadId, jobId, stream)]);
  const reads = hasLog(job);
  useEffect(() => {
    if (!reads || log?.reading || log?.reason || log?.final) return;
    const read = () => jobsStore.getState().readLog(threadId, jobId, stream, state === "ended");
    if (!log || (!log.eof && !log.gone) || state === "ended") return read();
    const timer = setTimeout(read, POLL_MS);
    return () => clearTimeout(timer);
  }, [threadId, jobId, stream, state, reads, log]);
  return log;
}
