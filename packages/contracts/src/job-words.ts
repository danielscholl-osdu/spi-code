// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CheckRead, JobSummary } from "./jobs.js";
import type { RunningWork } from "./threads.js";

type EndedJob = Extract<JobSummary, { state: "ended" }>;
type Wait = NonNullable<JobSummary["wait"]>;
/** What names a job in a thread's own list. */
type JobNamed = Pick<JobSummary, "argv" | "label" | "kind" | "wait">;

export interface JobPart {
  text: string;
  tone?: "error" | "warning";
  /** Drawn as code: a command. */
  code?: true;
}
export type JobTone = "work" | "quiet" | "ok" | "error" | "warning";
export type JobMark =
  | "spin"
  | "command"
  | "wait"
  | "passed"
  | "failed"
  | "unread"
  | "stopped"
  | "unknown";

/** A job as the now block and its line in the conversation draw it. */
export interface JobView {
  jobId: string;
  name: string;
  /** The name is a command. */
  code: boolean;
  tone: JobTone;
  icon: "command" | "wait" | "stopped" | "unknown";
  mark?: "spin" | "passed" | "unread";
  /** What the now block says under the name. */
  state: readonly JobPart[];
  /** The one line under it: the newest output, a wait's head, a reason. */
  detail?: JobPart;
  /** Said beside the detail, when it must not take its place. */
  note?: string;
  control?: "Stop" | "Stop waiting" | "Cancel";
  /** The side panel tab that holds the rest. */
  opens?: "log" | "checks" | undefined;
  /** Said in place of the log, when it is gone. */
  gone?: string;
  /** It runs, so its line opens the card. */
  live: boolean;
  line: { mark: JobMark; parts: readonly JobPart[]; note?: string };
}

export interface JobContext {
  now: number;
  /** An operator's clock time. */
  clock(at: number): string;
  /** Stop was pressed and the host has not listed the end. */
  stopping?: boolean;
  /** The host that listed it is away. */
  lost?: boolean;
  /** It ended, no turn runs, and Copilot has not been given it: see `isUnreported`. */
  unreported?: boolean;
  /** An ended command's log: asked until the host says whether it holds it. */
  log?: "asked" | "gone" | undefined;
  /** The thread's own request, which a wait on it need not name by repository. */
  own?: { repository: string; number: number } | undefined;
}

export const OUTPUT_NOT_KEPT = "Output not kept";
const UNREPORTED = "Copilot reads this when you next send";

export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (minutes < 60) return `${minutes}m ${pad(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
}

export const shortSha = (sha: string) => sha.slice(0, 7);
/** An old record of a wait may name no request, and is still no command. */
const isWait = ({ kind }: Pick<JobNamed, "kind">) => kind === "wait";
export function jobName(job: JobNamed): string {
  if (isWait(job)) return job.wait ? `PR #${job.wait.number}'s checks` : "PR checks";
  return job.label ?? ["spi", ...job.argv].join(" ");
}

export const sameRequest = (
  a: { repository: string; number: number } | undefined,
  b: { repository: string; number: number } | undefined,
) =>
  !!a && !!b && a.number === b.number && a.repository.toLowerCase() === b.repository.toLowerCase();

const plain = (text: string): JobPart => ({ text });
const bad = (text: string): JobPart => ({ text, tone: "error" });
const outputOf = ({ lastLine }: JobSummary, tone?: "error"): { detail?: JobPart } =>
  lastLine ? { detail: { text: lastLine, code: true, ...(tone ? { tone } : {}) } } : {};
const sentence = (reason: string) => reason.replace(/\.$/u, "");

type Said = Pick<JobView, "tone" | "state"> &
  Partial<Pick<JobView, "icon" | "mark" | "detail" | "opens">> & {
    lineMark: JobMark;
    /** The conversation line after the name and its start time. */
    line: readonly JobPart[];
    /** The command never ran, so its line does not say Ran. */
    neverRan?: true;
  };

