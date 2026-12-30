// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type CheckGroup, type CheckRead, checkCounts, type JobSummary } from "@spi-code/contracts";
import { Icon, type IconName } from "../../components/icons/Icon.js";
import { CopyButton } from "../../threads/parts.js";
import { clockOf, headOf, MissingJob, useTabJob } from "./JobTab.js";
import { checkGroups, nameList, readWords } from "./job-tab.js";

const MARKS: Readonly<Record<CheckGroup, IconName>> = {
  failed: "circleX",
  running: "clock",
  passed: "tick",
  skipped: "skip",
};

/** Whether the wait could not read the checks, with or without a read it kept. */
const isUnread = (job: JobSummary) =>
  job.state === "ended" && (job.ending === "not_read" || job.checks?.state === "not_read");

function markOf(read: CheckRead | undefined, unread: boolean): { tone?: string; icon: IconName } {
  if (unread) return { tone: "warning", icon: "alert" };
  if (read?.state !== "read" || !read.rows.length) return { icon: "pr" };
  const { failed, running } = checkCounts(read.rows);
  if (failed) return { tone: "error", icon: "circleX" };
  return running || !read.settled ? { icon: "clock" } : { tone: "success", icon: "tick" };
}

function stateOf(job: JobSummary, read: CheckRead | undefined): string {
  if (job.state !== "ended") return "Waiting";
  if (isUnread(job) || read?.state === "not_read") return "Checks not read";
  if (!read) return `Ended ${clockOf(job.endedAt)}`;
  return `${readWords(read)} · read ${clockOf(read.at)}`;
}

function unreadWords(job: JobSummary, read: CheckRead | undefined): string {
  if (read?.state === "not_read")
    return `The checks were not read at ${clockOf(read.at)}: ${read.reason}`;
  const reason = (job.state === "ended" && job.reason) || "The checks were not read.";
  return read ? `${reason} The last read was at ${clockOf(read.at)}.` : reason;
}

/** The request's checks page at the commit the wait read, for a check GitHub gave no link. */
function checksPage(job: JobSummary, read: CheckRead | undefined): string | undefined {
  if (!job.wait) return undefined;
  const { repository, number, head } = job.wait;
  return `https://github.com/${repository}/pull/${number}/checks?sha=${read?.head ?? head}`;
}

function Checks({ job, onOpenLink }: { job: JobSummary; onOpenLink(url: string): void }) {
  const read = job.state === "ended" ? job.checks : undefined;
  const unread = isUnread(job);
  const { tone, icon } = markOf(read, unread);
  const title = [job.wait && `PR #${job.wait.number}`, headOf(job)].filter(Boolean).join(" · ");
  const state = stateOf(job, read);
  const page = checksPage(job, read);
  const groups = read?.state === "read" ? checkGroups(read.rows) : [];
  return (
    <div className="job-tab">
      <header>
        <span className="job-tab-tile" data-tone={tone}>
          <Icon name={icon} size={13} />
        </span>
        <b title={job.wait && `${job.wait.repository}#${job.wait.number}`}>{title || "Checks"}</b>
        <span className="job-tab-state" data-tone={tone === "warning" ? tone : undefined}>
          {state}
        </span>
      </header>
      <div className="job-tab-checks">
        {unread && <p data-tone="warning">{unreadWords(job, read)}</p>}
        {groups.map(({ group, label, rows }) => (
          <section key={group} data-group={group}>
            <h3>{`${label} · ${rows.length}`}</h3>
            {group === "failed" ? (
              <ul>
                {rows.map(({ name, link, workflow }, at) => {
                  const url = link ?? page;
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a kept read never changes, and names repeat.
                    <li key={at}>
                      <Icon name={MARKS.failed} size={12} stroke={2} />
                      {url ? (
                        <a
                          href={url}
                          title={url}
                          onClick={(event) => {
                            event.preventDefault();
                            onOpenLink(url);
                          }}
                        >
                          {name} <span aria-hidden="true">↗</span>
                        </a>
                      ) : (
                        <span>{name}</span>
                      )}
                      {workflow && <small>{workflow}</small>}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p title={rows.map(({ name }) => name).join("\n")}>
                <Icon name={MARKS[group]} size={12} stroke={2} />
                <span>{nameList(rows.map(({ name }) => name))}</span>
              </p>
            )}
          </section>
        ))}
        {read?.state === "read" && !groups.length && (
          <p>
            {read.settled
              ? "This commit had no checks."
              : "No check was listed yet when this commit was read."}
          </p>
        )}
        {!read && !unread && (
          <p>
            {job.state === "ended"
              ? "This wait kept no read of its checks."
              : "This wait has not ended. The checks it read show here when it does."}
          </p>
        )}
      </div>
      {job.state === "ended" && (
        <footer>
          <span>{`Read only · the wait ended at ${clockOf(job.endedAt)}`}</span>
          {groups.length > 0 && (
            <CopyButton
              text={[
                [title, state].filter(Boolean).join(" · "),
                ...groups.map(({ label, rows }) =>
                  [
                    `${label} · ${rows.length}`,
                    ...rows.map(({ name, link }) => (link ? `${name} ${link}` : name)),
                  ].join("\n"),
                ),
              ].join("\n\n")}
            />
          )}
        </footer>
      )}
    </div>
  );
}

/** The checks an ended wait last read, read only. */
export function ChecksTab({
  threadId,
  jobId,
  onOpenLink,
}: {
  threadId: string;
  jobId: string;
  onOpenLink(url: string): void;
}) {
  const { job, listed } = useTabJob(threadId, jobId);
  if (job) return <Checks job={job} onOpenLink={onOpenLink} />;
  return (
    <MissingJob threadId={threadId}>
      {listed
        ? "This wait is not in the thread's list, so its checks are not known."
        : "The thread's jobs have not been read, so these checks are not known."}
    </MissingJob>
  );
}
