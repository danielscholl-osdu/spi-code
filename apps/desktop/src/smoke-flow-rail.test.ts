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
  stroked,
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
const sep = box(249, 276, 260, 288);
const drop = box(41, 235, 49, 251);

/** The narrowest-centre board as measured: three stations, four doors, the rail, its turn and ↓. */
const restacked: RailProbe = {
  flow: box(16, 100, 504, 311),
  sideways: { flow: 0, centre: 0 },
  stations: {
    cells: [box(7, 104, 160, 160), box(170, 104, 320, 160), box(330, 104, 479, 160)],
    arrows: [box(160, 126, 168, 138), box(320, 126, 328, 138), stationsEnd],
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
  right: [box(160, 126, 168, 138), box(320, 126, 328, 138), stationsEnd, doorsEnd, sep],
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
    "a → stopping far from Environment",
    { right: [...restacked.right.slice(0, 4), box(246, 276, 250, 288)] },
    "the → from Main to Environment at 246,276-250,288 stops far from the next box's border 263",
  ],
  [
    "a → crossing into Environment",
    { right: [...restacked.right.slice(0, 4), box(253, 276, 264, 288)] },
    "the → from Main to Environment at 253,276-264,288 crosses the next box's border 263",
  ],
  [
    "a station → crossing into the next station",
    {
      stations: {
        ...restacked.stations,
        arrows: [box(160, 126, 168, 138), box(321, 126, 332, 138), stationsEnd],
      },
    },
    "the → from station 2 at 321,126-332,138 crosses the next box's border 330",
  ],
  [
    "a station with no →",
    { stations: { ...restacked.stations, arrows: [box(160, 126, 168, 138), stationsEnd] } },
    "0 → from station 2, not one",
  ],
  [
    "a missing station",
    { stations: { ...restacked.stations, cells: restacked.stations.cells.slice(0, 2) } },
    "2 stations are drawn, not three",
  ],
  [
    "a ↓ crossing into Main",
    { down: [box(41, 235, 49, 256)] },
    "the ↓ at 41,235-49,256 does not land on Main at 17,254-245,310",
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
    "the → from Main to Environment at 249,276-260,288 is not level with 17,254-245,310 and 263,314-503,370",
  ],
])("faults %s", (_, change, fault) => {
  expect(railFaults({ ...restacked, ...change })).toContain(fault);
});

it("checks the Main arrow independently of a folded rail", () => {
  const full = { ...restacked, rail: null, main: box(500, 150, 660, 228) };
  expect(
    mainArrowFaults({
      ...full,
      environment: box(680, 150, 860, 228),
      right: [box(664, 183, 675, 194)],
    }),
  ).toEqual([]);
  expect(
    mainArrowFaults({
      ...full,
      main: box(490, 150, 660, 228),
      environment: box(680, 150, 860, 228),
      right: [box(664, 183, 675, 194)],
    }),
  ).toEqual([
    "the stations lane's → at 481,126-492,138 crosses Main's border 490",
    "the doors lane's → at 481,197-492,209 crosses Main's border 490",
  ]);
});

it.each([
  [
    "crosses",
    663.2,
    "the → from Main to Environment at 653,183-664,194 crosses the next box's border 663",
  ],
  [
    "touches",
    663.5,
    "the → from Main to Environment at 653,183-664,194 touches the next box's border 664",
  ],
  [
    "half a pixel short of",
    664,
    "the → from Main to Environment at 653,183-664,194 touches the next box's border 664",
  ],
  ["a pixel short of", 664.5, undefined],
])("a head that %s the next border", (_case, left, fault) => {
  const faults = mainArrowFaults({
    ...restacked,
    main: box(500, 150, 645, 228),
    environment: box(left, 150, 860, 228),
    right: [box(652.5, 183, 663.5, 194)],
  });
  expect(faults.filter((text) => text.includes("from Main"))).toEqual(fault ? [fault] : []);
});

it.each<[string, Partial<Record<"width" | "style" | "color", string>>, boolean]>([
  ["a solid stroke", {}, true],
  ["a thin stroke", { width: "1px" }, true],
  ["no border", { width: "0px" }, false],
  ["a border of no style", { style: "none" }, false],
  ["a transparent border", { color: "rgba(0, 0, 0, 0)" }, false],
  ["a transparent modern colour", { color: "color(srgb 0.1 0.2 0.3 / 0)" }, false],
  ["a faint border", { color: "rgba(94, 92, 77, 0.6)" }, true],
])(
  "judges whether %s is seen",
  (_case, { width = "1.5px", style = "solid", color = "rgb(94, 92, 77)" }, seen) => {
    const head: NonNullable<Parameters<typeof stroked>[0]> = {
      ownerDocument: {
        defaultView: {
          getComputedStyle: () => ({
            borderRightWidth: width,
            borderRightStyle: style,
            borderRightColor: color,
          }),
        },
      },
    };
    expect(stroked(head)).toBe(seen);
  },
);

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