function commandEnd(job: EndedJob, { clock }: JobContext): Said {
  const { ending, exitCode, outcome } = job;
  const took = elapsed(job.endedAt - job.startedAt);
  const at = clock(job.endedAt);
  const quiet = { tone: "quiet", icon: "stopped", lineMark: "stopped" } as const;
  if (ending === "could_not_start") {
    const why = job.reason && sentence(job.reason);
    return {
      tone: "error",
      lineMark: "failed",
      neverRan: true,
      state: [bad(["Could not start", why].filter(Boolean).join(" · "))],
      line: [bad("could not start"), ...(why ? [plain(why)] : [])],
    };
  }
  if (ending === "cancelled")
    return {
      ...quiet,
      neverRan: true,
      state: [plain(`Cancelled before it ran · ${at}`)],
      line: [plain("cancelled before it ran")],
    };
  if (ending === "quit")
    return {
      ...quiet,
      opens: "log",
      state: [plain("Stopped when SPI Code quit · effects unknown")],
      line: [plain("stopped when SPI Code quit · effects unknown")],
    };
  if (outcome === "cancelled")
    return {
      ...quiet,
      opens: "log",
      state: [plain(`Stopped · ran ${took} · ${at}`)],
      line: [plain(`stopped after ${took}`)],
    };
  const exit = exitCode === null ? [] : [`exit ${exitCode}`];
  if (outcome === "failed") {
    const word = ending === "interrupted" ? "interrupted" : "failed";
    const why = exitCode === null && job.reason ? sentence(job.reason) : undefined;
    return {
      tone: "error",
      lineMark: "failed",
      opens: "log",
      ...(why ? { detail: bad(why) } : outputOf(job, "error")),
      state: [bad([capital(word), ...exit, `ran ${took}`, at].join(" · "))],
      line: [plain(took), bad([word, ...exit].join(" · ")), ...(why ? [plain(why)] : [])],
    };
  }
  return {
    tone: "quiet",
    lineMark: "command",
    opens: "log",
    ...outputOf(job),
    state: [plain(["Ended", ...exit, `ran ${took}`, at].join(" · "))],
    line: [plain([took, ...exit].join(" · "))],
  };
}

const rowsOf = (read: CheckRead | undefined) => (read?.state === "read" ? read.rows : undefined);

/** "1 failed · 6 unfinished on 3f9c2ab": what an unfinished wait knew when it ended. */
function knew(checks: CheckRead | undefined, head: string, when: string): JobPart[] | undefined {
  const rows = rowsOf(checks);
  if (!rows) return undefined;
  const count = (group: string) => rows.filter((row) => row.group === group).length;
  const failed = count("failed");
  const running = count("running");
  const tail = ` on ${head} ${when}`;
  if (checks?.state !== "read") return undefined;
  if (!checks.settled && !running)
    return failed
      ? [bad(`${failed} failed`), plain(`unfinished${tail}`)]
      : [plain(`Unfinished${tail}`)];
  if (!rows.length) return [plain(`No checks${tail}`)];
  if (!failed && !running) return [plain(`${rows.length} done${tail}`)];
  if (!running) return [bad(`${failed} failed`), plain(`${rows.length - failed} done${tail}`)];
  return [...(failed ? [bad(`${failed} failed`)] : []), plain(`${running} unfinished${tail}`)];
}

const capital = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
const lowerFirst = (text: string) => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
const inLine = (parts: readonly JobPart[]) =>
  parts.map((part, at) => (at ? part : { ...part, text: lowerFirst(part.text) }));

function waitEnd(job: EndedJob, wait: Wait | undefined, { clock }: JobContext): Said {
  const { checks, ending } = job;
  const waited = `waited ${elapsed(job.endedAt - job.startedAt)}`;
  const at = clock(job.endedAt);
  const quiet = { tone: "quiet", lineMark: "wait" } as const;
  const unproven: Said = { ...quiet, state: [plain(`Ended · ${waited}`)], line: [] };
  if (!wait) return unproven;
  const head = shortSha(wait.head);
  const opens = checks?.state === "read" ? ({ opens: "checks" } as const) : {};
  const failed = rowsOf(checks)?.filter(({ group }) => group === "failed") ?? [];
  switch (ending) {
    case "passed":
      return {
        tone: "ok",
        mark: "passed",
        lineMark: "passed",
        ...opens,
        state: [plain(`Passed on ${head} · ${waited}`)],
        line: [plain(`passed on ${head} · ${waited}`)],
      };
    case "failed": {
      const words = failed.length ? `${failed.length} failed on ${head}` : `failed on ${head}`;
      const [first, ...rest] = failed;
      return {
        tone: "error",
        lineMark: "failed",
        ...opens,
        state: [bad(`${capital(words)} · ${waited}`)],
        ...(first
          ? { detail: bad(`${first.name}${rest.length ? ` and ${rest.length} more` : ""}`) }
          : {}),
        line: [bad(words), plain(waited)],
      };
    }
    case "no_checks":
      return {
        ...quiet,
        ...opens,
        state: [plain(`No checks on ${head}`)],
        line: [plain(`no checks on ${head}`)],
      };
    case "not_read": {
      const reason = checks?.state === "not_read" ? checks.reason : job.reason;
      return {
        tone: "warning",
        mark: "unread",
        lineMark: "unread",
        state: [{ text: `Couldn't read the checks · ${at}`, tone: "warning" }],
        ...(reason ? { detail: plain(reason) } : {}),
        line: [{ text: "couldn't read the checks", tone: "warning" }, plain(at)],
      };
    }
    case "timed_out": {
      const minutes = Math.round((job.endedAt - job.startedAt) / 60_000);
      const words = [
        ...(knew(checks, head, `after ${minutes} min`) ?? [
          plain(`Stopped waiting on ${head} after ${minutes} min`),
        ]),
        plain(at),
      ];
      return { ...quiet, ...opens, state: words, line: inLine(words) };
    }
    case "head_moved":
      return {
        ...quiet,
        ...opens,
        state: [plain(`Head moved${job.movedTo ? ` to ${shortSha(job.movedTo)}` : ""}`)],
        line: [
          plain(
            `head moved${job.movedTo ? ` to ${shortSha(job.movedTo)}` : ""} · waited on ${head}`,
          ),
        ],
      };
    case "quit":
      return {
        ...quiet,
        state: [plain(`Stopped waiting on ${head} when SPI Code quit`)],
        line: [plain(`stopped waiting on ${head} when SPI Code quit`)],
      };
    case "stopped": {
      const words = [
        ...(knew(checks, head, "when you stopped") ?? [plain(`Stopped waiting on ${head}`)]),
        plain(at),
      ];
      return { ...quiet, ...opens, state: words, detail: plain(waited), line: inLine(words) };
    }
    default:
      return unproven;
  }
}

