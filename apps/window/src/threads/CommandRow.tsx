// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { isUnreported, type JobPart, type JobSummary, partsText } from "@spi-code/contracts";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNow } from "../components/evidence/useNow.js";
import { Icon } from "../components/icons/Icon.js";
import { hasLog, logStanding } from "../panels/thread/job-tab.js";
import {
  COMMAND_ICONS,
  type CommandState,
  cutFrom,
  cutLines,
  endParts,
  firstLine,
  footParts,
  isFailed,
  keepsColumns,
  lineParts,
  linesOf,
  oneLineJson,
  toneOf,
} from "./commands.js";
import { JobParts } from "./JobParts.js";
import { jobClock } from "./JobRow.js";
import { jobKey, jobsStore } from "./jobs-store.js";
import { CopyButton, Spinner } from "./parts.js";
import type { CommandRow, CommandsRow, MoreRow } from "./rows.js";
import { useEndedLog, useStream, watchLine } from "./use-jobs.js";
import "./commands.css";

const UNREPORTED = "Copilot reads this when you next send";
const runs = (state: CommandState) => state === "running" || state === "stopping";
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function CommandIcon({ state }: { state: CommandState }) {
  return (
    <span className="thread-slot cmd-icon" aria-hidden="true">
      {state === "running" || state === "stopping" ? (
        <Spinner />
      ) : (
        <Icon name={COMMAND_ICONS[state]} size={13} stroke={toneOf(state) ? 2 : 1.75} />
      )}
    </span>
  );
}

/** The line's time words tick on their own, so a row in the fold never re-renders each second. */
function LineEnd({ row, words }: { row: CommandRow; words: (now: number) => JobPart[] }) {
  const now = useNow(runs(row.state) ? 1000 : 60_000);
  return <JobParts parts={words(now)} />;
}

/**
 * A command: its words verbatim on one line, its ending in words, and a card under it once opened.
 * In a group it has no icon of its own; on the job line of a command that outlasted its turn it
 * also says when it started and how long it ran.
 */
export function CommandRowView({
  row,
  working,
  toggle,
  onJobTab,
}: {
  row: CommandRow;
  /** A turn runs in the thread. */
  working: boolean;
  toggle(id: string): void;
  onJobTab?: ((tab: `log:${string}`) => void) | undefined;
}) {
  const { entry, job, state, command, place, open } = row;
  const { threadId, jobId } = entry;
  const line = useRef<HTMLButtonElement>(null);
  const live = runs(state);
  useEffect(() => {
    if (live && line.current) return watchLine(line.current, jobKey(threadId, jobId));
  }, [live, threadId, jobId]);
  const asks = place === "line" && job?.state === "ended" && hasLog(job);
  const log = useEndedLog(threadId, asks ? jobId : "");
  const gone = asks && log === "gone";
  const ending = endParts(state, job);
  const said = partsText(
    ending.length ? ending : [{ text: job?.state === "ended" ? "exit 0" : "" }],
  );
  const unreported =
    place === "line" && job !== undefined && isUnreported(job, working, Date.now());
  return (
    <div
      className="cmd-row"
      data-place={place}
      data-state={state}
      data-tone={toneOf(state)}
      aria-live="off"
    >
      <div className="cmd-head">
        <button
          ref={line}
          type="button"
          className="thread-line cmd-line"
          aria-expanded={open}
          aria-label={said ? `${command} · ${said}` : command}
          title={command}
          onClick={() => toggle(row.id)}
        >
          {place !== "child" && <CommandIcon state={state} />}
          <span className="cmd-words">
            <span className="cmd-text">{firstLine(command)}</span>
            {place === "line" ? (
              <span className="cmd-end">
                {" · "}
                <LineEnd
                  row={row}
                  words={(now) => lineParts(state, job, { now, clock: jobClock, gone })}
                />
              </span>
            ) : (
              ending.length > 0 && (
                <span className="cmd-end">
                  {" · "}
                  {place === "child" && live && <Spinner size={12} />}
                  <JobParts parts={ending} />
                </span>
              )
            )}
            <Icon name="chevR" size={12} className="cmd-chev" />
          </span>
        </button>
        {state === "queued" && (
          <button
            type="button"
            className="thread-btn cmd-ctl"
            onClick={() => jobsStore.getState().stop(threadId, jobId)}
          >
            Cancel
          </button>
        )}
      </div>
      {unreported && <p className="cmd-note">{UNREPORTED}</p>}
      {open && <CommandCard row={row} toggle={toggle} line={line} onJobTab={onJobTab} />}
    </div>
  );
}

