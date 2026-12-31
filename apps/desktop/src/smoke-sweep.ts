// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import {
  type SweepProgress,
  SweepProgressSchema,
  type SweepSourceProgress,
  SweepStatusSchema,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";

interface ScheduledSweep {
  sweep: string;
  startedAt: string;
  endedAt: string | null;
  requested: boolean;
  sources: (SweepSourceProgress & { retainedAt?: string })[];
}

export function smokeScheduledSweep(
  snapshot: ViewSnapshot,
  state: "idle" | "healthy" | "sweeping" | "saved-failure" | "not-ready",
) {
  const saved = state === "saved-failure";
  const sweeping = state === "sweeping";
  const idleStart = new Date(Date.parse(snapshot.sweptAt) - 72_000).toISOString();
  const idle: ScheduledSweep = {
    sweep: state === "healthy" ? "smoke-scheduled-healthy" : "smoke-scheduled-idle",
    startedAt: idleStart,
    endedAt: snapshot.sweptAt,
    requested: false,
    sources: smokeSweepProgress().running.sources.map(({ source }) =>
      source === "radar" && state !== "healthy"
        ? {
            source,
            state: "failed",
            startedAt: idleStart,
            endedAt: snapshot.sweptAt,
            code: "timeout",
            reason: "GitLab did not answer in time.",
            retainedAt: "2026-11-06T13:31:37.502Z",
          }
        : source === "upstream"
          ? {
              source,
              state: "skipped",
              endedAt: snapshot.sweptAt,
              code: "cadence",
              reason: "Not due this sweep.",
              retainedAt: "2026-11-06T13:42:00.000Z",
            }
          : {
              source,
              state: "read",
              startedAt: idleStart,
              endedAt: snapshot.sweptAt,
            },
    ),
  };
  const savedStart = "2026-11-06T15:02:48.000Z";
  const savedEnd = "2026-11-06T15:04:00.000Z";
  const last: ScheduledSweep = saved
    ? {
        sweep: "smoke-scheduled-saved-failure",
        startedAt: savedStart,
        endedAt: savedEnd,
        requested: true,
        sources: idle.sources.map((source) =>
          source.state === "failed"
            ? { ...source, startedAt: savedStart, endedAt: savedEnd }
            : { source: source.source, state: "read", startedAt: savedStart, endedAt: savedEnd },
        ),
      }
    : idle;
  const liveStart = "2026-11-06T14:07:00.000Z";
  const settledAt = "2026-11-06T14:07:30.000Z";
  const current: ScheduledSweep = sweeping
    ? {
        sweep: "smoke-scheduled-sweeping",
        startedAt: liveStart,
        endedAt: null,
        requested: false,
        sources: idle.sources.map(({ source }, index) =>
          index < 4
            ? {
                source,
                state: "read",
                startedAt: liveStart,
                endedAt: settledAt,
              }
            : index === 4
              ? { source, state: "reading", startedAt: settledAt }
              : { source, state: "waiting" },
        ),
      }
    : last;
  const asProgress = (sweep: ScheduledSweep) =>
    SweepProgressSchema.parse({
      sweep: sweep.sweep,
      startedAt: sweep.startedAt,
      first: false,
      usualMs: 72_000,
      outcome: sweep.endedAt === null ? "running" : "committed",
      nextAttemptAt: null,
      sources: sweep.sources.map(({ retainedAt: _, ...source }) => source),
    });
  const completed = asProgress(last);
  const progress = current === last ? completed : asProgress(current);
  const endedAt = last.endedAt;
  assert(endedAt, "The snapshot needs a committed sweep");
  const envelope = (source: string) => {
    const read = last.sources.find((entry) => entry.source === source);
    assert(read, `Missing scheduled source: ${source}`);
    assert(["read", "failed", "skipped"].includes(read.state), `Unsettled snapshot: ${source}`);
    const observedAt = read.state === "read" ? read.endedAt : read.retainedAt;
    assert(observedAt, `Missing scheduled observation: ${source}`);
    return {
      source,
      state: read.state === "failed" ? ("failed" as const) : ("fresh" as const),
      observedAt,
      completeness: { kind: "complete" as const },
      inferred: false,
    };
  };
  const reads = last.sources.map((source) => {
    const read = envelope(source.source);
    return {
      source: source.source,
      object: source.source,
      observedAt: source.state === "failed" ? endedAt : read.observedAt,
      completeness: read.completeness,
      inferred: false,
      ...(source.state === "failed"
        ? { failure: source.reason, retainedFrom: read.observedAt }
        : {}),
    };
  });
  return {
    now: Date.parse(
      saved ? endedAt : sweeping ? "2026-11-06T14:08:00.000Z" : "2026-11-06T14:04:00.000Z",
    ),
    snapshot: ViewSnapshotSchema.parse({
      ...snapshot,
      sweptAt: endedAt,
      reads,
      areas: snapshot.areas.map(({ area }) => ({ area, envelope: envelope(area) })),
      provenance: snapshot.provenance.map((entry) =>
        entry.envelope
          ? {
              ...entry,
              envelope: envelope(entry.envelope.source),
            }
          : entry,
      ),
    }),
    completed,
    progress,
    status: SweepStatusSchema.parse({
      remaining: 4865,
      floor: 100,
      resetAt: "2026-11-06T15:36:00.000Z",
      deferredAreas: [],
      nextSweepAt: sweeping
        ? null
        : saved
          ? "2026-11-06T15:09:00.000Z"
          : "2026-11-06T14:07:00.000Z",
      schedule: {
        sweepMs: 300_000,
        gitlabMs: 1_800_000,
        securityMs: 1_800_000,
        releasesMs: 3_600_000,
      },
      lastSweep: {
        sweep: last.sweep,
        startedAt: last.startedAt,
        endedAt,
        outcome: "committed",
        requested: last.requested,
      },
      forceCooldownUntil: null,
    }),
  };
}

