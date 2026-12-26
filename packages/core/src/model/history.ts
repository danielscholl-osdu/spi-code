// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { HISTORY_DAYS } from "../config.js";
import type { PastIssueFact, PastPrFact } from "../facts.js";
import { classifyPr } from "./attribution.js";
import type { LinePr } from "./lines.js";

// A scheduled run that has not started this long after its slot counts as missed,
// and a scheduled run that starts within it answers that slot.
export const MISSED_AFTER_MS = 3 * 3_600_000;

// One local day of the history window; `end` stops at now for today.
export interface Day {
  key: string;
  start: number;
  end: number;
  // The next day's start; a DST day is 23 or 25 hours.
  stop: number;
}

function two(n: number): string {
  return String(n).padStart(2, "0");
}

export function windowDays(now: Date, n = HISTORY_DAYS): Day[] {
  const out: Day[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const stop = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i + 1).getTime();
    out.push({
      key: `${two(start.getMonth() + 1)}-${two(start.getDate())}`,
      start: start.getTime(),
      end: Math.min(stop, now.getTime()),
      stop,
    });
  }
  return out;
}

export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

// --- environment ---------------------------------------------------------

// A span the environment was held in maintenance; `to` is open while it still is.
export interface Hold {
  from: number;
  to?: number;
}

export interface HoldDay {
  day: Day;
  heldMs: number;
  // A lifecycle run that day was not read, so the hours are not known.
  unread: boolean;
}

export function holdDays(
  holds: readonly Hold[],
  unreadAt: readonly number[],
  days: readonly Day[],
  now: Date,
): HoldDay[] {
  return days.map((day) => ({
    day,
    heldMs: holds.reduce(
      (sum, h) =>
        sum + Math.max(0, Math.min(h.to ?? now.getTime(), day.end) - Math.max(h.from, day.start)),
      0,
    ),
    unread: unreadAt.some((t) => t >= day.start && t < day.stop),
  }));
}

// --- service lines -------------------------------------------------------

export type TrackState = "ok" | "waiting" | "failing" | "halted" | "none";

export interface TrackDay {
  day: Day;
  state: TrackState;
  why?: string;
}

export interface LineHistory {
  upstream: TrackDay[];
  template: TrackDay[];
}

const RANK: Readonly<Record<TrackState, number>> = Object.freeze({ none: 0, ok: 1, waiting: 2, failing: 3, halted: 4 });

interface Span {
  from: number;
  to: number;
  state: TrackState;
  why: string;
}

function openAt(span: Span, at: number): boolean {
  return span.from <= at && at < span.to;
}

function prSpans(past: readonly PastPrFact[], kinds: readonly string[], label: string): Span[] {
  return past.flatMap((p) => {
    const cls = classifyPr(p);
    if (!kinds.includes(cls)) return [];
    const end = p.mergedAt ?? p.closedAt;
    return [
      {
        from: Date.parse(p.createdAt),
        to: end ? Date.parse(end) : Number.POSITIVE_INFINITY,
        state: "waiting" as const,
        why: `${label} #${p.number} waits`,
      },
    ];
  });
}

// An open PR failing on a real failure reads amber from its first such failure.
function openPrSpans(open: readonly LinePr[], kinds: readonly string[], label: string): Span[] {
  return open.flatMap((p) => {
    if (!kinds.includes(p.prClass)) return [];
    const from = Date.parse(p.pr.createdAt);
    const real = p.failures.filter((f) => !f.hidden && f.cls !== "ENV" && f.cls !== "POLICY");
    const failedAt = real.length ? Math.min(...real.map((f) => Date.parse(f.at))) : undefined;
    const spans: Span[] = [
      {
        from,
        to: Number.POSITIVE_INFINITY,
        state: "waiting",
        why: `${label} #${p.pr.number} waits`,
      },
    ];
    if (failedAt !== undefined && Number.isFinite(failedAt))
      spans.push({
        from: Math.max(from, failedAt),
        to: Number.POSITIVE_INFINITY,
        state: "failing",
        why: `${label} #${p.pr.number} fails ${real[0]?.check ?? ""}`.trim(),
      });
    return spans;
  });
}

