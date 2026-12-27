// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PhaseChip, ViewSnapshot } from "@spi-code/contracts";
import { type StripState, selectStrip } from "../../store/strip.js";
import { clockTime } from "../../time.js";
import { CALM, CALM_PARTIAL, calmLine } from "../../views/today/calm.js";
import { countText, countWords, yoursCounts } from "../../views/today/counts.js";
import { type FlowCell, flowCells } from "../../views/today/fleet.js";
import { todayRead } from "../../views/today/read.js";

const SYNC_WINDOW_MS = 2 * 60 * 60_000;

export type StatusMark =
  | { kind: "count"; tone: "error" | "warning"; count: number; atLeast?: boolean }
  | { kind: "alert"; tone: "warning" }
  | { kind: "check"; tone: "success" }
  | { kind: "wrench"; tone: "warning" }
  | { kind: "refresh"; tone: "work" }
  | { kind: "clock"; tone: "sync" };

/** A rollout row's phase dot; a phase left out draws it grey. */
export const PHASE_TONES: Readonly<Partial<Record<PhaseChip, StatusMark["tone"]>>> = {
  "Not started": "warning",
  Delivering: "work",
  Reviews: "warning",
  Merging: "work",
  Paused: "warning",
  Held: "error",
  Done: "success",
};

/** A status pin's field: what the smoke selects it by, its sentence, and its mark when it has one. */
export type StatusRow = {
  status: "today" | "upstream" | "next-sync" | "environment" | "template";
  classification: StripState["classification"] | "soon" | "later";
  sentence?: string;
  mark?: StatusMark;
};

export type StatusPin = "place:upstream" | "place:environment" | "place:engineering-system";

/** Blocked and To do as the tabs count them, then the page's own empty line. */
export function todayRow(snapshot: ViewSnapshot | undefined): StatusRow {
  if (!snapshot) return { status: "today", classification: "unread" };
  const counts = yoursCounts(snapshot);
  const { blocked, todo } = counts;
  const count = blocked.n + todo.n;
  if (count)
    return {
      status: "today",
      classification: blocked.n ? "stopped" : "waiting",
      sentence: `${countWords(counts)
        .map(({ text }) => text)
        .join(", ")}.`,
      mark: {
        kind: "count",
        tone: blocked.n ? "error" : "warning",
        count,
        ...(blocked.atLeast || todo.atLeast ? { atLeast: true } : {}),
      },
    };
  const read = todayRead(snapshot, null, false);
  if (calmLine(snapshot, read)?.text === CALM)
    return {
      status: "today",
      classification: "fine",
      sentence: `${CALM}.`,
      mark: { kind: "check", tone: "success" },
    };
  return {
    status: "today",
    classification: "unread",
    ...(read.gaps.length
      ? {
          sentence: `${CALM_PARTIAL}, ${read.gaps.length} not read.`,
          mark: { kind: "alert", tone: "warning" } as const,
        }
      : {}),
  };
}

const unreadRow = (status: "environment" | "template", what: string): StatusRow => ({
  status,
  classification: "unread",
  sentence: `Not read: ${what}.`,
  mark: { kind: "alert", tone: "warning" },
});

function environmentRow(cell: FlowCell | undefined, field: StripState): StatusRow {
  if (!cell) return unreadRow("environment", "the environment's readiness");
  if (cell.tone === "warn")
    return {
      status: "environment",
      classification: "maintenance",
      sentence:
        field.classification === "maintenance" || field.classification === "refreshing"
          ? field.label
          : "Environment: In maintenance.",
      mark: { kind: "wrench", tone: "warning" },
    };
  if (cell.unknown || cell.gap)
    return unreadRow("environment", cell.gap?.text ?? "the environment's readiness");
  if (cell.tone === "work")
    return {
      status: "environment",
      classification: "refreshing",
      sentence: `Environment: ${[cell.value, cell.sub].filter(Boolean).join(", ")}.`,
      mark: { kind: "refresh", tone: "work" },
    };
  return cell.tone === "ok"
    ? {
        status: "environment",
        classification: "fine",
        sentence: field.classification === "fine" ? field.label : "Environment: Ready.",
        mark: { kind: "check", tone: "success" },
      }
    : { status: "environment", classification: "unread" };
}