/** Commands next to each other on one line, or the failures that stand outside a folded turn. */
export function CommandsLine({
  row,
  toggle,
}: {
  row: CommandsRow;
  toggle(row: CommandsRow): void;
}) {
  return (
    <button
      type="button"
      className="thread-line cmd-line cmd-group"
      data-tone={row.tone}
      aria-expanded={row.open}
      onClick={() => toggle(row)}
    >
      <span className="thread-slot cmd-icon" aria-hidden="true">
        <Icon name={row.tone ? "circleX" : "term"} size={13} stroke={row.tone ? 2 : 1.75} />
      </span>
      <span className="cmd-words">
        <span className="cmd-count">
          <JobParts parts={row.parts} />
        </span>
        <Icon name="chevR" size={12} className="cmd-chev" />
      </span>
    </button>
  );
}

export function MoreLine({ row, toggle }: { row: MoreRow; toggle(id: string): void }) {
  return (
    <button type="button" className="thread-quiet cmd-more" onClick={() => toggle(row.shows)}>
      Show {plural(row.hidden, "more command", "more commands")}
    </button>
  );
}

function CardHead({ command }: { command: string }) {
  const code = useRef<HTMLElement>(null);
  const [whole, setWhole] = useState(false);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const box = code.current;
    if (!box || whole) return;
    const measure = () => setClipped(box.scrollHeight > box.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const seen = new ResizeObserver(measure);
    seen.observe(box);
    return () => seen.disconnect();
  }, [whole]);
  return (
    <div className="cmd-card-head">
      <div className="cmd-card-command">
        <span className="cmd-dollar" aria-hidden="true">
          $
        </span>
        <code ref={code} data-clamp={whole ? undefined : ""}>
          {command}
        </code>
        <CopyButton text={command} label="Copy command" shown="Copy command" />
      </div>
      {clipped && !whole && (
        <button type="button" className="thread-quiet cmd-whole" onClick={() => setWhole(true)}>
          Show whole command
        </button>
      )}
    </div>
  );
}

function CommandCard({
  row,
  toggle,
  line,
  onJobTab,
}: {
  row: CommandRow;
  toggle(id: string): void;
  line: RefObject<HTMLButtonElement | null>;
  onJobTab?: ((tab: `log:${string}`) => void) | undefined;
}) {
  const { job, state, command } = row;
  const close = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    toggle(row.id);
    line.current?.focus();
  };
  const side = onJobTab && (() => onJobTab(`log:${row.entry.jobId}`));
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would style and name the card as a form.
    <div
      className="cmd-card"
      role="group"
      aria-label={`Output of ${command}`}
      tabIndex={-1}
      onKeyDown={close}
    >
      <CardHead command={command} />
      {job && hasLog(job) ? (
        <Output job={job} state={state} side={side} />
      ) : (
        <Quiet job={job} state={state} />
      )}
    </div>
  );
}

function Foot({
  job,
  state,
  copy,
  side,
}: {
  job: JobSummary | undefined;
  state: CommandState;
  copy?: string | undefined;
  side?: (() => void) | undefined;
}) {
  const now = useNow(runs(state) ? 1000 : 60_000);
  const facts = footParts(state, job, { now, clock: jobClock });
  if (!facts.length && !copy && !side) return null;
  return (
    <div className="cmd-card-foot">
      <span>
        <JobParts parts={facts} />
      </span>
      <span className="cmd-card-acts">
        {copy && <CopyButton text={copy} label="Copy output" shown="Copy output" />}
        {side && (
          <button type="button" className="thread-quiet" onClick={side}>
            Open in side panel <Icon name="panelRight" size={12} />
          </button>
        )}
      </span>
    </div>
  );
}

/** A card with no output to read: never ran, could not start, or still queued. */
function Quiet({ job, state }: { job: JobSummary | undefined; state: CommandState }) {
  const reason = job?.state === "ended" ? job.reason : undefined;
  const words =
    state === "cancelled"
      ? (reason ?? "Never ran")
      : state === "notStarted"
        ? (reason ?? "It never started.")
        : state === "unread" || state === "unknown"
          ? undefined
          : "No output yet";
  return (
    <>
      {words && (
        <div className="cmd-card-out">
          <p className="cmd-empty" data-tone={state === "notStarted" ? "error" : undefined}>
            {words}
          </p>
        </div>
      )}
      <Foot job={job} state={state} />
    </>
  );
}

