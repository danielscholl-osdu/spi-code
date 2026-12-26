// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Tone } from "@spi-code/contracts";
import { expect, it } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { dropRunning, setRunning } from "../test-utils/environment.test-helper.js";
import { fixtureLoader } from "../test-utils/harness.js";
import { selectStrip } from "./strip.js";

const fixture = () => fixtureLoader(readFixture)("snapshot-1106.json");
type Body = ReturnType<typeof fixture>;
type SlotState = "empty" | "occupied" | "done" | "waiting" | "broken" | "unknown";

function environment(
  body: Body,
  fact: { tone: Tone; sub: string; figure?: string },
  hold?: string,
) {
  setRunning(body, fact);
  const lane = body.briefing.environment.lanes.find(({ id }) => id === "holds");
  if (lane && hold !== undefined)
    lane.events.push({
      id: "hold-open",
      start: "2026-11-04T15:00:00.000Z",
      state: "held",
      label: hold,
      detail: `in maintenance for ${hold} so far`,
    });
  return body;
}

function rollout(body: Body, slots: (service: string, index: number) => SlotState) {
  for (const place of body.briefing.places ?? []) {
    if (place.visual?.kind !== "rollout") continue;
    place.visual.slots = place.visual.slots.map((slot, index) => ({
      ...slot,
      state: slots(slot.service, index),
    }));
  }
  return body;
}

const current = (body: Body) => rollout(body, () => "done");

const cases: [string, (body: Body) => Body, "environment" | "template", string, number?][] = [
  ["ready environment", (b) => b, "environment", "fine"],
  [
    "maintenance",
    (b) => environment(b, { tone: "bad", sub: "held" }, "2 d"),
    "environment",
    "maintenance",
  ],
  [
    "refreshing",
    (b) => environment(b, { tone: "warn", sub: "refresh running · at deploy" }, "2 d"),
    "environment",
    "refreshing",
  ],
  ["current templates", current, "template", "fine"],
  [
    "pending templates",
    (b) => rollout(b, (_s, i) => (i < 3 ? "occupied" : "done")),
    "template",
    "pending",
    3,
  ],
  [
    "failed templates win over pending",
    (b) => rollout(b, (_s, i) => (i === 0 ? "broken" : i < 3 ? "waiting" : "done")),
    "template",
    "failed",
    1,
  ],
  [
    "templates count a done slot outside the fleet",
    (b) => {
      for (const place of b.briefing.places ?? [])
        if (place.visual?.kind === "rollout")
          place.visual.slots.push({ service: "retired", state: "done", text: "retired done" });
      return b;
    },
    "template",
    "fine",
  ],
  [
    "templates count an empty slot outside the fleet",
    (b) => {
      for (const place of b.briefing.places ?? [])
        if (place.visual?.kind === "rollout")
          place.visual.slots.push({ service: "retired", state: "empty", text: "retired empty" });
      return b;
    },
    "template",
    "pending",
    1,
  ],
  [
    "unread environment figure",
    (b) => environment(b, { tone: "ok", sub: "deployable", figure: "?" }),
    "environment",
    "unread",
  ],
  [
    "empty environment figure",
    (b) => environment(b, { tone: "ok", sub: "deployable", figure: "" }),
    "environment",
    "unread",
  ],
  [
    "unknown environment",
    (b) => environment(b, { tone: "neutral", sub: "deployability unread" }),
    "environment",
    "unread",
  ],
  [
    "missing environment",
    (b) => {
      return dropRunning(b);
    },
    "environment",
    "unread",
  ],
  [
    "unknown rollout slot",
    (b) => rollout(b, (_s, i) => (i === 0 ? "unknown" : "done")),
    "template",
    "unread",
  ],
  [
    "missing rollout",
    (b) => {
      b.briefing.places = b.briefing.places?.filter((p) => p.place !== "engineering");
      return b;
    },
    "template",
    "unread",
  ],
  [
    "empty rollout",
    (b) => {
      for (const p of b.briefing.places ?? [])
        if (p.visual?.kind === "rollout") p.visual.slots = [];
      return b;
    },
    "template",
    "unread",
  ],
  [
    "missing rollout slot",
    (b) => {
      for (const p of b.briefing.places ?? [])
        if (p.visual?.kind === "rollout") p.visual.slots.pop();
      return b;
    },
    "template",
    "unread",
  ],
  [
    "templates without a fleet",
    (b) => {
      b.stations = [];
      return b;
    },
    "template",
    "unread",
  ],
];

it.each(cases)("classifies %s from the snapshot", (_name, change, field, classification, count) => {
  const fields = selectStrip(change(current(fixture())));
  expect(fields[field].classification).toBe(classification);
  expect(fields[field].count).toBe(count);
});

it.each([
  ["snapshot-1106.json", "pending", 13],
  ["snapshot-1106-unread.json", "pending", 8],
  ["snapshot-1106-unverified.json", "failed", 1],
] as const)(
  "classifies template counts and names every service not done on the recorded %s sweep",
  (name, classification, count) => {
    const snapshot = fixtureLoader(readFixture)(name);
    const field = selectStrip(snapshot).template;
    expect(field.classification).toBe(classification);
    expect(field.count).toBe(count);
    const visual = snapshot.briefing.places?.find(({ place }) => place === "engineering")?.visual;
    if (visual?.kind !== "rollout") throw new Error("Missing recorded rollout");
    const fleet = snapshot.stations.map(({ service }) => service);
    const slotted = new Set(visual.slots.map(({ service }) => service));
    const owed = [
      ...visual.slots.filter(({ state }) => state !== "done").map(({ service }) => service),
      ...fleet.filter((service) => !slotted.has(service)),
    ];
    const named = new Set(field.label.match(/[\w-]+/g)?.filter((word) => fleet.includes(word)));
    expect([...named].sort()).toEqual([...new Set(owed)].sort());
  },
);

it.each([
  [undefined, /for 2 d, and nothing is running to clear it\.$/],
  [true, /for 2 d; its resets were not read\.$/],
] as const)("claims nothing is running only when the resets were read (%s)", (unread, label) => {
  const body = environment(fixture(), { tone: "bad", sub: "held", figure: "v0.35.3" }, "2 d");
  const fleet = body.briefing.today?.fleet;
  if (!fleet) throw new Error("the recorded morning has its fleet");
  if (unread) fleet.environment.resetsNotRead = unread;
  const strip = selectStrip(body).environment;
  expect(strip.classification).toBe("maintenance");
  expect(strip.label).toMatch(label);
});
