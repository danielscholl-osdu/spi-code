// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { elapsed, isUnreported, jobView } from "@spi-code/contracts";
import { useEffect, useRef } from "react";
import { useNow } from "../components/evidence/useNow.js";
import { Icon } from "../components/icons/Icon.js";
import { clockTime } from "../time.js";
import { JobMarkIcon, JobParts } from "./JobParts.js";
import { jobKey, jobsStore } from "./jobs-store.js";
import type { JobEntry, RowActions } from "./types.js";
import { useEndedLog, useJobs, useStopping, watchLine } from "./use-jobs.js";

export const jobClock = (at: number) => clockTime(at, { hint: false });

/**
 * A job in the turn that started it, on one line: while it runs the line opens the card, which holds
 * its control; once it ended it says how, and opens its log or its checks.
 */
export function JobRow({
  row,
  working,
  actions,
}: {
  row: JobEntry;
  /** A turn runs in the thread. */
  working: boolean;
  actions: RowActions;
}) {
  const { threadId, jobId } = row;
  const { jobs, lost } = useJobs(threadId);
  const listed = jobs?.find((job) => job.jobId === jobId);
  const stopping = useStopping(threadId, jobId);
  const log = useEndedLog(threadId, jobId);
  useEffect(() => {
    if (!listed) jobsStore.getState().read(threadId);
  }, [threadId, listed]);
  const now = useNow(1000);
  const job = listed ?? row.ended;
  const view =
    job &&
    jobView(job, {
      now,
      clock: jobClock,
      stopping,
      lost,
      log,
      unreported: isUnreported(job, working, now),
    });
  const live = view?.live ?? false;
  const line = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (live && line.current) return watchLine(line.current, jobKey(threadId, jobId));
  }, [live, threadId, jobId]);
  if (!job || !view)
    return (
      <div className="job-row">
        <span className="job-line">
          <span className="job-mark" />
          <span className="job-words job-code">{row.label ?? ["spi", ...row.argv].join(" ")}</span>
        </span>
      </div>
    );
  const { mark, parts, note } = view.line;
  const words = (
    <>
      <JobMarkIcon mark={mark} />
      <span className="job-words">
        <JobParts parts={parts} />
      </span>
    </>
  );
  const { opens, gone } = view;
  return (
    // The timer inside a role=log list must not be read out.
    <div className="job-row" aria-live="off">
      {live ? (
        <button
          ref={line}
          type="button"
          className="thread-quiet job-line"
          aria-label={`${view.name} ${stopping ? "stopping" : "running"} · ${elapsed(now - job.startedAt)} · show card`}
          onClick={() => actions.onJobCard?.()}
        >
          {words}
          <Icon name="chevR" size={13} />
        </button>
      ) : (
        <span className="job-line">
          {words}
          {gone && <span className="job-gone">{gone}</span>}
          {opens && (
            <button
              type="button"
              className="thread-quiet job-open"
              aria-label={`${opens === "log" ? "Log" : "Checks"} of ${view.name}`}
              onClick={() => actions.onJobTab?.(`${opens}:${jobId}`)}
            >
              {opens === "log" ? "Log" : "Checks"}
              <Icon name="chevR" size={12} />
            </button>
          )}
        </span>
      )}
      {note && <p className="job-note">{note}</p>}
    </div>
  );
}
