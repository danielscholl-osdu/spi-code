// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { isUnreported, type JobSummary, type JobView, jobView } from "@spi-code/contracts";
import type { MouseEvent } from "react";
import { useNow } from "../components/evidence/useNow.js";
import { Icon, type IconName } from "../components/icons/Icon.js";
import { JobMarkIcon, JobParts } from "./JobParts.js";
import { jobClock } from "./JobRow.js";
import { jobsStore } from "./jobs-store.js";
import { useEndedLog, useStopping } from "./use-jobs.js";

const ICONS: Readonly<Record<JobView["icon"], IconName>> = {
  command: "term",
  wait: "clock",
  stopped: "stop",
  unknown: "help",
};
const TILES: Readonly<Partial<Record<JobView["tone"], string>>> = {
  work: "work",
  ok: "ok",
  error: "error",
  warning: "warn",
};

export interface NowBlockProps {
  jobs: readonly JobSummary[];
  /** The host that listed them is away. */
  lost: boolean;
  /** A turn runs in the thread. */
  working: boolean;
  own?: { repository: string; number: number } | undefined;
  onOpen(tab: `log:${string}` | `checks:${string}`): void;
}

function NowJob({
  job,
  lost,
  working,
  own,
  onOpen,
}: Omit<NowBlockProps, "jobs"> & { job: JobSummary }) {
  const now = useNow(1000);
  const { threadId, jobId } = job;
  const stopping = useStopping(threadId, jobId);
  const view = jobView(job, {
    now,
    clock: jobClock,
    stopping,
    lost,
    log: useEndedLog(threadId, jobId),
    own,
    unreported: isUnreported(job, working, now),
  });
  const { name, code, control, detail, gone, mark, note, opens, tone } = view;
  const stop = (event: MouseEvent<HTMLButtonElement>) => {
    // The control goes once pressed, so focus stays with the block.
    event.currentTarget.closest<HTMLElement>(".now-block")?.focus({ preventScroll: true });
    jobsStore.getState().stop(threadId, jobId);
  };
  const press = control && (
    <button
      type="button"
      className="thread-btn"
      aria-label={control === "Stop waiting" ? `Stop waiting on ${name}` : `${control} ${name}`}
      onClick={stop}
    >
      {control}
    </button>
  );
  const named = (
    <span className={code ? "now-name job-code" : "now-name"} title={name}>
      {name}
    </span>
  );
  if (job.state === "queued" && !lost)
    return (
      <li className="now-queued">
        <Icon name="clock" size={13} />
        <span className="now-queued-words">
          {named} · <JobParts parts={view.state} />
        </span>
        {press}
      </li>
    );
  return (
    <li className="now-job">
      <div className="now-head">
        <span className="rail-tile" data-tone={TILES[tone]}>
          <Icon name={ICONS[view.icon]} size={15} />
        </span>
        <span className="now-words">
          {named}
          <span className="now-state">
            {mark && <JobMarkIcon mark={mark} size={12} />}
            <span>
              <JobParts parts={view.state} />
            </span>
          </span>
        </span>
        {press}
      </div>
      {(detail || opens || gone) && (
        <div className="now-detail">
          {detail && !note && (
            <span className={detail.code && "job-code"} data-tone={detail.tone} title={detail.text}>
              {detail.text}
            </span>
          )}
          {detail && note && (
            <span>
              <JobParts parts={[detail, { text: note }]} />
            </span>
          )}
          {gone && <span className="job-gone">{gone}</span>}
          {opens && (
            <button
              type="button"
              className="thread-quiet now-open"
              aria-label={`${opens === "log" ? "Log" : "Checks"} of ${name}`}
              onClick={() => onOpen(`${opens}:${jobId}`)}
            >
              {opens === "log" ? "Log" : "Checks"}
              <Icon
                name={opens === "log" ? "panelRight" : "chevR"}
                size={opens === "log" ? 13 : 12}
              />
            </button>
          )}
        </div>
      )}
    </li>
  );
}

/** What runs now, pinned over the card so its control never scrolls away. */
export function NowBlock({ jobs, ...rest }: NowBlockProps) {
  if (!jobs.length) return null;
  return (
    <section className="now-block" aria-label="Running now" tabIndex={-1}>
      <ul>
        {jobs.map((job) => (
          <NowJob key={job.jobId} job={job} {...rest} />
        ))}
      </ul>
    </section>
  );
}
