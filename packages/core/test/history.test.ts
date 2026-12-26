// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { holdDays, lineHistory, median, windowDays } from "../src/model/history";
import { cadence, firesOn, nextFire, parseCron, toCrons } from "../src/model/schedule";
import "./utc";

const DAY = 86_400_000;

// bun test runs in UTC; a test that needs another zone switches and always switches back.
function inZone(zone: string, fn: () => void) {
  const was = process.env.TZ ?? "Etc/UTC";
  process.env.TZ = zone;
  try {
    fn();
  } finally {
    process.env.TZ = was;
  }
}

describe("schedules", () => {
  test("a weekday cron fires Monday to Friday", () => {
    const cron = parseCron("0 4 * * 1-5");
    if (!cron) throw new Error("parses");
    expect(firesOn(cron, Date.parse("2026-10-12T00:00:00Z"))).toBe(true);
    expect(firesOn(cron, Date.parse("2026-10-10T00:00:00Z"))).toBe(false);
  });

  test("the next run skips the weekend", () => {
    const next = nextFire(toCrons(["0 4 * * 1-5"]), new Date("2026-10-09T05:00:00Z"));
    expect(next).toBe(Date.parse("2026-10-12T04:00:00Z"));
  });

  test.each([
    ["America/Chicago", "2026-10-13T12:00:00Z", "0 4 * * 1-5", "Sun\u2013Thu 23:00"],
    ["America/Chicago", "2026-11-10T12:00:00Z", "0 4 * * 1-5", "Sun\u2013Thu 22:00"],
    ["America/Chicago", "2026-11-10T12:00:00Z", "0 8 * * *", "nightly 02:00"],
    ["America/Chicago", "2026-10-30T12:00:00Z", "0 8 * * *", "nightly 03:00"],
    ["America/Chicago", "2026-11-02T12:00:00Z", "0 8 * * *", "nightly 02:00"],
    ["America/Chicago", "2026-11-10T12:00:00Z", "15 20 * * 0", "Sun 14:15"],
    ["Asia/Kathmandu", "2026-11-10T12:00:00Z", "0 4 * * 1-5", "Mon\u2013Fri 09:45"],
    ["Asia/Kathmandu", "2026-11-10T12:00:00Z", "0 8 * * *", "daily 13:45"],
    ["Asia/Kathmandu", "2026-11-10T12:00:00Z", "15 20 * * 0", "Mon 02:00"],
  ])("in %s on %s, the cron %s reads %s", (zone, now, cron, text) => {
    expect(cadence(toCrons([cron]), new Date(now), zone)).toBe(text);
  });

  test("crons with no single time or with a day of month give no cadence", () => {
    const now = new Date("2026-11-10T12:00:00Z");
    expect(cadence([], now, "UTC")).toBeUndefined();
    expect(cadence(toCrons(["0 4,16 * * *"]), now, "UTC")).toBeUndefined();
    expect(cadence(toCrons(["0 4 1 * *"]), now, "UTC")).toBeUndefined();
  });

  test("a malformed cron is ignored, not guessed", () => {
    expect(parseCron("0 4 * *")).toBeUndefined();
    expect(parseCron("0 25 * * *")).toBeUndefined();
    expect(toCrons(["nonsense", "0 4 * * *"])).toHaveLength(1);
  });
});

describe("day history", () => {
  const now = new Date("2026-10-13T13:00:00Z");
  const days = windowDays(now, 3);

  test("the window is local days ending today, today cut at now", () => {
    expect(days.map((d) => d.key)).toEqual(["10-11", "10-12", "10-13"]);
    expect(days[2]?.end).toBe(now.getTime());
    const first = days[0];
    if (!first) throw new Error("fixture has a first day");
    expect(first.end).toBe(first.start + DAY);
  });

  test("the window's days are the zone's own", () => {
    inZone("America/Chicago", () => {
      const now = new Date("2026-10-13T12:00:00Z");
      const local = windowDays(now, 3);
      expect(local.map((d) => d.key)).toEqual(["10-11", "10-12", "10-13"]);
      expect(local[0]?.start).toBe(Date.parse("2026-10-11T05:00:00Z"));
    });
  });

  test("held hours are the holds' overlap with each day; an unread run marks its day", () => {
    const out = holdDays(
      [
        { from: Date.parse("2026-10-11T22:00:00Z"), to: Date.parse("2026-10-12T02:00:00Z") },
        { from: Date.parse("2026-10-13T11:00:00Z") },
      ],
      [Date.parse("2026-10-12T09:00:00Z")],
      days,
      now,
    );
    expect(out.map((d) => [d.heldMs / 3_600_000, d.unread])).toEqual([
      [2, false],
      [2, true],
      [2, false],
    ]);
  });

  test("a line's track is waiting while a gate PR is open and halted while a sync-failed issue is", () => {
    const h = lineHistory({
      seeded: "2026-10-11",
      past: [
        {
          number: 5,
          title: "Sync",
          url: "",
          head: "sync/upstream-1",
          base: "fork_upstream",
          createdAt: "2026-10-11T01:00:00Z",
          mergedAt: "2026-10-12T02:00:00Z",
        },
      ],
      pastIssues: [],
      openPrs: [],
      openIssues: [{ number: 7, createdAt: "2026-10-13T00:20:00Z", labels: ["sync-failed"] }],
      days,
    });
    expect(h.upstream.map((d) => d.state)).toEqual(["waiting", "ok", "halted"]);
    expect(h.template.map((d) => d.state)).toEqual(["ok", "ok", "ok"]);
    expect(h.upstream[0]?.why).toBe("sync PR #5 waits");
  });

  test("median of an even count is the mean of the middle two", () => {
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeUndefined();
  });
});
