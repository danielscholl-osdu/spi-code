// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { filesWords } from "@spi-code/contracts";
import { elapsed, inTree } from "./entries.js";
import type { AssistantMessage, Notice, TimelineEntry, ToolCall, TurnMark } from "./types.js";

export type TurnRow = TurnMark & {
  /** The work under the line shows. */
  open: boolean;
  /** The line folds and opens the work. */
  folds: boolean;
};
export type AnswerRow = Omit<AssistantMessage, "kind"> & {
  kind: "answer";
  /** The turn's last words, once it ended. */
  ends?: true;
};
type NoteRow = Omit<AssistantMessage, "kind"> & { kind: "note" };
export type TimelineRow =
  | Exclude<TimelineEntry, TurnMark | AssistantMessage>
  | TurnRow
  | AnswerRow
  | NoteRow;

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

/**
 * The entries as rows: a turn's work under its line while it runs or waits, folded to that line once
 * it ended. `toggled` holds the turns whose fold the operator turned over.
 */
export function timelineRows(
  entries: readonly TimelineEntry[],
  toggled: ReadonlySet<string>,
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
    const work = group.some(
      (item, at) => isWork(item) || (item.kind === "assistant" && noted(group, at)),
    );
    const live = entry.state === "running";
    const stands = live || entry.pausedAt !== undefined;
    const open = live || stands !== toggled.has(entry.id);
    const line: TurnRow = { ...entry, open, folds: !live && work };
    const notices = group.filter((item) => item.kind === "notice" && item.id.startsWith("copy:"));
    rows.push(...(notices as Notice[]), line);
    const answers = group.filter((item, at) => item.kind === "assistant" && !noted(group, at));
    for (const [at, item] of group.entries()) {
      if (item.kind === "turn" || item.kind === "job" || notices.includes(item)) continue;
      if (item.kind === "assistant") {
        if (noted(group, at)) {
          if (open) rows.push({ ...item, kind: "note" });
          continue;
        }
        const ends = !live && item === answers.at(-1);
        rows.push({ ...item, kind: "answer", ...(ends ? { ends: true as const } : {}) });
      } else if (item.kind === "call") {
        if (open || unrecovered(group, item, at)) rows.push(item);
      } else if (item.kind === "agent") {
        if (open || item.agent.state === "failed") rows.push(item);
      } else if (isWork(item)) {
        if (open) rows.push(item);
      } else rows.push(item);
    }
    rows.push(...group.filter((item) => item.kind === "job"));
    index = end;
  }
  return rows;
}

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
