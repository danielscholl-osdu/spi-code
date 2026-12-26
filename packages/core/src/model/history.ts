// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { HISTORY_DAYS } from "../config.js";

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
