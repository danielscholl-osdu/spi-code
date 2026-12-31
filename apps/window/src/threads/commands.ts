// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { elapsed, type JobPart, type JobSummary } from "@spi-code/contracts";
import type { IconName } from "../components/icons/Icon.js";
import type { JobEntry } from "./types.js";

/** How a command stands, as its row says it. `unread`: the host's list has not named it yet. */
export type CommandState =
  | "ok"
  | "failed"
  | "notStarted"
  | "interrupted"
  | "stopped"
  | "cancelled"
  | "cutOff"
  | "running"
  | "stopping"
  | "queued"
  | "cancelling"
  | "unknown"
  | "unread";

const FAILED: ReadonlySet<CommandState> = new Set(["failed", "notStarted", "interrupted"]);
const LIVE: ReadonlySet<CommandState> = new Set([
  "running",
  "stopping",
  "queued",
  "cancelling",
  "unknown",
]);
const NOT_STARTED: ReadonlySet<CommandState> = new Set([
  "notStarted",
  "cancelled",
  "queued",
  "cancelling",
  "unknown",
]);
/** Rows a large group never hides. */
const NEEDS: ReadonlySet<CommandState> = new Set([
  "cutOff",
  "running",
  "stopping",
  "queued",
  "cancelling",
]);

export const isFailed = (state: CommandState) => FAILED.has(state);
export const isLive = (state: CommandState) => LIVE.has(state);
export const needsYou = (state: CommandState, recovered: boolean) =>
  NEEDS.has(state) || (FAILED.has(state) && !recovered);
/** A failure no later run of the same command made good, or a cut-off: it stands outside the fold. */
export const standsOut = (state: CommandState, recovered: boolean) =>
  state === "cutOff" || (FAILED.has(state) && !recovered);

type Ended = Extract<JobSummary, { state: "ended" }>;

export function commandState(
  job: JobSummary | undefined,
  { stopping = false, lost = false }: { stopping?: boolean; lost?: boolean } = {},
): CommandState {
  if (!job) return "unread";
  if (job.state === "ended") return endedState(job);
  if (lost) return "unknown";
  if (job.state === "queued") return stopping ? "cancelling" : "queued";
  return stopping ? "stopping" : "running";
}

function endedState({ ending, outcome, exitCode }: Ended): CommandState {
  switch (ending) {
    case "could_not_start":
      return "notStarted";
    case "cancelled":
      return "cancelled";
    case "quit":
      return "cutOff";
    case "stopped":
      return "stopped";
    case "interrupted":
      return "interrupted";
  }
  if (outcome === "cancelled") return "stopped";
  if (outcome === "succeeded" && (exitCode === 0 || exitCode === null)) return "ok";
  return exitCode === null ? "interrupted" : "failed";
}

/** The command as it reads, word for word. */
export const commandText = (entry: Pick<JobEntry, "label" | "argv">, job?: JobSummary) =>
  entry.label ?? job?.label ?? ["spi", ...entry.argv].join(" ");

/** One line of a command: its first line, and "…" when more follow. */
export function firstLine(command: string): string {
  const lines = command.trim().split("\n");
  return lines.length > 1 ? `${lines[0]?.trimEnd()}…` : (lines[0] ?? "");
}

const signalOf = (reason: string | undefined) => reason?.match(/\bSIG[A-Z0-9]+\b/u)?.[0];
const bad = (text: string): JobPart => ({ text, tone: "error" });
const amber = (text: string): JobPart => ({ text, tone: "warning" });
const plain = (text: string): JobPart => ({ text });

/** How a command ended or stands, as its row in the fold ends; exit 0 says nothing. */
export function endParts(state: CommandState, job?: JobSummary): JobPart[] {
  const ended = job?.state === "ended" ? job : undefined;
  switch (state) {
    case "ok":
    case "unread":
      return [];
    case "failed":
      return [bad(ended?.exitCode == null ? "Failed" : `exit ${ended.exitCode}`)];
    case "notStarted":
      return [bad("Could not start")];
    case "interrupted": {
      const signal = signalOf(ended?.reason);
      return [bad("Interrupted"), ...(signal ? [bad(signal)] : [])];
    }
    case "stopped":
      return [plain("Stopped")];
    case "cancelled":
      return [plain("Cancelled"), plain("never ran")];
    case "cutOff":
      return [amber("Cut off at quit"), amber("effects unknown")];
    case "running":
      return [plain("Running")];
    case "stopping":
      return [plain("Stopping")];
    case "queued":
      return [plain("Queued")];
    case "cancelling":
      return [plain("Cancelling")];
    case "unknown":
      return [plain("State unknown"), plain("reconnecting")];
  }
}