function Output({
  job,
  state,
  side,
}: {
  job: JobSummary;
  state: CommandState;
  side?: (() => void) | undefined;
}) {
  const out = useStream(job, "stdout");
  const err = useStream(job, "stderr");
  const standing = logStanding(job, [out, err]);
  const stdout = out?.text ?? "";
  const stderr = err?.text ?? "";
  const json = useMemo(() => oneLineJson(stdout, stderr), [stdout, stderr]);
  const ready = job.state !== "ended" || standing === "complete";
  const empty =
    standing === "not_available"
      ? "Output not kept"
      : standing === "nothing_kept"
        ? "No output"
        : standing === "not_read"
          ? `The output was not read: ${out?.reason ?? err?.reason ?? ""}`
          : !ready || standing === "reading"
            ? stdout || stderr
              ? undefined
              : "Reading the output…"
            : !stdout && !stderr
              ? "No output yet"
              : undefined;
  const kept = standing !== "not_available" && standing !== "nothing_kept";
  const copy =
    ready && (stdout || stderr)
      ? `${stdout}${stdout && stderr && !stdout.endsWith("\n") ? "\n" : ""}${stderr}`
      : undefined;
  const failed = isFailed(state);
  const both = !!stdout && !!stderr;
  return (
    <>
      <div className="cmd-card-out" data-wrap={keepsColumns(state, json) ? undefined : ""}>
        {empty ? (
          <p className="cmd-empty">{empty}</p>
        ) : json ? (
          <JsonBlock text={stdout} side={side} />
        ) : (
          <>
            {stdout && (
              <Stream text={stdout} label={both ? "stdout" : undefined} state={state} side={side} />
            )}
            {stderr && (
              <Stream
                text={stderr}
                label={both ? "stderr" : undefined}
                state={state}
                tone={failed ? "error" : undefined}
                side={side}
              />
            )}
          </>
        )}
      </div>
      <Foot job={job} state={state} copy={copy} side={kept ? side : undefined} />
    </>
  );
}

/** One stream as printed, cut to ten lines by the command's state; Show more reaches 200. */
function Stream({
  text,
  label,
  state,
  tone,
  side,
}: {
  text: string;
  label?: string | undefined;
  state: CommandState;
  tone?: "error" | undefined;
  side?: (() => void) | undefined;
}) {
  const [more, setMore] = useState(false);
  const lines = useMemo(() => linesOf(text), [text]);
  const from = cutFrom(state);
  const cut = cutLines(lines.length, from, more);
  const shown = lines.slice(cut.from, cut.to).join("\n");
  const grow = cut.more > 0 && (
    <button type="button" className="thread-quiet cmd-grow" onClick={() => setMore(true)}>
      Show{" "}
      {plural(
        cut.more,
        from === "head" ? "more line" : "earlier line",
        from === "head" ? "more lines" : "earlier lines",
      )}
    </button>
  );
  const rest = cut.rest > 0 && side && (
    <button type="button" className="thread-quiet cmd-grow" onClick={side}>
      Open in side panel for the rest
    </button>
  );
  return (
    <div className="cmd-stream" data-cut={cut.more ? from : undefined}>
      {label && (
        <span className="cmd-stream-label" data-tone={tone}>
          {label}
        </span>
      )}
      {from === "tail" && (grow || rest)}
      <pre data-tone={tone}>{shown}</pre>
      {from === "head" && (grow || rest)}
    </div>
  );
}

/** Characters drawn of one-line JSON; past them the side panel has the rest. */
const JSON_DRAWN = 40_000;
const JSON_LINES = 200;

/** JSON printed on one line wraps and is cut by height: ten lines' worth, then up to 200. */
function JsonBlock({ text, side }: { text: string; side?: (() => void) | undefined }) {
  const [more, setMore] = useState(false);
  const box = useRef<HTMLPreElement>(null);
  const [fit, setFit] = useState<"short" | "fits" | "over">("short");
  useLayoutEffect(() => {
    const pre = box.current;
    if (!pre) return;
    const measure = () => {
      const line = Number.parseFloat(getComputedStyle(pre).lineHeight) || 20;
      const full = pre.scrollHeight;
      const over = text.length > JSON_DRAWN || full > line * JSON_LINES + 1;
      if (!more && full <= pre.clientHeight + 1) setFit("short");
      else setFit(over ? "over" : "fits");
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const seen = new ResizeObserver(measure);
    seen.observe(pre);
    return () => seen.disconnect();
  }, [text, more]);
  const drawn = text.slice(0, JSON_DRAWN);
  return (
    <div
      className="cmd-stream"
      data-json=""
      data-cut={!more && fit !== "short" ? "head" : undefined}
    >
      <pre ref={box} data-open={more ? "" : undefined}>
        {drawn}
      </pre>
      {!more && fit !== "short" && (
        <button type="button" className="thread-quiet cmd-grow" onClick={() => setMore(true)}>
          {fit === "fits" ? "Show all" : "Show more"}
        </button>
      )}
      {more && fit === "over" && side && (
        <button type="button" className="thread-quiet cmd-grow" onClick={side}>
          Open in side panel for the rest
        </button>
      )}
    </div>
  );
}