function templateRow(cell: FlowCell | undefined, open: readonly string[]): StatusRow {
  if (!cell) return unreadRow("template", "the template rollout");
  const count = cell.tone === "work" ? 0 : Number(/^\d+/.exec(cell.value)?.[0] ?? 0);
  if (count)
    return {
      status: "template",
      classification: "pending",
      sentence: `Template: ${cell.value}${cell.spoken ?? ""}.${open.length ? ` Open: ${open.join(", ")}.` : ""}${cell.gap ? ` Not read: ${cell.gap.text}.` : ""}`,
      mark: {
        kind: "count",
        tone: cell.tone === "bad" ? "error" : "warning",
        count,
        ...(cell.gap ? { atLeast: true } : {}),
      },
    };
  if (cell.unknown || cell.gap)
    return unreadRow("template", cell.gap?.text ?? "the template rollout");
  if (cell.tone === "work")
    return {
      status: "template",
      classification: "refreshing",
      sentence: `Template: ${cell.value}.`,
      mark: { kind: "refresh", tone: "work" },
    };
  return cell.tone === "ok"
    ? {
        status: "template",
        classification: "fine",
        sentence: "Template: every fork has merged the target.",
        mark: { kind: "check", tone: "success" },
      }
    : { status: "template", classification: "pending" };
}

/** Queued's chips, the red one before the amber, then the next sync's clock. */
function upstreamRow(
  snapshot: ViewSnapshot | undefined,
  nextSync: string | undefined,
  now: number,
): StatusRow {
  if (!snapshot) return { status: "next-sync", classification: "unread" };
  const queued = snapshot.upstreamPlace?.stages.queued;
  const marks = [
    { section: "blocked", count: queued?.chips.blocked, word: "blocked", tone: "error" },
    { section: "waiting", count: queued?.chips.todo, word: "to do", tone: "warning" },
  ] as const;
  for (const { section, count, word, tone } of marks) {
    if (!count?.n) continue;
    const rows = queued?.fork.sections.find(({ id }) => id === section)?.rows ?? [];
    const forks = rows.flatMap(({ where }) => ("fork" in where ? [where.fork] : []));
    return {
      status: "upstream",
      classification: tone === "error" ? "stopped" : "pending",
      sentence: `${countText(count)} ${word} on Upstream${forks.length ? `: ${forks.join(", ")}` : ""}.`,
      mark: { kind: "count", tone, count: count.n, ...(count.atLeast ? { atLeast: true } : {}) },
    };
  }
  return syncRow(nextSync, now);
}

function syncRow(nextSync: string | undefined, now: number): StatusRow {
  const at = nextSync === undefined ? Number.NaN : Date.parse(nextSync);
  const ahead = at - now;
  if (!nextSync || !(ahead > 0)) return { status: "next-sync", classification: "unread" };
  const sentence = `Next upstream sync ${clockTime(nextSync, { now })}.`;
  return ahead <= SYNC_WINDOW_MS
    ? {
        status: "next-sync",
        classification: "soon",
        sentence,
        mark: { kind: "clock", tone: "sync" },
      }
    : { status: "next-sync", classification: "later", sentence };
}

/** The next instant a next-sync clock appears or goes, so its row redraws on time. */
export function syncDeadline(nextSync: string | undefined, now: number): number | undefined {
  const at = nextSync === undefined ? Number.NaN : Date.parse(nextSync);
  if (!(at > now)) return undefined;
  return at - SYNC_WINDOW_MS > now ? at - SYNC_WINDOW_MS : at;
}

/** Sidebar marks share Today's flow: its tones, its counts and its gaps. */
export function statusRows(
  snapshot: ViewSnapshot | undefined,
  now: number,
): Readonly<Record<StatusPin, StatusRow>> {
  const strip = snapshot && selectStrip(snapshot);
  const cells = snapshot && flowCells(snapshot);
  return {
    "place:upstream": upstreamRow(snapshot, strip?.nextSync, now),
    "place:environment": strip
      ? environmentRow(cells?.environment, strip.environment)
      : { status: "environment", classification: "unread" },
    "place:engineering-system": snapshot
      ? templateRow(
          cells?.doors.find(({ id }) => id === "template"),
          snapshot.briefing.today?.fleet?.doors.find(({ id }) => id === "template")?.forks ?? [],
        )
      : { status: "template", classification: "unread" },
  };
}

export type StatusDot = "error" | "warning";

export const STATUS_DOT_LABEL: Readonly<Record<StatusDot, string>> = {
  error: "Something needs you now",
  warning: "Something is waiting",
};

/** One dot for what a hidden list holds: error over warning, and none when nothing is marked. */
export function statusDot(
  interrupts: number,
  tones: readonly StatusMark["tone"][],
): StatusDot | undefined {
  if (interrupts > 0 || tones.includes("error")) return "error";
  return tones.includes("warning") ? "warning" : undefined;
}