/** The words after the command on the job line of a command that outlasted its turn. */
export function lineParts(
  state: CommandState,
  job: JobSummary | undefined,
  { now, clock, gone = false }: { now: number; clock(at: number): string; gone?: boolean },
): JobPart[] {
  if (!job || state === "unread") return [];
  const started = plain(clock(job.startedAt));
  if (state === "unknown") return endParts(state, job);
  if (state === "cancelling") return [plain("Cancelling")];
  if (state === "queued") return [plain("Queued"), started];
  if (state === "running" || state === "stopping")
    return [
      plain(state === "running" ? "Running" : "Stopping"),
      started,
      plain(elapsed(now - job.startedAt)),
    ];
  if (job.state !== "ended") return [];
  if (state === "notStarted" || state === "cancelled") return [started, ...endParts(state, job)];
  const took = plain(elapsed(job.endedAt - job.startedAt));
  const end = state === "ok" ? [plain(`exit ${job.exitCode ?? 0}`)] : endParts(state, job);
  return [started, took, ...end, ...(gone ? [plain("Output not kept")] : [])];
}

/** The opened card's footer facts: start, duration and how it ended, or how it stands. */
export function footParts(
  state: CommandState,
  job: JobSummary | undefined,
  { now, clock }: { now: number; clock(at: number): string },
): JobPart[] {
  if (!job || state === "unread" || state === "cancelled") return [];
  if (state === "unknown") return endParts(state, job);
  const started = plain(clock(job.startedAt));
  if (state === "queued" || state === "cancelling") return [started, plain(state)];
  if (state === "running" || state === "stopping")
    return [started, plain(`${state} ${elapsed(now - job.startedAt)}`)];
  if (job.state !== "ended") return [started];
  if (state === "notStarted") return [started, ...endParts(state, job)];
  const took = plain(elapsed(job.endedAt - job.startedAt));
  return [
    started,
    took,
    ...(state === "ok" ? [plain(`exit ${job.exitCode ?? 0}`)] : endParts(state, job)),
  ];
}

export const COMMAND_ICONS: Readonly<
  Record<Exclude<CommandState, "running" | "stopping">, IconName>
> = {
  ok: "term",
  unread: "term",
  failed: "circleX",
  notStarted: "circleX",
  interrupted: "circleX",
  cutOff: "alert",
  stopped: "stop",
  cancelled: "skip",
  queued: "clock",
  cancelling: "clock",
  unknown: "help",
};

export const toneOf = (state: CommandState): "error" | "warning" | undefined =>
  FAILED.has(state) ? "error" : state === "cutOff" ? "warning" : undefined;

export interface Counted {
  state: CommandState;
  recovered: boolean;
}

/** "1 failed · 1 stopped · 1 cancelled · 1 cut off", then what still runs, or the host is away. */
export function countParts(commands: readonly Counted[]): JobPart[] {
  const count = (test: (each: Counted) => boolean) => commands.filter(test).length;
  const of = (state: CommandState) => count((each) => each.state === state);
  const failed = count(({ state, recovered }) => FAILED.has(state) && !recovered);
  const away = of("unknown") > 0;
  const live: [number, string][] = away
    ? []
    : [
        [of("stopping"), "stopping"],
        [of("cancelling"), "cancelling"],
        [of("running"), "running"],
        [of("queued"), "queued"],
      ];
  const parts: [number, string, JobPart["tone"]?][] = [
    [failed, "failed", "error"],
    [of("stopped"), "stopped"],
    [of("cancelled"), "cancelled"],
    [of("cutOff"), "cut off", "warning"],
    ...live,
  ];
  return [
    ...parts.flatMap(([n, word, tone]) =>
      n ? [{ text: `${n} ${word}`, ...(tone ? { tone } : {}) }] : [],
    ),
    ...(away ? [plain("State unknown"), plain("reconnecting")] : []),
  ];
}

