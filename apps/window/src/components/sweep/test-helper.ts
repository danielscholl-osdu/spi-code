// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  PROTOCOL_VERSION,
  type SweepProgress,
  SweepProgressSchema,
  type SweepStatus,
} from "@spi-code/contracts";
import { hostMessage } from "../../test-utils/harness.js";

export const SWEEP_START = Date.parse("2026-11-09T08:00:00Z");

/** An instant `seconds` after the sweep started. */
export const after = (seconds: number) => new Date(SWEEP_START + seconds * 1000).toISOString();

export const sweepEvent = (type: string, payload: unknown, id = "host", kind = "event") =>
  hostMessage({
    version: PROTOCOL_VERSION,
    id,
    kind,
    type,
    payload,
  });

export function sweepStatus(overrides: Partial<SweepStatus> = {}): SweepStatus {
  return {
    remaining: 4865,
    resetAt: after(3600),
    deferredAreas: [],
    nextSweepAt: after(430),
    schedule: {
      sweepMs: 300_000,
      gitlabMs: 1_800_000,
      securityMs: 1_800_000,
      releasesMs: 3_600_000,
    },
    lastSweep: null,
    forceCooldownUntil: null,
    ...overrides,
  };
}

export function savedSweep(): SweepProgress {
  return midSweep({
    first: false,
    outcome: "committed",
    sources: midSweep().sources.map(({ source }) => ({
      source,
      state: "read",
      startedAt: after(0),
      endedAt: after(120),
    })),
  });
}

const read = (source: string, from: number, took: number) => ({
  source,
  state: "read" as const,
  startedAt: after(from),
  endedAt: after(from + took),
});

/** The layout page's mid-sweep frame: nine of twelve settled, one partly failed, one failed on sign-in. */
export function midSweep(overrides: Partial<SweepProgress> = {}): SweepProgress {
  return SweepProgressSchema.parse({
    sweep: "sweep-1",
    startedAt: after(0),
    first: true,
    usualMs: null,
    outcome: "running",
    nextAttemptAt: null,
    sources: [
      read("auth", 0, 3),
      read("fleet", 3, 9),
      read("github", 12, 31),
      {
        source: "runs",
        state: "cut",
        startedAt: after(43),
        endedAt: after(95),
        code: "limit",
        reason: "Run list page limit or short read: 60 of 100 runs read.",
        cutKind: "run-list",
        incomplete: { count: 6, total: 13 },
      },
      read("approvals", 95, 4),
      read("lifecycle", 99, 12),
      {
        source: "template",
        state: "cut",
        startedAt: after(111),
        endedAt: after(117),
        incomplete: { count: 0, total: 24, failed: 2 },
        failure: "Reads failed for 2 services: unit, crs-catalog.",
      },
      {
        source: "details",
        state: "deferred",
        startedAt: after(117),
        endedAt: after(117),
        code: "budget",
        reason: "GitHub budget is low.",
        resumeAt: "2026-11-09T09:10:00Z",
      },
      {
        source: "upstream",
        state: "failed",
        startedAt: after(117),
        endedAt: after(118),
        code: "signin",
        reason: "GitLab refused a read. Check your glab sign-in in Settings.",
      },
      { source: "radar", state: "reading", startedAt: after(116) },
      { source: "security", state: "waiting" },
      { source: "releases", state: "waiting" },
    ],
    ...overrides,
  });
}

export type HostSweepFeed = {
  latest: SweepProgress | undefined;
  begin(first: boolean, usualMs: number | null): void;
  report(event: unknown): void;
  finish(outcome: "committed" | "failed" | "cancelled", nextAt: string | null): void;
};
type FeedModule = {
  SweepProgressFeed: new (options: {
    now: () => number;
    timers: { after(ms: number, callback: () => void): () => void };
    onError: (error: unknown) => void;
  }) => HostSweepFeed;
};
// The window has no dependency on the host; these tests drive its real feed by path.
const load = <T>(path: string) => import(/* @vite-ignore */ path) as Promise<T>;

/** The host's own feed for a sweep that began at `now`. */
export async function hostSweepFeed(now: string, first = false): Promise<HostSweepFeed> {
  const { SweepProgressFeed } = await load<FeedModule>(
    "../../../../../packages/host/src/sweep/progress.js",
  );
  const feed = new SweepProgressFeed({
    now: () => Date.parse(now),
    timers: { after: () => () => {} },
    onError: (error) => {
      throw error;
    },
  });
  feed.begin(first, 60_000);
  return feed;
}
