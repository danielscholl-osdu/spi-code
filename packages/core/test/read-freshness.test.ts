// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import { SWEEP_MS } from "../src/config.js";
import { alertReads, mainRunsRead, readLately } from "../src/model/read-freshness.js";
import { readsPutOff } from "../src/upstream/source-read.js";

const now = new Date("2026-12-19T15:14:00.000Z");
const ago = (ms: number) => new Date(+now - ms).toISOString();

test.each<[string, (string | null | undefined)[], boolean]>([
  ["one read now", [ago(0)], true],
  ["one read two sweeps old", [ago(2 * SWEEP_MS)], true],
  ["one read a millisecond older", [ago(2 * SWEEP_MS + 1)], false],
  ["one read a millisecond ahead", [ago(-1)], false],
  ["an old read, then a recent one", [ago(3 * SWEEP_MS), ago(30_000)], true],
  ["a recent read, then one ahead", [ago(30_000), ago(-1_000)], false],
  ["a read ahead listed before a recent one", [ago(-1_000), ago(30_000)], false],
  ["a recent read beside one with no time", [null, "not a time", ago(30_000), undefined], true],
  ["no read with a time", [null, "not a time", undefined], false],
  ["no reads", [], false],
])("%s", (_name, reads, lately) => {
  expect(readLately(now, ...reads)).toBe(lately);
});

test("a one-minute read does not vouch for a later sweep's runs dated ahead of the clock", () => {
  const repo = "Azure/osdu-spi-crs-catalog";
  const readAt = ago(30_000);
  const row = { repo, slot: null, readAt, scheduledRun: "ended" as const, checksEnded: true };
  const facts = {
    runs: {},
    github: {},
    rolloutRead: { at: readAt, templateMain: null, forks: { [repo]: row } },
  };
  const swept = (observedAt: string) => ({
    runs: [
      {
        source: repo,
        object: "fork-runs",
        observedAt,
        completeness: { kind: "complete" as const },
      },
    ],
  });
  expect(mainRunsRead(repo, facts, now, swept(ago(60_000)))).toBe(true);
  expect(mainRunsRead(repo, facts, now, swept(ago(-1_000)))).toBe(false);
});

test("a whole Security failure includes a new repository even while the combined records still name the old fleet", () => {
  const read = (source: string, object: string) => ({
    source,
    object,
    observedAt: ago(0),
    completeness: { kind: "complete" as const },
  });
  const throttle = { failure: "secondary rate limit (HTTP 403)", retainedFrom: ago(SWEEP_MS) };
  const failed = { ...read("new", "dependabot alerts"), failure: "Service Unavailable (HTTP 503)" };
  const sources = {
    old: {
      dependabot: { read: read("old", "dependabot alerts") },
      code: { read: { ...read("old", "code scanning alerts"), ...throttle } },
    },
    new: {
      dependabot: { read: failed },
      code: { read: read("new", "code scanning alerts") },
    },
  };
  const combined = {
    ...read("old", "security"),
    failure: failed.failure,
    retainedFrom: ago(SWEEP_MS),
  };
  const marker = { ...read("security", "security"), failure: "Read deferred: budget" };
  for (const skipped of [[], [marker]]) {
    const records = alertReads(sources, [combined, ...skipped]);
    expect(readsPutOff(records)).toBe(false);
    expect(records).toContainEqual(failed);
    expect(records).toHaveLength(4 + skipped.length);
    if (skipped.length) expect(records).toContainEqual(marker);
  }
});