const commands = (n: number) => (n === 1 ? "1 command" : `${n} commands`);

/** A group's line: "Ran 4 commands", or "3 commands · 1 running · 1 queued" when one has not started. */
export function groupParts(group: readonly Counted[]): JobPart[] {
  const ran = group.every(({ state }) => !NOT_STARTED.has(state));
  const n = commands(group.length);
  return [
    plain(ran ? `Ran ${n}` : `${n.charAt(0).toUpperCase()}${n.slice(1)}`),
    ...countParts(group),
  ];
}

/** What the turn's line adds for the commands folded into it: "4 commands · 1 failed". */
export const foldParts = (folded: readonly Counted[]): JobPart[] =>
  folded.length ? [plain(commands(folded.length)), ...countParts(folded)] : [];

/** The turn line's icon: how its folded commands went. */
export function turnTone(folded: readonly Counted[]): "error" | "warning" | undefined {
  if (folded.some(({ state, recovered }) => FAILED.has(state) && !recovered)) return "error";
  return folded.some(({ state }) => state === "cutOff") ? "warning" : undefined;
}

/**
 * Which of the commands, in order, a later run of the same words in the same turn made good: only
 * exit 0 succeeds, and only a failure is recovered.
 */
export function recoveredOf(
  commands: readonly { command: string; state: CommandState }[],
): boolean[] {
  return commands.map(
    ({ command, state }, at) =>
      FAILED.has(state) &&
      commands.slice(at + 1).some((later) => later.state === "ok" && later.command === command),
  );
}

/** The most rows an opened group or failure line shows before Show N more commands. */
export const GROUP_SHOWN = 10;
/** Unrecovered failures past this many stand outside the fold as one line. */
export const FAILURES_SHOWN = 3;

/**
 * Which rows of an opened group show: its first ten, and always every row that needs the operator
 * and every opened card. Each run of hidden rows becomes one count.
 */
export function capped<T>(
  rows: readonly T[],
  keeps: (row: T) => boolean,
  all: boolean,
): ({ row: T } | { hidden: number; at: number })[] {
  const shown: ({ row: T } | { hidden: number; at: number })[] = [];
  for (const [at, row] of rows.entries()) {
    if (all || at < GROUP_SHOWN || keeps(row)) {
      shown.push({ row });
      continue;
    }
    const last = shown.at(-1);
    if (last && "hidden" in last) last.hidden++;
    else shown.push({ hidden: 1, at });
  }
  return shown;
}

/** Lines shown before Show N more lines, and the most Show more reaches before the side panel. */
export const LINES_SHOWN = 10;
export const LINES_MAX = 200;

/** A stream's printed lines; a last newline ends a line and starts none. */
export const linesOf = (text: string) =>
  text ? (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n") : [];

export interface Cut {
  from: number;
  to: number;
  /** Lines Show more adds. */
  more: number;
  /** Lines past what Show more reaches: the side panel has them. */
  rest: number;
}

/** Which lines show: the first on success, the last otherwise, up to 200 once Show more was pressed. */
export function cutLines(total: number, from: "head" | "tail", more: boolean): Cut {
  const reach = Math.min(total, LINES_MAX);
  const shown = more ? reach : Math.min(total, LINES_SHOWN);
  const hidden = more ? 0 : reach - shown;
  const rest = more ? total - reach : 0;
  return from === "head"
    ? { from: 0, to: shown, more: hidden, rest }
    : { from: total - shown, to: total, more: hidden, rest };
}

/** Output that keeps its columns: exit 0 that is not JSON. Everything else wraps. */
export const keepsColumns = (state: CommandState, json: boolean) => state === "ok" && !json;
/** Success shows its first lines; a failure, a stop and a running command their last. */
export const cutFrom = (state: CommandState): "head" | "tail" => (state === "ok" ? "head" : "tail");

/** JSON the host recognised and printed on one line, as `gh --jq` does. */
export function oneLineJson(stdout: string, stderr: string): boolean {
  const text = stdout.trim();
  if (stderr.trim() || !text || text.includes("\n") || !/^[[{]/u.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
