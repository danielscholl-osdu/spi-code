// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import { SWEEP_MS } from "../src/config.js";
import { mainRunsRead, readLately } from "../src/model/read-freshness.js";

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
