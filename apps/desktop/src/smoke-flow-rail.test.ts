// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import {
  FLOW_BOXES,
  type FlowBoxes,
  flowBoxFaults,
  flowContentFaults,
  mainArrowFaults,
  painted,
  type RailBox,
  type RailProbe,
  railFaults,
} from "./smoke-flow-rail.js";

const box = (left: number, top: number, right: number, bottom: number): RailBox => ({
  left,
  top,
  right,
  bottom,
});

it("names exactly nine flow boxes", () => {
  expect(FLOW_BOXES).toEqual([
    "upstream",
    "sync",
    "integration",
    "template",
    "release",
    "dependabot",
    "other",
    "main",
    "environment",
  ]);
});

const stationsEnd = box(481, 126, 492, 138);
const doorsEnd = box(481, 197, 492, 209);
const sep = box(248, 276, 263, 288);
const drop = box(41, 235, 49, 251);

/** The narrowest-centre board as measured: three stations, four doors, the rail, its turn and ↓. */
const restacked: RailProbe = {
  flow: box(16, 100, 504, 311),
  sideways: { flow: 0, centre: 0 },
  stations: {
    cells: [box(7, 104, 160, 160), box(170, 104, 320, 160), box(330, 104, 479, 160)],
    arrows: [box(162, 126, 172, 138), box(322, 126, 332, 138), stationsEnd],
  },
  doors: {
    cells: [
      box(7, 180, 118, 226),
      box(122, 180, 233, 226),
      box(237, 180, 348, 226),
      box(352, 180, 479, 226),
    ],
    arrows: [doorsEnd],
  },
  rail: box(492.5, 122, 494, 230),
  turn: box(47, 230, 494, 239),
  main: box(17, 254, 245, 310),
  environment: box(263, 254, 503, 310),
  right: [box(162, 126, 172, 138), box(322, 126, 332, 138), stationsEnd, doorsEnd, sep],
  down: [drop],
};

it("passes the flow restacked onto a rail that lands on Main", () => {
  expect(railFaults(restacked)).toEqual([]);
});

const boxes = Object.fromEntries(
  FLOW_BOXES.map((id, at) => [id, box(at * 60, 0, at * 60 + 48, 50)]),
) as FlowBoxes;

it("requires every named box in clean and busy before comparing stable sizes", () => {
  expect(flowBoxFaults(boxes, boxes)).toEqual([]);
  const broken = { ...boxes, main: null };
  expect(flowBoxFaults(boxes, broken)).toEqual(["busy is missing the main box"]);
  expect(flowBoxFaults(boxes, { ...boxes, main: box(420, 0, 476, 50) })).toEqual([
    "main changes from 420,0-468,50 to 420,0-476,50",
  ]);
});

it("requires a visible label, value and tile inside every named box", () => {
  const probe: Parameters<typeof flowContentFaults>[0] = {
    upstream: null,
    sync: null,
    integration: null,
    template: null,
    release: null,
    dependabot: null,
    other: null,
    main: null,
    environment: null,
  };
  for (const [at, id] of FLOW_BOXES.entries())
    probe[id] = {
      box: box(at * 120, 0, at * 120 + 100, 50),
      label: box(at * 120 + 10, 5, at * 120 + 90, 20),
      value: box(at * 120 + 10, 25, at * 120 + 90, 45),
      tile: box(at * 120, 10, at * 120 + 10, 20),
      sub: null,
      more: null,
      gap: null,
      present: [],
    };
  const main = probe.main;
  if (!main) throw new Error("probe has Main");
  expect(flowContentFaults(probe)).toEqual([]);
  expect(
    flowContentFaults({
      ...probe,
      main: { ...main, value: box(850, 25, 948, 45) },
    }),
  ).toEqual(["main's value at 850,25-948,45 is outside 840,0-940,50"]);
  expect(flowContentFaults({ ...probe, main: null })).toEqual(["missing the main cell"]);
  expect(
    flowContentFaults({
      ...probe,
      main: { ...main, label: box(850, 5, 930, 20), value: null },
    }),
  ).toEqual(["main hides its value"]);
  expect(
    flowContentFaults({
      ...probe,
      main: { ...main, overflow: ["value"] },
    }),
  ).toEqual(["main's value overflows its box"]);
  expect(
    flowContentFaults({
      ...probe,
      main: {
        ...main,
        sub: box(850, 46, 930, 60),
        more: null,
        present: ["sub", "more"],
      },
    }),
  ).toEqual(["main's sub at 850,46-930,60 is outside 840,0-940,50", "main hides its more"]);
});

