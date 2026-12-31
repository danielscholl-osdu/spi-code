// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { filesWords, type JobPart, type JobSummary } from "@spi-code/contracts";
import {
  type CommandState,
  capped,
  commandState,
  commandText,
  FAILURES_SHOWN,
  foldParts,
  groupParts,
  isFailed,
  needsYou,
  recoveredOf,
  standsOut,
  turnTone,
} from "./commands.js";
import { elapsed, inTree } from "./entries.js";
import type {
  AssistantMessage,
  JobEntry,
  Notice,
  TimelineEntry,
  ToolCall,
  TurnMark,
} from "./types.js";

export type TurnRow = TurnMark & {
  /** The work under the line shows. */
  open: boolean;
  /** The line folds and opens the work. */
  folds: boolean;
  /** What the line adds for the commands folded into it. */
  commands?: readonly JobPart[];
  /** How its folded commands went, for the line's icon. */
  tone?: "error" | "warning";
};
export type AnswerRow = Omit<AssistantMessage, "kind"> & {
  kind: "answer";
  /** The turn's last words, once it ended. */
  ends?: true;
  /** The job lines of the turn, drawn after the words and above the footer. */
  after?: readonly (CommandRow | JobEntry)[];
};
type NoteRow = Omit<AssistantMessage, "kind"> & { kind: "note" };
/** A command Copilot ran: in an opened group, alone among the steps, or on its own job line. */
export interface CommandRow {
  kind: "command";
  id: string;
  entry: JobEntry;
  job?: JobSummary | undefined;
  state: CommandState;
  command: string;
  /** child: under a group's line; alone: a row of its own in the fold or outside it; line: a job that outlasted its turn. */
  place: "child" | "alone" | "line";
  open: boolean;
  recovered: boolean;
}
/** Commands next to each other, or the failures that stand outside a folded turn. */
export interface CommandsRow {
  kind: "commands";
  id: string;
  parts: readonly JobPart[];
  open: boolean;
  tone?: "error";
}
/** Show N more commands, where an opened group hides quiet rows. */
export interface MoreRow {
  kind: "more";
  id: string;
  hidden: number;
  /** What a press turns over to show every row. */
  shows: string;
}
export type TimelineRow =
  | Exclude<TimelineEntry, TurnMark | AssistantMessage>
  | TurnRow
  | AnswerRow
  | NoteRow
  | CommandRow
  | CommandsRow
  | MoreRow;

/** What the host lists of a thread's jobs. */
export interface JobFacts {
  jobs?: readonly JobSummary[] | undefined;
  /** The host that listed them is away. */
  lost?: boolean;
  /** Jobs the operator stopped that the host has not yet listed as ended. */
  stopping?: ReadonlySet<string>;
}
const NO_FACTS: JobFacts = {};

const isWork = (entry: TimelineEntry) =>
  entry.kind === "call" ||
  entry.kind === "agent" ||
  (entry.kind === "sandbox" && entry.report === "confined");

/** Text a later step of the same stretch followed is a note; the stretch's last words are its answer. */
function noted(group: readonly TimelineEntry[], at: number): boolean {
  for (const entry of group.slice(at + 1)) {
    if (entry.kind === "user") return false;
    if (entry.kind === "call" || entry.kind === "agent" || entry.kind === "assistant") return true;
  }
  return false;
}

