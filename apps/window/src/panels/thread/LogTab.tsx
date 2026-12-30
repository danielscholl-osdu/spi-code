// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type JobStream, type JobSummary, LOG_NOT_KEPT } from "@spi-code/contracts";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { useNow } from "../../components/evidence/useNow.js";
import { Icon } from "../../components/icons/Icon.js";
import { elapsed } from "../../threads/entries.js";
import { type JobLog, jobKey, jobsStore, logKey, POLL_MS } from "../../threads/jobs-store.js";
import { CopyButton, Spinner } from "../../threads/parts.js";
import { clockOf, commandOf, MissingJob, useTabJob } from "./JobTab.js";
import { hasLog, type LogBlock, type LogStanding, logBlocks, logStanding } from "./job-tab.js";

type Ended = Extract<JobSummary, { state: "ended" }>;

/** Reads a stream to its end, then every two seconds while the job runs, and once more when it ended. */
function useStream(job: JobSummary, stream: JobStream): JobLog | undefined {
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

function EndedWords({ job }: { job: Ended }) {
  const { ending, outcome, exitCode, endedAt } = job;
  if (ending === "could_not_start") return <span data-tone="error">Could not start</span>;
  if (ending === "quit") return <span>SPI Code quit · effects unknown</span>;
  if (ending === "interrupted")
    return <span data-tone="error">Interrupted {clockOf(endedAt)}</span>;
  if (ending === "cancelled") return <span>Cancelled {clockOf(endedAt)}</span>;
  if (outcome === "cancelled") return <span>Stopped {clockOf(endedAt)}</span>;
  return (
    <span>
      Ended {clockOf(endedAt)}
      {exitCode === null ? (
        outcome === "failed" && (
          <>
            {" · "}
            <span data-tone="error">failed</span>
          </>
        )
      ) : (
        <>
          {" · "}
          <span data-tone={outcome === "failed" ? "error" : undefined}>exit {exitCode}</span>
        </>
      )}
    </span>
  );
}

function LogHead({ job }: { job: JobSummary }) {
  const { threadId, jobId, state, startedAt } = job;
  const now = useNow(1000);
  const stopping = useStore(jobsStore, (jobs) => !!jobs.stopping[jobKey(threadId, jobId)]);
  const command = commandOf(job);
  return (
    <header>
      <span className="job-tab-tile" data-tone={state === "running" ? "work" : undefined}>
        <Icon name="term" size={13} />
      </span>
      <b className="job-tab-command" title={command}>
        {command}
      </b>
      <span className="job-tab-state">
        {job.state === "ended" ? (
          <EndedWords job={job} />
        ) : state === "queued" ? (
          stopping ? (
            "Cancelling"
          ) : (
            `Queued ${clockOf(startedAt)}`
          )
        ) : (
          <>
            <Spinner size={12} />
            {`${stopping ? "Stopping" : "Running"} · ${elapsed(now - startedAt)}`}
          </>
        )}
      </span>
      {state !== "ended" && !stopping && (
        <button
          type="button"
          className="thread-btn"
          onClick={(event) => {
            // The button goes as the job stops, and Escape needs the focus to stay in the panel.
            event.currentTarget
              .closest(".right-panel")
              ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
              ?.focus();
            jobsStore.getState().stop(threadId, jobId);
          }}
        >
          {state === "queued" ? "Cancel" : "Stop"}
        </button>
      )}
    </header>
  );
}

const Block = memo(
  function Block({ block }: { block: LogBlock }) {
    return (
      <span className="job-log-block" data-from={block.from}>
        {block.parts.map(({ warning, text }, at) =>
          // biome-ignore lint/suspicious/noArrayIndexKey: a log only grows at its end.
          warning ? <b key={at}>{text}</b> : <span key={at}>{text}</span>,
        )}
      </span>
    );
  },
  ({ block: a }, { block: b }) =>
    a.from === b.from &&
    a.parts.length === b.parts.length &&
    a.parts.every(({ text }, at) => text === b.parts[at]?.text),
);

function Stream({ text }: { text: string }) {
  const blocks = useMemo(() => logBlocks(text), [text]);
  return (
    <pre>
      {blocks.map((block) => (
        <Block key={block.from} block={block} />
      ))}
    </pre>
  );
}

/** The number of the last line in view, within its own stream. */
function lineInView(box: HTMLElement): number | undefined {
  const { left, bottom } = box.getBoundingClientRect();
  const caret = document.caretPositionFromPoint?.(left + 20, bottom - 16);
  const block = caret?.offsetNode.parentElement?.closest<HTMLElement>("[data-from]");
  if (!caret || !block || !box.contains(block)) return undefined;
  const before = document.createRange();
  before.setStart(block, 0);
  before.setEnd(caret.offsetNode, caret.offset);
  return Number(block.dataset.from) + before.toString().split("\n").length;
}

const QUIET: Readonly<Partial<Record<LogStanding, string>>> = {
  queued: "This command is queued. It has no log until it starts.",
  never_ran: "This command never ran, so it has no log.",
  reading: "Reading the log…",
  following: "No output yet.",
  nothing_kept: "No output was kept for this command.",
};
/** Within this of the newest line is at it. */
const NEAR_PX = 8;

function OpenLog({ job }: { job: JobSummary }) {
  const { threadId, jobId } = job;
  const running = job.state === "running";
  const out = useStream(job, "stdout");
  const err = useStream(job, "stderr");
  const standing = logStanding(job, [out, err]);
  const both = [
    { stream: "stdout" as const, label: "Output", log: out },
    { stream: "stderr" as const, label: "Errors", log: err },
  ];
  const streams = both.filter(({ log }) => log?.text);
  const gone = both.filter(({ log }) => log?.gone);
  const missing = running
    ? `Log not available${gone.length === 1 ? ` for ${gone[0]?.label}` : ""}`
    : LOG_NOT_KEPT;
  const quiet =
    standing === "not_available"
      ? `${missing}${running ? ". SPI Code keeps trying to read it." : ""}`
      : QUIET[standing];

  const box = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  /** The stream that grew last. What a first read holds has no known order, so Output stands for it. */
  const newest = useRef<JobStream>("stdout");
  const read = useRef<Partial<Record<JobStream, number>>>({});
  const [place, setPlace] = useState<{ newest: boolean; line?: number | undefined }>({
    newest: true,
  });
  const [scrolled, setScrolled] = useState(false);

  const target = useCallback(() => {
    const view = box.current;
    if (!view) return 0;
    const end = view.scrollHeight - view.clientHeight;
    const section = running
      ? view.querySelector<HTMLElement>(`[data-stream="${newest.current}"]`)
      : null;
    if (!section?.nextElementSibling) return Math.max(0, end);
    return Math.min(end, Math.max(0, section.offsetTop + section.offsetHeight - view.clientHeight));
  }, [running]);
  const look = useCallback(() => {
    const view = box.current;
    if (!view) return;
    const at = Math.abs(view.scrollTop - target()) <= NEAR_PX;
    following.current = at;
    const line = at ? undefined : lineInView(view);
    setPlace((last) => (last.newest === at && last.line === line ? last : { newest: at, line }));
    setScrolled(view.scrollTop > 0);
  }, [target]);
  const goTo = useCallback(
    (follow: boolean) => {
      following.current = follow;
      if (box.current) box.current.scrollTop = follow ? target() : 0;
      look();
    },
    [target, look],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: new text, an end or a changed note moves the newest line.
  useLayoutEffect(() => {
    for (const [stream, log] of [
      ["stdout", out],
      ["stderr", err],
    ] as const) {
      const length = log?.text.length ?? 0;
      const before = read.current[stream];
      if (before !== undefined && length > before) newest.current = stream;
      if (before !== undefined || log?.eof) read.current[stream] = length;
    }
    if (following.current) goTo(true);
    else look();
  }, [out?.text, err?.text, out?.eof, err?.eof, standing, goTo, look]);
  useEffect(() => {
    const view = box.current;
    if (!view) return;
    const resized = new ResizeObserver(() => (following.current ? goTo(true) : look()));
    resized.observe(view);
    return () => resized.disconnect();
  }, [goTo, look]);

  const reason = out?.reason ?? err?.reason;
  const readAgain = () => {
    for (const [stream, log] of [
      ["stdout", out],
      ["stderr", err],
    ] as const)
      if (log?.reason) jobsStore.getState().readLog(threadId, jobId, stream, job.state === "ended");
  };
  const settled = ["complete", "nothing_kept", "not_available"].includes(standing);
  const last =
    job.state !== "ended" || !(settled || standing === "never_ran")
      ? []
      : [job.reason, job.exitCode === null ? undefined : `exit ${job.exitCode}`].filter(Boolean);
  const words: Partial<Record<LogStanding, string>> = {
    reading: "Reading the log",
    not_read: "Not read to the end",
    not_available: missing,
    following: place.newest
      ? "Following the newest line"
      : place.line
        ? `Paused at line ${place.line}`
        : "Paused",
    complete: place.newest ? "End of log" : place.line ? `At line ${place.line}` : "",
  };
  return (
    <div className="job-tab">
      <LogHead job={job} />
      {/* biome-ignore lint/a11y/useSemanticElements: a scrolling region, not a section of the page. */}
      <div
        ref={box}
        role="region"
        aria-label="Log"
        className="job-tab-log"
        data-scrolled={scrolled || undefined}
        onScroll={look}
      >
        {streams.map(({ stream, label, log }) => (
          <section key={stream} data-stream={stream}>
            {err?.text && <h3>{label}</h3>}
            <Stream text={log?.text ?? ""} />
          </section>
        ))}
        {(reason || last.length > 0 || streams.length === 0) && (
          <div className="job-tab-end">
            {streams.length === 0 && quiet && <p>{quiet}</p>}
            {reason && (
              <>
                <p>
                  {streams.length ? "The rest of this log was not read" : "This log was not read"}:{" "}
                  {reason}
                </p>
                <button type="button" className="thread-btn" onClick={readAgain}>
                  Read again
                </button>
              </>
            )}
            {last.map((line) => (
              <p key={line} className="job-tab-last">
                {line}
              </p>
            ))}
          </div>
        )}
      </div>
      {streams.length > 0 && (
        <footer>
          <span>{words[standing]}</span>
          <button type="button" className="thread-btn" onClick={() => goTo(!place.newest)}>
            {place.newest ? "From the start" : running ? "Follow newest" : "To the end"}
          </button>
          <CopyButton
            text={
              streams.length === 1
                ? (streams[0]?.log?.text ?? "")
                : streams.map(({ label, log }) => `${label}\n${log?.text}`).join("\n")
            }
          />
        </footer>
      )}
    </div>
  );
}

/** One command's log, read only: it follows the newest line until the operator scrolls away. */
export function LogTab({ threadId, jobId }: { threadId: string; jobId: string }) {
  const { job, listed } = useTabJob(threadId, jobId);
  if (job) return <OpenLog job={job} />;
  return (
    <MissingJob threadId={threadId}>
      {listed
        ? "This job is not in the thread's list, so its log cannot be read."
        : "The thread's jobs have not been read, so this log is not known."}
    </MissingJob>
  );
}