export function smokeSweepProgress() {
  const start = Date.parse("2026-11-06T15:02:00.000Z");
  const after = (seconds: number) => new Date(start + seconds * 1000).toISOString();
  const read = (source: string, from: number, took: number) => ({
    source,
    state: "read" as const,
    startedAt: after(from),
    endedAt: after(from + took),
  });
  const running = SweepProgressSchema.parse({
    sweep: "smoke-first-sweep",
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
        incomplete: { count: 0, total: 24, failed: 3 },
        failure: "Reads failed for 3 services: unit, crs-catalog, crs-conversion.",
      },
      {
        source: "details",
        state: "deferred",
        startedAt: after(117),
        endedAt: after(117),
        code: "budget",
        reason: "GitHub budget is low.",
        resumeAt: "2026-11-06T15:10:00.000Z",
      },
      {
        source: "upstream",
        state: "failed",
        startedAt: after(117),
        endedAt: after(118),
        code: "signin",
        reason: "GitLab refused a read. Check your glab sign-in in Settings.",
      },
      { source: "radar", state: "reading", startedAt: after(118) },
      { source: "security", state: "waiting" },
      { source: "releases", state: "waiting" },
    ],
  });
  const committed = SweepProgressSchema.parse({
    ...running,
    outcome: "committed",
    sources: running.sources.map((source) =>
      source.state === "reading" || source.state === "waiting"
        ? read(source.source, 118, 2)
        : source,
    ),
  });
  const stopped = SweepProgressSchema.parse({
    ...running,
    outcome: "failed",
    code: "timeout",
    failure: "GitHub did not answer in time.",
    source: "runs",
    nextAttemptAt: "2026-11-06T15:07:00.000Z",
    sources: running.sources.map((source, index) =>
      index < 3
        ? source
        : index === 3
          ? { source: source.source, state: "reading", startedAt: after(43) }
          : { source: source.source, state: "waiting" },
    ),
  });
  return {
    running,
    committed,
    stopped,
    stoppedSaving: SweepProgressSchema.parse({
      ...committed,
      outcome: "failed",
      code: "save",
      failure: "The disk is full.",
      nextAttemptAt: null,
    }),
    throttled: SweepProgressSchema.parse({
      ...running,
      sources: running.sources.map((source) =>
        source.source === "radar"
          ? { source: "radar", state: "waiting" }
          : source.source === "security"
            ? {
                source: "security",
                state: "throttled",
                startedAt: after(118),
                code: "throttled",
                reason: "GitHub asked SPI Code to slow down.",
                resumeAt: "2026-11-06T15:10:00.000Z",
              }
            : source,
      ),
    }),
    refresh: SweepProgressSchema.parse({
      ...running,
      sweep: "smoke-refresh",
      first: false,
      startedAt: after(80),
      sources: running.sources.map((source, index) =>
        index < 4
          ? read(source.source, 80 + index * 9, 9)
          : index === 4
            ? { source: source.source, state: "reading", startedAt: after(116) }
            : { source: source.source, state: "waiting" },
      ),
    }),
  } satisfies Record<string, SweepProgress>;
}