/** Every word a job says, in the now block and on its line. */
export function jobView(job: JobSummary, context: JobContext): JobView {
  const { now, clock, stopping, lost, unreported, own, log } = context;
  const { wait } = job;
  const waits = isWait(job);
  const name = jobName(job);
  const code = !waits;
  const named: JobPart = code ? { text: name, code: true } : plain(name);
  const base = {
    jobId: job.jobId,
    name,
    code,
    icon: waits ? "wait" : "command",
    live: false,
  } as const;
  const started = plain(clock(job.startedAt));
  if (job.state === "ended") {
    const { lineMark, line, neverRan, detail, ...said } = waits
      ? waitEnd(job, wait, context)
      : commandEnd(job, context);
    const failedCheck = job.ending === "failed" ? detail : undefined;
    const under = unreported ? (failedCheck ?? plain(UNREPORTED)) : detail;
    return {
      ...base,
      ...said,
      ...(said.opens === "log" && log ? { opens: undefined } : {}),
      ...(said.opens === "log" && log === "gone" ? { gone: OUTPUT_NOT_KEPT } : {}),
      ...(under ? { detail: under } : {}),
      ...(unreported && failedCheck ? { note: UNREPORTED } : {}),
      line: {
        mark: lineMark,
        parts: [...(code && !neverRan ? [plain("Ran ")] : []), named, started, ...line],
        ...(unreported ? { note: UNREPORTED } : {}),
      },
    };
  }
  if (lost)
    return {
      ...base,
      icon: "unknown",
      tone: "quiet",
      state: [plain("State unknown · reconnecting")],
      line: { mark: "unknown", parts: [named, started, plain("state unknown · reconnecting")] },
    };
  const took = elapsed(now - job.startedAt);
  if (job.state === "queued")
    return {
      ...base,
      tone: "quiet",
      state: [plain(stopping ? "cancelling" : `queued ${clock(job.startedAt)}`)],
      ...(stopping ? {} : { control: "Cancel" }),
      line: { mark: "wait", parts: [plain(stopping ? "Cancelling " : "Queued "), named, started] },
    };
  const under = !waits
    ? ({ ...outputOf(job), opens: "log" } as const)
    : wait && {
        detail: plain(
          [
            ...(sameRequest(own, wait) ? [] : [wait.repository]),
            `head ${shortSha(wait.head)}`,
          ].join(" · "),
        ),
      };
  if (stopping)
    return {
      ...base,
      tone: "quiet",
      mark: "spin",
      live: true,
      state: [plain(`Stopping… · ${took}`)],
      ...under,
      line: {
        mark: "spin",
        parts: [plain(waits ? "Stopping the wait on " : "Stopping "), named, started, plain(took)],
      },
    };
  return {
    ...base,
    tone: "work",
    mark: "spin",
    live: true,
    state: [plain(`${waits ? "Waiting" : "Running"} · ${took}`)],
    control: waits ? "Stop waiting" : "Stop",
    ...under,
    line: {
      mark: "spin",
      parts: [plain(waits ? "Waiting on " : "Running "), named, started, plain(took)],
    },
  };
}

/**
 * The jobs the now block holds: those that run or wait their turn, and an ended one until the turn
 * that reports it ends. A wait whose head moved leaves at once. A record with no delivery was written
 * before deliveries were kept, so it counts as reported.
 */