/** What a call acted on: its command, its file, or else everything it was given. */
function targetOf({ args }: ToolCall): string | undefined {
  if (args === undefined) return undefined;
  let given: unknown;
  try {
    given = JSON.parse(args);
  } catch {
    return args;
  }
  if (!given || typeof given !== "object" || Array.isArray(given)) return args;
  const { command, path, filePath = path, pattern } = given as Record<string, unknown>;
  if (typeof command === "string") return command.trim();
  if (typeof filePath === "string" && pattern === undefined) return inTree(filePath);
  return JSON.stringify(Object.entries(given).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** A failed or blocked call no later call of the same tool on the same target made good. */
const unrecovered = (group: readonly TimelineEntry[], call: ToolCall, at: number) => {
  if (call.status !== "failed" && call.status !== "blocked") return false;
  const target = targetOf(call);
  return !group
    .slice(at + 1)
    .some(
      (later) =>
        later.kind === "call" &&
        later.name === call.name &&
        later.status === "done" &&
        target !== undefined &&
        targetOf(later) === target,
    );
};

/** A job's row id; a command's opened card keeps it wherever the row is drawn. */
export const commandId = (jobId: string) => `cmd:${jobId}`;

interface Command {
  entry: JobEntry;
  job: JobSummary | undefined;
  state: CommandState;
  command: string;
  recovered: boolean;
  /** It ended inside its turn, or the turn still works: it is one of the turn's steps. */
  folds: boolean;
}

/** The turn's jobs: its commands with how each stands, and the check waits, which are no command. */
function turnJobs(
  group: readonly TimelineEntry[],
  turn: TurnMark,
  stands: boolean,
  { jobs, lost = false, stopping }: JobFacts,
): { commands: Map<string, Command>; waits: Set<string> } {
  const listed = new Map(jobs?.map((job) => [job.jobId, job]));
  const waits = new Set<string>();
  const found: Omit<Command, "recovered">[] = [];
  for (const item of group) {
    if (item.kind !== "job") continue;
    const job = listed.get(item.jobId) ?? item.ended;
    if (job?.kind === "wait") {
      waits.add(item.id);
      continue;
    }
    const state = commandState(job, { stopping: !!stopping?.has(item.jobId), lost });
    const ended = job?.state === "ended" ? job.endedAt : undefined;
    const folds =
      stands ||
      state === "unread" ||
      item.ended !== undefined ||
      (ended !== undefined && ended <= (turn.end ?? ended));
    found.push({ entry: item, job, state, command: commandText(item, job), folds });
  }
  const recovered = recoveredOf(found.filter(({ folds }) => folds));
  let at = 0;
  const commands = new Map(
    found.map((each) => [
      each.entry.id,
      { ...each, recovered: each.folds ? (recovered[at++] ?? false) : false },
    ]),
  );
  return { commands, waits };
}

const rowOf = (
  each: Command,
  place: CommandRow["place"],
  toggled: ReadonlySet<string>,
): CommandRow => {
  const id = commandId(each.entry.jobId);
  return {
    kind: "command",
    id,
    entry: each.entry,
    job: each.job,
    state: each.state,
    command: each.command,
    place,
    open: toggled.has(id),
    recovered: each.recovered,
  };
};

/** The id that records the operator closing a fold or group that would otherwise stand open. */
export const shutId = (id: string) => `shut:${id}`;

const cardOpen = (each: Command, toggled: ReadonlySet<string>) =>
  toggled.has(commandId(each.entry.jobId));

/**
 * Whether a fold or group is open: the operator opened it, or it stands open (its turn works or it
 * holds an opened card) and the operator has not closed it.
 */
const opensBy = (id: string, toggled: ReadonlySet<string>, stands: boolean) =>
  toggled.has(id) || (stands && !toggled.has(shutId(id)));

/** An opened group's rows under its line: the first ten and every one that needs the operator. */
function childRows(
  id: string,
  members: readonly Command[],
  toggled: ReadonlySet<string>,
  keeps: (each: Command) => boolean,
): TimelineRow[] {
  const shows = `all:${id}`;
  return capped(
    members,
    (each) => keeps(each) || toggled.has(commandId(each.entry.jobId)),
    toggled.has(shows),
  ).map((shown) =>
    "row" in shown
      ? rowOf(shown.row, "child", toggled)
      : { kind: "more", id: `more:${id}:${shown.at}`, hidden: shown.hidden, shows },
  );
}

/** Commands next to each other: one row alone, or a group line and, opened, its rows. */
function runRows(
  run: readonly Command[],
  toggled: ReadonlySet<string>,
  live: boolean,
): TimelineRow[] {
  const [first] = run;
  if (!first) return [];
  if (run.length === 1) return [rowOf(first, "alone", toggled)];
  const id = `cmds:${first.entry.jobId}`;
  const open = opensBy(id, toggled, live || run.some((each) => cardOpen(each, toggled)));
  const line: CommandsRow = { kind: "commands", id, parts: groupParts(run), open };
  return [
    line,
    ...(open ? childRows(id, run, toggled, (each) => needsYou(each.state, each.recovered)) : []),
  ];
}

/**
 * The entries as rows: a turn's work under its line while it runs or waits, folded to that line once
 * it ended. `toggled` holds the turns whose fold the operator turned over, and the groups, cards and
 * steps that are open. A command that ended inside its turn is one of its steps; one that outlasted
 * it keeps a job line after the answer, above the turn's footer.
 */
export function timelineRows(
  entries: readonly TimelineEntry[],
  toggled: ReadonlySet<string>,
  facts: JobFacts = NO_FACTS,
): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const last = new Map<string, number>();
  for (const [at, entry] of entries.entries())
    if ("turnId" in entry && entry.turnId) last.set(entry.turnId, at);
  let index = 0;
  while (index < entries.length) {
    const entry = entries[index];
    if (!entry) break;
    if (entry.kind !== "turn") {
      if (entry.kind === "assistant") rows.push({ ...entry, kind: "answer" });
      else rows.push(entry as TimelineRow);
      index++;
      continue;
    }
    const { turnId } = entry;
    const end = (last.get(turnId) ?? index) + 1;
    const group = entries.slice(index + 1, end);
    const live = entry.state === "running";
    const stands = live || entry.pausedAt !== undefined;
    const { commands, waits } = turnJobs(group, entry, stands, facts);
    const folded = [...commands.values()].filter(({ folds }) => folds);
    const work =
      folded.length > 0 ||
      group.some((item, at) => isWork(item) || (item.kind === "assistant" && noted(group, at)));
    const opened = (each: Command) => cardOpen(each, toggled);
    const holdsCard = folded.some((each) => opened(each) && !standsOut(each.state, each.recovered));
    const open = live || opensBy(entry.id, toggled, stands || holdsCard);
    const outside = folded.filter(({ state, recovered }) => standsOut(state, recovered));
    const failures = outside.filter(({ state }) => isFailed(state));
    const collapsed = failures.length > FAILURES_SHOWN;
    const line: TurnRow = {
      ...entry,
      open,
      folds: !live && work,
      ...(folded.length && !live ? { commands: foldParts(folded) } : {}),
      ...(live ? {} : withTone(turnTone(folded))),
    };
    const notices = group.filter((item) => item.kind === "notice" && item.id.startsWith("copy:"));
    rows.push(...(notices as Notice[]), line);
    const answers = group.filter((item, at) => item.kind === "assistant" && !noted(group, at));
    const after: (CommandRow | JobEntry)[] = [];
    let answer: AnswerRow | undefined;
    let run: Command[] = [];
    const flush = () => {
      if (open) rows.push(...runRows(run, toggled, live));
      run = [];
    };
    for (const [at, item] of group.entries()) {
      if (item.kind === "turn" || notices.includes(item)) continue;
      if (item.kind === "job") {
        const each = commands.get(item.id);
        if (!each) {
          if (waits.has(item.id)) after.push(item);
          continue;
        }
        if (!each.folds) {
          after.push(rowOf(each, "line", toggled));
          continue;
        }
        run.push(each);
        if (open || !standsOut(each.state, each.recovered)) continue;
        if (!collapsed) rows.push(rowOf(each, "alone", toggled));
        else if (isFailed(each.state) && each === failures[0]) {
          const id = `fails:${turnId}`;
          const shown = opensBy(id, toggled, failures.some(opened));
          const words = `${failures.length} failed commands`;
          rows.push({
            kind: "commands",
            id,
            parts: [{ text: words, tone: "error" }],
            open: shown,
            tone: "error",
          });
          if (shown) rows.push(...childRows(id, failures, toggled, () => false));
        } else if (!isFailed(each.state)) rows.push(rowOf(each, "alone", toggled));
        continue;
      }
      flush();
      if (item.kind === "assistant") {
        if (noted(group, at)) {
          if (open) rows.push({ ...item, kind: "note" });
          continue;
        }
        const ends = !live && item === answers.at(-1);
        const row: AnswerRow = {
          ...item,
          kind: "answer",
          ...(ends ? { ends: true as const } : {}),
        };
        if (ends) answer = row;
        rows.push(row);
      } else if (item.kind === "call") {
        if (open || unrecovered(group, item, at)) rows.push(item);
      } else if (item.kind === "agent") {
        if (open || item.agent.state === "failed") rows.push(item);
      } else if (isWork(item)) {
        if (open) rows.push(item);
      } else rows.push(item);
    }
    flush();
    if (answer && after.length) answer.after = after;
    else rows.push(...after);
    index = end;
  }
  return rows;
}

const withTone = (tone: TurnRow["tone"]) => (tone ? { tone } : {});

/** "Worked for 31s · 1 file changed", "Stopped after 12s". */
export function turnWords({ since, end, state, files, agents, pausedAt, phase }: TurnMark): string {
  if (pausedAt !== undefined)
    return `Paused at ${elapsed(pausedAt - since)}${phase ? ` · ${phase}` : ""}`;
  const took = elapsed((end ?? since) - since);
  return [
    state === "stopped" ? `Stopped after ${took}` : `Worked for ${took}`,
    ...(files ? [`${filesWords(files)} changed`] : []),
    ...(agents ? [agents === 1 ? "1 agent" : `${agents} agents`] : []),
  ].join(" · ");
}
