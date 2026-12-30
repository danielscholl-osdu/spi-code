// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { JobSummary } from "@spi-code/contracts";
import { type ReactNode, useEffect } from "react";
import { useStore } from "zustand";
import { Icon, type IconName } from "../../components/icons/Icon.js";
import { jobsStore } from "../../threads/jobs-store.js";
import { Spinner } from "../../threads/parts.js";
import { jobTab, type SideTab } from "../../threads/surface-store.js";
import { clockTime } from "../../time.js";
import "./job-tab.css";

export const commandOf = (job: JobSummary) => job.label ?? ["spi", ...job.argv].join(" ");
export const clockOf = (at: number) => clockTime(at, { hint: false });

/** The commit a wait's checks are for: the one it read, else the one it waited on. */
export const headOf = (job: JobSummary | undefined) =>
  ((job?.state === "ended" ? job.checks?.head : undefined) ?? job?.wait?.head)?.slice(0, 7);

export interface JobTabName {
  name: string;
  /** The start time of a log or the commit of a check read, never shortened. */
  detail?: string | undefined;
  running: boolean;
  icon: IconName;
}

export function jobTabName(
  tab: SideTab,
  jobs: readonly JobSummary[] | undefined,
): JobTabName | undefined {
  const shown = jobTab(tab);
  if (!shown) return undefined;
  const job = jobs?.find(({ jobId }) => jobId === shown.jobId);
  if (shown.kind === "checks")
    return { name: "Checks", detail: headOf(job), running: false, icon: "pr" };
  if (!job) return { name: "Log", running: false, icon: "term" };
  return {
    name: commandOf(job),
    detail: clockOf(job.startedAt),
    running: job.state === "running",
    icon: "term",
  };
}

export function JobTabLabel({ name, detail, running, icon }: JobTabName) {
  return (
    <>
      <Icon name={icon} size={13} />
      <span className={icon === "term" ? "job-tab-command" : undefined}>{name}</span>
      {detail && <span className="job-tab-detail">· {detail}</span>}
      {running && <Spinner size={11} />}
    </>
  );
}

/** One of the thread's jobs, read again when the host's list is gone or does not hold it. */
export function useTabJob(threadId: string, jobId: string) {
  const jobs = useStore(jobsStore, (state) => state.lists[threadId]);
  const job = jobs?.find((entry) => entry.jobId === jobId);
  const missing = job === undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a list that went away is read again too.
  useEffect(() => {
    if (missing) jobsStore.getState().read(threadId);
  }, [threadId, missing, jobs === undefined]);
  return { job, listed: jobs !== undefined };
}

/** What a tab says in place of a job it cannot show. */
export function MissingJob({ threadId, children }: { threadId: string; children: ReactNode }) {
  return (
    <div className="job-tab-note" data-quiet="not-known">
      <p>{children}</p>
      <button
        type="button"
        className="thread-btn"
        onClick={() => jobsStore.getState().read(threadId)}
      >
        Read again
      </button>
    </div>
  );
}