it.each<[string, Partial<RailProbe>, string]>([
  [
    "two columns with no rail",
    {
      rail: null,
      turn: null,
      down: [],
      stations: { ...restacked.stations, arrows: restacked.stations.arrows.slice(0, 2) },
      doors: { ...restacked.doors, arrows: [] },
    },
    "no rail is drawn",
  ],
  ["sideways scroll", { sideways: { flow: 12, centre: 0 } }, "the flow scrolls 12px sideways"],
  ["a ↓ per lane", { down: [drop, box(470, 235, 478, 251)] }, "2 ↓ in the flow, not one"],
  [
    "a ↓ beside Main",
    { down: [box(300, 235, 308, 251)] },
    "the ↓ at 300,235-308,251 does not land on Main at 17,254-245,310",
  ],
  [
    "a ↓ under a door",
    { down: [box(41, 214, 49, 251)] },
    "the ↓ at 41,214-49,251 starts above the doors' bottom 226",
  ],
  [
    "a doors lane with no end",
    { doors: { ...restacked.doors, arrows: [] } },
    "the doors lane ends in 0 → at its right end",
  ],
  [
    "a lane end short of the rail",
    { doors: { ...restacked.doors, arrows: [box(481, 197, 485, 209)] } },
    "the doors lane's → at 481,197-485,209 does not reach the rail",
  ],
  [
    "no → from Main",
    { right: restacked.right.slice(0, 4) },
    "0 → from Main to Environment, not one",
  ],
  [
    "a → stopping short of Environment",
    { right: [...restacked.right.slice(0, 4), box(248, 276, 260, 288)] },
    "the → at 248,276-260,288 does not stop at Environment's border 263",
  ],
  [
    "an arrow on a door",
    { right: [...restacked.right, box(200, 197, 210, 209)] },
    "an arrow at 200,197-210,209 lies under the door at 122,180-233,226",
  ],
  [
    "a turn apart from the rail",
    { turn: box(47, 230, 470, 239) },
    "the turn at 47,230-470,239 does not meet the rail at 493,122-494,230",
  ],
  [
    "a rail running on past the turn",
    { rail: box(492.5, 122, 494, 258) },
    "the turn at 47,230-494,239 does not meet the rail at 493,122-494,258",
  ],
  [
    "a ↓ that stops short of Main",
    { down: [box(41, 228, 49, 236)] },
    "the ↓ at 41,228-49,236 does not land on Main at 17,254-245,310",
  ],
  [
    "Environment below the → from Main",
    { environment: box(263, 314, 503, 370) },
    "the → at 248,276-263,288 is not level with Main at 17,254-245,310 and Environment at 263,314-503,370",
  ],
])("faults %s", (_, change, fault) => {
  expect(railFaults({ ...restacked, ...change })).toContain(fault);
});

it("checks the Main arrow independently of a folded rail", () => {
  expect(
    mainArrowFaults({
      main: restacked.main,
      environment: restacked.environment,
      right: restacked.right,
    }),
  ).toEqual([]);
});

const element = (
  styles: { visibility?: string; opacity?: string },
  parentElement: Parameters<typeof painted>[0] = null,
): NonNullable<Parameters<typeof painted>[0]> => {
  const self: NonNullable<Parameters<typeof painted>[0]> = {
    getClientRects: () => ({ length: 1 }),
    getBoundingClientRect: () => ({ width: 10 }),
    parentElement,
    ownerDocument: {
      defaultView: {
        getComputedStyle: (node) =>
          node === self
            ? { visibility: styles.visibility ?? "visible", opacity: styles.opacity ?? "1" }
            : (node.ownerDocument.defaultView?.getComputedStyle(node) ?? {
                visibility: "visible",
                opacity: "1",
              }),
      },
    },
  };
  return self;
};

it.each<[string, Parameters<typeof painted>[0], boolean]>([
  ["a drawn arrow", element({}), true],
  ["an arrow hidden by visibility", element({ visibility: "hidden" }), false],
  ["an arrow inside a transparent lane", element({}, element({ opacity: "0" })), false],
])("judges whether %s is painted", (_, arrow, drawn) => {
  expect(painted(arrow)).toBe(drawn);
});
