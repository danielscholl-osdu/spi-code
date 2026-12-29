// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { describe, expect, it } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { fixtureLoader } from "../../test-utils/harness.js";
import { activityView, holdLabels } from "./activity.js";
import { openHold } from "./hold.js";

const loadFixture = fixtureLoader(readFixture);
type Event = ViewSnapshot["briefing"]["environment"]["lanes"][number]["events"][number];

function withHolds(...events: Event[]) {
  const body = loadFixture("snapshot-1106.json");
  const lane = body.briefing.environment.lanes.find(({ id }) => id === "holds");
  if (!lane) throw new Error("fixture has no Held lane");
  lane.events = events;
  return body;
}

const closed: Event = {
  id: "1",
  start: "2026-11-05T04:07:05.000Z",
  end: "2026-11-05T04:20:16.000Z",
  state: "held",
  label: "13 min",
  detail: "in maintenance for 13 min",
};
const open: Event = {
  id: "2",
  start: "2026-11-04T15:00:00.000Z",
  state: "held",
  label: "2 d 13 h",
  detail: "in maintenance for 2 d 13 h so far",
  inspect: "maintenance:stack",
};

it("finds nothing when every hold in the Held lane has ended", () => {
  expect(openHold(loadFixture("snapshot-1106.json"))).toBeUndefined();
  expect(openHold(withHolds(closed))).toBeUndefined();
  expect(openHold(withHolds())).toBeUndefined();
});

it("finds nothing when the snapshot has no Held lane", () => {
  const body = withHolds(open);
  body.briefing.environment.lanes = body.briefing.environment.lanes.filter(
    ({ id }) => id !== "holds",
  );
  expect(openHold(body)).toBeUndefined();
});

it("gives the open hold's label, start and inspect id", () => {
  expect(openHold(withHolds(closed, open))).toEqual({
    label: "2 d 13 h",
    start: "2026-11-04T15:00:00.000Z",
    inspect: "maintenance:stack",
  });
  const { inspect: _inspect, ...bare } = open;
  expect(openHold(withHolds(bare))).toEqual({
    label: "2 d 13 h",
    start: "2026-11-04T15:00:00.000Z",
  });
});

it("gives no length when core could not word one", () => {
  expect(openHold(withHolds({ ...open, label: "?" }))).toEqual({
    start: open.start,
    inspect: open.inspect,
  });
});

it("ignores an open event that is not a hold", () => {
  expect(openHold(withHolds({ ...open, state: "running" }))).toBeUndefined();
});

describe("a hold's length beside its band", () => {
  const to = Date.parse("2026-12-29T21:38:00.000Z");
  const at = (hoursAgo: number) => new Date(to - hoursAgo * 3_600_000).toISOString();
  const hold = (id: string, start: number, end: number, label: string): Event => ({
    id,
    start: at(start),
    end: at(end),
    state: "held",
    label,
    detail: "",
  });
  const labels = (
    holds: Event[],
    segments: { kind: "idle"; start: number; end: number }[],
    hours = 24,
  ) => {
    const body = withHolds(...holds);
    const env = body.briefing.environment;
    if (!env.activity) throw new Error("fixture has no Activity");
    env.to = at(0);
    env.activity.segments = segments.map(({ kind, start, end }) => ({
      kind,
      start: at(start),
      end: at(end),
      title: "",
      forks: [],
    })) as unknown as typeof env.activity.segments;
    const range = { from: to - hours * 3_600_000, to, week: hours > 24 };
    const view = activityView(env, range.from, range.to);
    if (!view) throw new Error("fixture has no Activity view");
    return Object.fromEntries(holdLabels(view, range));
  };

  it.each([
    [
      "a short hold between two long idle gaps says nothing",
      [hold("a", 17.43, 17.33, "6 min")],
      [
        { kind: "idle", start: 20.65, end: 17.43 },
        { kind: "idle", start: 17.33, end: 13.53 },
      ],
      24,
      {},
    ],
    [
      "one before a wide idle gap keeps its length after the band",
      [hold("a", 17.43, 17.33, "6 min")],
      [{ kind: "idle", start: 17.33, end: 8 }],
      24,
      { a: "after" },
    ],
    [
      "one that ended an hour ago keeps it",
      [hold("a", 2.13, 1.28, "51 min")],
      [],
      24,
      { a: "after" },
    ],
    ["a hold wide enough holds it", [hold("a", 10, 4, "6 h")], [], 24, { a: "inside" }],
    ["one at now says it before the band", [hold("a", 0.2, 0, "12 min")], [], 24, { a: "before" }],
    [
      "of two close holds the later one gives way",
      [hold("a", 10, 9.9, "6 min"), hold("b", 9.6, 9.5, "6 min")],
      [],
      24,
      { a: "after" },
    ],
  ] as const)("%s", (_, holds, segments, hours, expected) => {
    expect(labels([...holds], [...segments], hours)).toEqual(expected);
  });
});