export function nowJobs(
  jobs: readonly JobSummary[],
  current?: { repository: string; number: number; head: string },
): JobSummary[] {
  const held = jobs.filter((job) => {
    if (job.state !== "ended") return true;
    if ((job.delivery ?? "reported") === "reported" || job.ending === "head_moved") return false;
    const { wait } = job;
    return !(wait && sameRequest(wait, current) && current?.head !== wait.head);
  });
  const queued = (job: JobSummary) => (job.state === "queued" ? 1 : 0);
  return held.sort((a, b) => queued(a) - queued(b) || a.startedAt - b.startedAt);
}

/** How soon after an ending its waking turn starts; before that no word says none will. */
const WAKES_MS = 10_000;

/** It ended, Copilot has not been given it, and no turn runs that will be. */
export const isUnreported = (job: JobSummary, working: boolean, now: number): boolean =>
  !working &&
  job.state === "ended" &&
  job.delivery === "held" &&
  job.ending !== "head_moved" &&
  now - job.endedAt > WAKES_MS;

/** The running jobs, commands before waits. */
export const runningJobs = (jobs: readonly JobSummary[] | undefined): JobSummary[] =>
  (jobs ?? [])
    .filter(({ state }) => state === "running")
    .sort((a, b) => (isWait(a) ? 1 : 0) - (isWait(b) ? 1 : 0) || a.startedAt - b.startedAt);

/** What shows a running job already, so the chip need not. */
export interface JobsOnScreen {
  /** The thread card is open; its now block never scrolls away. */
  card: boolean;
  /** The side panel tab on screen. */
  tab?: string | undefined;
  /** Jobs whose line in the conversation is in view. */
  lines: ReadonlySet<string>;
}
export const chipJobs = (jobs: readonly JobSummary[] | undefined, seen: JobsOnScreen) =>
  seen.card
    ? []
    : runningJobs(jobs).filter(
        ({ jobId }) => seen.tab !== `log:${jobId}` && !seen.lines.has(jobId),
      );

/** The chip's words, with a time only when it names one job. */
export function chipParts(jobs: readonly JobSummary[], now: number): JobPart[] {
  const [job] = jobs;
  if (!job) return [];
  const part = (each: JobSummary): JobPart =>
    isWait(each) ? plain(jobName(each)) : { text: jobName(each), code: true };
  if (jobs.length > 1)
    return [
      plain(`${jobs.length} running · `),
      ...jobs.flatMap((each, at) => (at ? [plain(", "), part(each)] : [part(each)])),
    ];
  const took = elapsed(now - job.startedAt);
  return isWait(job)
    ? [plain("Waiting on "), part(job), plain(` · ${took}`)]
    : [part(job), plain(` running · ${took}`)];
}

/** "spi test legal running", "2 running: spi test legal, PR #132's checks". */
export function runningWords(jobs: readonly JobSummary[]): string | undefined {
  const [job] = jobs;
  if (!job) return undefined;
  if (jobs.length > 1) return `${jobs.length} running: ${jobs.map(jobName).join(", ")}`;
  return isWait(job) ? `waiting on ${jobName(job)}` : `${jobName(job)} running`;
}

/** What a sidebar row leads with while the thread's work runs; a command says more than a wait. */
export function sidebarJobWords(
  work: readonly Pick<RunningWork, "kind" | "label">[] | undefined,
): string {
  const job = work?.find((each) => !isWait(each)) ?? work?.[0];
  if (!job) return "A job is running";
  return isWait(job) ? "Waiting on checks" : `Running ${job.label}`;
}

/** " · " between a line's parts, except after a word that leads into the next. */
export const joinsPart = (parts: readonly JobPart[], at: number) =>
  at > 0 && !parts[at - 1]?.text.endsWith(" ");
export const partsText = (parts: readonly JobPart[]) =>
  parts.map(({ text }, at) => `${joinsPart(parts, at) ? " · " : ""}${text}`).join("");

/** Said once to a screen reader: a job that started, and how one ended. */
export function jobNews(
  before: readonly JobSummary[],
  after: readonly JobSummary[],
  clock: JobContext["clock"],
): string[] {
  const known = new Map(before.map((job) => [job.jobId, job.state]));
  return after.flatMap((job) => {
    const was = known.get(job.jobId);
    if (job.state === was) return [];
    if (job.state === "running")
      return [isWait(job) ? `Waiting on ${jobName(job)}` : `${jobName(job)} started`];
    if (job.state === "queued") return [];
    return [partsText(jobView(job, { now: job.endedAt, clock }).line.parts)];
  });
}
