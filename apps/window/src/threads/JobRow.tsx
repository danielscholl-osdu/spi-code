// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { JobStream, JobSummary } from "@spi-code/contracts";
import { useEffect } from "react";
import { useStore } from "zustand";
import { useNow } from "../components/evidence/useNow.js";
import { Icon } from "../components/icons/Icon.js";
import { elapsed } from "./entries.js";
import { jobWords } from "./jobs.js";
import { type JobLog, jobKey, jobsStore, logKey } from "./jobs-store.js";
import { Spinner } from "./parts.js";
import type { JobEntry } from "./types.js";
import "./jobs.css";

const STREAMS: readonly [JobStream, string][] = [
  ["stdout", "Output"],
  ["stderr", "Errors"],
];

function JobMark({ job, stopping }: { job: JobSummary | undefined; stopping: boolean }) {
  const words = jobWords(job, stopping);
  if (!job || !words) return <span className="thread-slot" aria-hidden="true" />;
  const state = job.state === "ended" ? job.outcome : job.state;
  return (
    <span className="job-mark" data-state={state} role="img" aria-label={words}>
      {job.state !== "ended" ? (
        <Spinner />
      ) : (
        <Icon name={state === "succeeded" ? "tick" : "circleX"} size={14} />
      )}
    </span>
  );
}

function JobLogs({ row, job }: { row: JobEntry; job: JobSummary | undefined }) {
  const { threadId, jobId } = row;
  const logs = useStore(jobsStore, (state) => state.logs);
  const running = job !== undefined && job.state !== "ended";
  const ended = job?.state === "ended";
  const provisional = (log: JobLog | undefined) => !!log && log.eof && !log.final && !log.reason;
  /** An end read while the job ran is read again once it ended, even when a read was then in flight. */
  const unsettled =
    ended &&
    STREAMS.some(([stream]) => {
      const log = logs[logKey(threadId, jobId, stream)];
      return provisional(log) && !log?.reading;
    });
  // biome-ignore lint/correctness/useExhaustiveDependencies: opening, the job ending and a stale end each read again.
  useEffect(() => {
    for (const [stream] of STREAMS) {
      const log = jobsStore.getState().logs[logKey(threadId, jobId, stream)];
      if (!log || provisional(log)) jobsStore.getState().readLog(threadId, jobId, stream, ended);
    }
  }, [threadId, jobId, ended, unsettled]);
  return (
    <div className="thread-step-box job-log">
      {job?.state === "ended" && job.reason && <p>{job.reason}</p>}
      {STREAMS.map(([stream, label]) => {
        const log = logs[logKey(threadId, jobId, stream)];
        if (!log || (log.eof && !log.text && !log.reason && stream === "stderr")) return null;
        return (
          <section key={stream} aria-label={label}>
            <p className="job-log-label">{label}</p>
            {log.text ? (
              <pre>{log.text}</pre>
            ) : (
              <p className="job-log-quiet">{log.reading ? "Reading…" : "Nothing yet."}</p>
            )}
            {log.reason && <p className="job-log-quiet">{log.reason}</p>}
            {(!log.eof || running || log.reason) && !log.reading && (
              <button
                type="button"
                className="thread-quiet"
                onClick={() => jobsStore.getState().readLog(threadId, jobId, stream, ended)}
              >
                {log.reason ? "Read again" : "More"}
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}

/** An spi job: its command, state and time, with Stop while it runs and its full log in place. */
export function JobRow({
  row,
  open,
  toggle,
}: {
  row: JobEntry;
  open: boolean;
  toggle(id: string): void;
}) {
  const { threadId, jobId } = row;
  const listed = useStore(jobsStore, (state) =>
    state.lists[threadId]?.find((job) => job.jobId === jobId),
  );
  const stopping = useStore(jobsStore, (state) => !!state.stopping[jobKey(threadId, jobId)]);
  useEffect(() => {
    if (!listed) jobsStore.getState().read(threadId);
  }, [threadId, listed]);
  const job = listed ?? row.ended;
  const now = useNow(1000);
  const words = jobWords(job, stopping);
  const command = ["spi", ...row.argv].join(" ");
  return (
    <div className="job-row" data-state={job?.state === "ended" ? job.outcome : job?.state}>
      <div className="job-line">
        <JobMark job={job} stopping={stopping} />
        <span className="job-command" title={command}>
          {command}
        </span>
        {words && <span className="job-state">{words}</span>}
        {job && (
          <span className="job-time">
            {elapsed(Math.max(0, (job.state === "ended" ? job.endedAt : now) - job.startedAt))}
          </span>
        )}
        {job && job.state !== "ended" && !stopping && (
          <button
            type="button"
            className="thread-btn"
            onClick={() => jobsStore.getState().stop(threadId, jobId)}
          >
            Stop
          </button>
        )}
        <button
          type="button"
          className="thread-quiet job-open"
          aria-expanded={open}
          onClick={() => toggle(row.id)}
        >
          Log
          <Icon name="chevR" size={12} className="thread-turns" />
        </button>
      </div>
      {open && <JobLogs row={row} job={job} />}
    </div>
  );
}