function issueSpans(
  issues: readonly { number: number; createdAt: string; closedAt?: string; labels: string[] }[],
): Span[] {
  return issues.flatMap((i) => {
    const halted = i.labels.includes("sync-failed");
    const blocked = ["conflict", "cascade-blocked", "cascade-failed"].some((l) =>
      i.labels.includes(l),
    );
    if (!halted && !blocked) return [];
    return [
      {
        from: Date.parse(i.createdAt),
        to: i.closedAt ? Date.parse(i.closedAt) : Number.POSITIVE_INFINITY,
        state: halted ? ("halted" as const) : ("failing" as const),
        why: halted ? `sync halted · issue #${i.number}` : `cascade blocked · issue #${i.number}`,
      },
    ];
  });
}

function trackDays(spans: readonly Span[], days: readonly Day[], seeded: number): TrackDay[] {
  return days.map((day) => {
    if (day.end <= seeded) return { day, state: "none" };
    // Today reads at now; an earlier day at its last moment.
    const at = day.end - 1;
    let state: TrackState = "ok";
    let why: string | undefined;
    for (const s of spans) {
      if (!openAt(s, at) || RANK[s.state] <= RANK[state]) continue;
      state = s.state;
      why = s.why;
    }
    return { day, state, ...(why ? { why } : {}) };
  });
}

// One fleet day: only forks that existed that day count toward it; unread when any fork's history is.
export interface FleetDay {
  day: Day;
  unread: boolean;
  forks: number;
  halted: number;
  failing: number;
  waiting: number;
}

export function fleetDays(tracks: readonly (readonly TrackDay[] | undefined)[]): FleetDay[] {
  const first = tracks.find((t) => t !== undefined);
  if (!first) return [];
  return first.map((d, i) => {
    const days = tracks.map((t) => t?.[i]);
    const count = (state: TrackState) => days.filter((x) => x?.state === state).length;
    return {
      day: d.day,
      unread: days.some((x) => x === undefined),
      forks: days.length - count("none"),
      halted: count("halted"),
      failing: count("failing"),
      waiting: count("waiting"),
    };
  });
}

export function lineHistory(input: {
  seeded?: string;
  past: readonly PastPrFact[];
  pastIssues: readonly PastIssueFact[];
  openPrs: readonly LinePr[];
  openIssues: readonly { number: number; createdAt: string; labels: string[] }[];
  templateDeliveryFailedAt?: string;
  days: readonly Day[];
}): LineHistory {
  const seeded = input.seeded ? Date.parse(`${input.seeded}T00:00:00Z`) : 0;
  const openNumbers = new Set(input.openPrs.map((p) => p.pr.number));
  const past = input.past.filter((p) => !openNumbers.has(p.number));
  const issues = [...input.pastIssues, ...input.openIssues];
  const upstream: Span[] = [
    ...prSpans(past, ["sync"], "sync PR"),
    ...prSpans(past, ["cascade"], "integration PR"),
    ...openPrSpans(input.openPrs, ["sync"], "sync PR"),
    ...openPrSpans(input.openPrs, ["cascade"], "integration PR"),
    ...issueSpans(issues),
  ];
  const template: Span[] = [
    ...prSpans(past, ["template"], "template-sync PR"),
    ...openPrSpans(input.openPrs, ["template"], "template-sync PR"),
  ];
  if (input.templateDeliveryFailedAt)
    template.push({
      from: Date.parse(input.templateDeliveryFailedAt),
      to: Number.POSITIVE_INFINITY,
      state: "halted",
      why: "Sync Template failed",
    });
  return {
    upstream: trackDays(upstream, input.days, seeded),
    template: trackDays(template, input.days, seeded),
  };
}
