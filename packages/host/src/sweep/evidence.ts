// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  AREAS,
  type AreaName,
  type CollectorCache,
  DEFERRED_READ,
  envelopeOf,
  GITLAB_EVERY_MS,
  type ReadRecord,
  SECURITY_EVERY_MS,
  type SweepState,
} from "@spi-code/core";
import type { WatchInput } from "../watch/project.js";

type Evidence = Pick<WatchInput, "reads" | "envelopeReads" | "intervals" | "readIntervals">;

/** The record that says the budget or a throttle put a source off, and what it still shows. */
export function deferral(
  { budget }: Pick<CollectorCache, "budget">,
  source: AreaName | "releases",
  records: readonly ReadRecord[],
  now: Date,
): ReadRecord[] {
  const deferred = budget.deferred.find(({ area }) => area === source);
  if (!deferred) return [];
  const { observedAt: retainedFrom } = envelopeOf(records, { intervalMs: 0, now: now.getTime() });
  return [
    {
      source,
      object: source,
      observedAt: now.toISOString(),
      completeness: { kind: "complete" },
      failure: `${DEFERRED_READ}${deferred.reason}`,
      ...(retainedFrom === undefined ? {} : { retainedFrom }),
    },
  ];
}

/** Source observation times stay intact; only envelope evidence can confirm an immutable cache hit. */
export function sweepEvidence(
  { facts, cache, reads }: SweepState<CollectorCache>,
  intervalMs: number,
  now: Date,
): Evidence {
  const intervals = {
    upstream: GITLAB_EVERY_MS,
    radar: GITLAB_EVERY_MS,
    security: SECURITY_EVERY_MS,
  };
  const current = (area: AreaName) => {
    const measured = facts[area];
    return (
      facts.sweep !== undefined &&
      measured.at !== undefined &&
      Date.parse(measured.at) >= Date.parse(facts.sweep.at) &&
      measured.error === undefined &&
      !reads[area]?.some((record) => record.failure !== undefined)
    );
  };
  const key = (record: Pick<ReadRecord, "source" | "object" | "observedAt">) =>
    JSON.stringify([record.source, record.object, record.observedAt]);
  const jobs = [...Object.values(cache.details), ...Object.values(cache.lifecycle.runJobs)].flatMap(
    (entry) => entry.reads,
  );
  const immutable: Partial<Record<AreaName, Set<string>>> = {
    runs: new Set(jobs.map(key)),
    lifecycle: new Set(
      [...jobs, ...Object.values(cache.lifecycle.files).flatMap((entry) => entry.reads)].map(key),
    ),
    details: new Set(
      Object.values(cache.details)
        .flatMap((entry) => entry.reads)
        .map(key),
    ),
    template: new Set(Object.values(cache.template).map((entry) => key(entry.record))),
  };
  const readIntervals = new Map<ReadRecord, number>();
  const envelopeReads = { ...reads };
  const sourceReads = { ...reads };
  const github = envelopeOf(reads.github ?? [], { intervalMs, now: now.getTime() }).observedAt;
  for (const area of AREAS) {
    const records = reads[area] ?? [];
    const at = facts[area].at;
    // Template and detail keys come from GitHub reads, so they are confirmed no later than those.
    const confirmedAt =
      !current(area) || at === undefined
        ? undefined
        : !(area === "template" || area === "details") || current("github")
          ? at
          : github === undefined
            ? undefined
            : new Date(Math.min(Date.parse(at), Date.parse(github))).toISOString();
    envelopeReads[area] = records.map((record) => {
      if (area === "fleet" && record.object === "actions/variables") {
        readIntervals.set(record, GITLAB_EVERY_MS);
      }
      return confirmedAt !== undefined &&
        Date.parse(confirmedAt) > Date.parse(record.observedAt) &&
        record.failure === undefined &&
        record.retainedFrom === undefined &&
        record.completeness.kind === "complete" &&
        immutable[area]?.has(key(record))
        ? { ...record, observedAt: confirmedAt }
        : record;
    });
    const skipped = deferral(cache, area, records, now);
    if (skipped.length > 0) sourceReads[area] = envelopeReads[area] = [...records, ...skipped];
  }
  return { reads: sourceReads, envelopeReads, intervals, readIntervals };
}
