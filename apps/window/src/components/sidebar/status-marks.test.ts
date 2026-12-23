// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { expect, it } from "vitest";
import current from "../../../../../fixtures/watch/snapshot-1106.json?raw";
import { calmLine } from "../../views/today/calm.js";
import { flowCells } from "../../views/today/fleet.js";
import { todayRead } from "../../views/today/read.js";
import {
  type StatusMark,
  type StatusPin,
  statusDot,
  statusRows,
  todayRow,
} from "./status-marks.js";

const NOW = Date.parse("2026-11-06T15:04:00.000Z");
const HOUR = 3_600_000;

type Change = (body: ViewSnapshot) => void;
const recorded = () => ViewSnapshotSchema.parse(JSON.parse(current));

function fleetOf(body: ViewSnapshot) {
  const fleet = body.briefing.today?.fleet;
  if (!fleet) throw new Error("Fixture needs a fleet");
  return fleet;
}

/** A complete read with nothing to act on: every fork on the target, the environment ready. */
function base(): ViewSnapshot {
  const body = recorded();
  delete body.briefing.nextSyncAt;
  body.briefing.lines = [];
  queued({})(body);
  for (const { envelope } of body.areas) {
    envelope.state = "fresh";
    envelope.completeness = { kind: "complete" };
  }
  template({
    count: 0,
    forks: [],
    owed: { dispatch: 0, review: 0 },
    coverage: { target: "7d269b5", merged: 13, checking: 0, of: 13, read: true, complete: true },
  })(body);
  return body;
}

type Door = ReturnType<typeof fleetOf>["doors"][number];
const template =
  (change: Partial<Door>): Change =>
  (body) => {
    const door = fleetOf(body).doors.find(({ id }) => id === "template");
    if (!door) throw new Error("Fixture needs a Template door");
    Object.assign(door, change);
  };

type Chips = NonNullable<ViewSnapshot["upstreamPlace"]>["stages"]["queued"]["chips"];
/** Queued's chips, each over the forks its section names. */
const queued =
  (chips: Partial<Chips>, forks: Partial<Record<"blocked" | "waiting", string[]>> = {}): Change =>
  (body) => {
    const stage = body.upstreamPlace?.stages.queued;
    if (!stage) throw new Error("Fixture needs an Upstream place");
    stage.chips = { blocked: n(0), todo: n(0), ...chips };
    stage.fork.sections = (["blocked", "waiting"] as const).flatMap((id) =>
      forks[id]
        ? [
            {
              id,
              label: id,
              rows: forks[id].map((fork) => ({
                id: `queued:${fork}`,
                icon: "upstream" as const,
                where: { fork },
                what: "7 commits",
                status: [],
              })),
            },
          ]
        : [],
    );
  };
const n = (count: number, atLeast = false) => ({ n: count, atLeast });

const environment =
  (change: Partial<ReturnType<typeof fleetOf>["environment"]>): Change =>
  (body) => {
    Object.assign(fleetOf(body).environment, change);
  };

/** The recorded rows core put in these sections, by id. */
const rows =
  (...ids: string[]): Change =>
  (body) => {
    body.briefing.lines = recorded().briefing.lines?.filter(({ id }) =>
      ids.some((start) => id.startsWith(start)),
    );
  };

const syncing: Change = (body) => {
  body.briefing.today?.moving.unshift({
    id: "rollout:legal",
    label: "legal",
    place: "engineering",
    time: "Now",
    count: 1,
    names: ["legal"],
    noun: "Template sync",
    fork: "legal",
  });
};

const failed =
  (area: ViewSnapshot["areas"][number]["area"]): Change =>
  (body) => {
    const held = body.areas.find((entry) => entry.area === area);
    if (!held) throw new Error(`Fixture needs the ${area} area`);
    held.envelope.state = "failed";
  };

/** An area read in part: the sweep cut its list short. */
const cut =
  (area: ViewSnapshot["areas"][number]["area"]): Change =>
  (body) => {
    const held = body.areas.find((entry) => entry.area === area);
    if (!held) throw new Error(`Fixture needs the ${area} area`);
    held.envelope.state = "incomplete";
    held.envelope.completeness = { kind: "cut", reason: "page-limit", read: 50, total: 80 };
  };

const noFleet: Change = (body) => {
  delete body.briefing.today?.fleet;
};

const sync =
  (ms: number): Change =>
  (body) => {
    body.briefing.nextSyncAt = new Date(NOW + ms).toISOString();
  };

const changed = (changes: readonly Change[]) => {
  const body = base();
  for (const change of changes) change(body);
  return body;
};

const red = (count: number, atLeast?: true): StatusMark => ({
  kind: "count",
  tone: "error",
  count,
  ...(atLeast ? { atLeast } : {}),
});
const amber = (count: number, atLeast?: true): StatusMark => ({
  kind: "count",
  tone: "warning",
  count,
  ...(atLeast ? { atLeast } : {}),
});
const CHECK: StatusMark = { kind: "check", tone: "success" };
const TRIANGLE: StatusMark = { kind: "alert", tone: "warning" };
const WRENCH: StatusMark = { kind: "wrench", tone: "warning" };
const REFRESH: StatusMark = { kind: "refresh", tone: "work" };
const CLOCK: StatusMark = { kind: "clock", tone: "sync" };

const dispatch = (n: number) => template({ owed: { dispatch: n, review: 0 } });
const partial = template({ notRead: ["file"] });

const today: [string, Change[], StatusMark | undefined][] = [
  [
    "a blocked row and what is to do",
    [rows("blocked:", "waiting:toolchain", "waiting:radar")],
    red(10),
  ],
  ["to do alone", [rows("waiting:toolchain")], amber(8)],
  ["a count before a triangle", [rows("waiting:toolchain"), failed("radar")], amber(8, true)],
  [
    "a blocked section an unread source can hide behind a proven to do",
    [rows("waiting:port"), failed("runs")],
    amber(1, true),
  ],
  ["a count beside a source no row stands on", [rows("waiting:port"), failed("auth")], amber(1)],
  ["nothing found and a source not read", [failed("radar")], TRIANGLE],
  ["nothing found and no fleet", [noFleet], TRIANGLE],
  ["a partial read with no action", [cut("github")], TRIANGLE],
  ["a partial read with no action while work runs", [cut("github"), syncing], TRIANGLE],
  ["no action while work runs", [syncing], CHECK],
  ["no action needed", [], CHECK],
  ["maintenance alone, which is no action", [environment({ state: "maintenance" })], CHECK],
];

const places: [string, Change[], StatusPin, StatusMark | undefined][] = [
  [
    "a maintenance before a triangle",
    [environment({ state: "maintenance", notRead: ["file"] })],
    "place:environment",
    WRENCH,
  ],
  [
    "a triangle before busy lanes",
    [environment({ lanes: 2, notRead: ["file"] })],
    "place:environment",
    TRIANGLE,
  ],
  ["an unread readiness", [environment({ state: "unread" })], "place:environment", TRIANGLE],
  ["a use core did not send", [environment({ lanes: undefined })], "place:environment", TRIANGLE],
  ["an environment in no flow", [noFleet], "place:environment", TRIANGLE],
  ["busy lanes", [environment({ lanes: 2 })], "place:environment", REFRESH],
  ["a ready environment", [], "place:environment", CHECK],

  ["forks to dispatch", [dispatch(7)], "place:engineering-system", amber(7)],
  [
    "template PRs to review",
    [template({ count: 2, owed: { dispatch: 0, review: 2 } })],
    "place:engineering-system",
    amber(2),
  ],
  [
    "a blocked template row",
    [
      (body) => {
        rows("waiting:rollout")(body);
        for (const line of body.briefing.lines ?? []) line.section = "blocked";
      },
      dispatch(7),
    ],
    "place:engineering-system",
    red(7),
  ],
  [
    "a count before a triangle and a run",
    [dispatch(7), partial, syncing],
    "place:engineering-system",
    amber(7, true),
  ],
  ["a triangle before a run", [partial, syncing], "place:engineering-system", TRIANGLE],
  [
    "a coverage the template compare did not prove, with nothing owed sent",
    [
      template({
        owed: undefined,
        coverage: {
          target: "7d269b5",
          merged: 13,
          checking: 0,
          of: 13,
          read: false,
          complete: false,
        },
      }),
    ],
    "place:engineering-system",
    TRIANGLE,
  ],
  ["a template in no flow", [noFleet], "place:engineering-system", TRIANGLE],
  ["a template sync running", [syncing], "place:engineering-system", REFRESH],
  [
    "a fork still checking",
    [
      template({
        coverage: {
          target: "7d269b5",
          merged: 12,
          checking: 1,
          of: 13,
          read: true,
          complete: false,
        },
      }),
    ],
    "place:engineering-system",
    undefined,
  ],
  [
    "a coverage core did not send",
    [template({ coverage: undefined })],
    "place:engineering-system",
    undefined,
  ],
  ["every fork on the target", [], "place:engineering-system", CHECK],

  [
    "blocked forks before the forks to do and the clock",
    [queued({ blocked: n(2), todo: n(3) }), sync(HOUR)],
    "place:upstream",
    red(2),
  ],
  [
    "blocked forks a source can hide more of",
    [queued({ blocked: n(1, true) })],
    "place:upstream",
    red(1, true),
  ],
  [
    "forks to do before the sync clock",
    [queued({ todo: n(3) }), sync(HOUR)],
    "place:upstream",
    amber(3),
  ],
  [
    "forks to do beside a source that can hide a blocked one",
    [queued({ blocked: n(0, true), todo: n(1, true) })],
    "place:upstream",
    amber(1, true),
  ],
  ["a port, which another tab counts", [rows("waiting:port"), sync(HOUR)], "place:upstream", CLOCK],
  ["sync exactly 2 h away", [sync(2 * HOUR)], "place:upstream", CLOCK],
  ["sync inside 2 h", [sync(HOUR)], "place:upstream", CLOCK],
  ["sync just past 2 h", [sync(2 * HOUR + 1)], "place:upstream", undefined],
  ["sync gone by", [sync(-60_000)], "place:upstream", undefined],
  ["sync at this instant", [sync(0)], "place:upstream", undefined],
  ["sync unknown", [], "place:upstream", undefined],
  [
    "sync unparseable",
    [
      (body) => {
        body.briefing.nextSyncAt = "soon";
      },
    ],
    "place:upstream",
    undefined,
  ],
];

it.each(today)("marks Today for %s", (_name, changes, mark) => {
  const body = changed(changes);
  const row = todayRow(body);
  expect(row.mark).toEqual(mark);
  expect(row.sentence).toBeTruthy();
  expect(row.mark?.kind === "check").toBe(
    calmLine(body, todayRead(body, null, false))?.text === "No action needed",
  );
});

it.each(places)("marks %s", (_name, changes, pin, mark) => {
  const row = statusRows(changed(changes), NOW)[pin];
  expect(row.mark).toEqual(mark);
  if (mark) expect(row.sentence).toBeTruthy();
});

it("draws no mark before a first read", () => {
  expect(todayRow(undefined)).toEqual({ status: "today", classification: "unread" });
  for (const row of Object.values(statusRows(undefined, NOW))) expect(row.mark).toBeUndefined();
});

it.each([
  ["ready", environment({}), "ok", "check"],
  ["in maintenance", environment({ state: "maintenance" }), "warn", "wrench"],
  ["busy", environment({ lanes: 1 }), "work", "refresh"],
  ["not read", environment({ state: "unread" }), undefined, "alert"],
] as const)(
  "checks an Environment that is %s only while its tile is green",
  (_name, change, tone, kind) => {
    const body = changed([change]);
    expect(flowCells(body)?.environment.tone).toBe(tone);
    expect(statusRows(body, NOW)["place:environment"].mark?.kind).toBe(kind);
  },
);

it("says what each mark stands on", () => {
  const sentences = (...changes: Change[]) => {
    const body = changed(changes);
    const held = statusRows(body, NOW);
    return [
      todayRow(body).sentence,
      held["place:environment"].sentence,
      held["place:engineering-system"].sentence,
      held["place:upstream"].sentence,
    ];
  };
  expect(sentences()).toEqual([
    "No action needed.",
    "Environment: Ready. v0.35.3 is ready.",
    "Template: every fork has merged the target.",
    undefined,
  ]);
  expect(
    sentences(
      rows("blocked:", "waiting:port"),
      failed("radar"),
      dispatch(7),
      partial,
      environment({ lanes: 2 }),
      queued({ blocked: n(2), todo: n(1) }, { blocked: ["search", "legal"], waiting: ["schema"] }),
    ),
  ).toEqual([
    "1+ blocked, 1+ to do.",
    "Environment: Ready, v0.35.3 · 2 busy.",
    "Template: 7+ to dispatch. Not read: file's template PRs.",
    "2 blocked on Upstream: search, legal.",
  ]);
  expect(
    sentences(queued({ todo: n(2, true) }, { waiting: ["schema", "search"] }), sync(HOUR))[3],
  ).toBe("2+ to do on Upstream: schema, search.");
  expect(sentences(queued({ todo: n(3) }))[3]).toBe("3 to do on Upstream.");
});

const error: StatusMark = { kind: "count", tone: "error", count: 1 };
const warning: StatusMark = { kind: "wrench", tone: "warning" };
const quiet: StatusMark[] = [
  { kind: "check", tone: "success" },
  { kind: "refresh", tone: "work" },
  { kind: "clock", tone: "sync" },
];

it.each([
  ["an interrupt on Today", 1, quiet, "error"],
  ["an error mark", 0, [warning, error], "error"],
  ["an interrupt beside a warning mark", 2, [warning], "error"],
  ["a warning mark", 0, [...quiet, warning], "warning"],
  ["a warning count", 0, [{ kind: "count", tone: "warning", count: 3 } as StatusMark], "warning"],
  ["only quiet marks", 0, quiet, undefined],
  ["nothing marked", 0, [undefined, undefined], undefined],
] as const)("dots %s", (_name, interrupts, marks, dot) => {
  expect(statusDot(interrupts, marks)).toBe(dot);
});

it("draws no dot for a triangle in a hidden list", () => {
  const body = changed([partial, environment({ state: "unread" })]);
  const marks = Object.values(statusRows(body, NOW)).map(({ mark }) => mark);
  expect(marks.filter((mark) => mark?.kind === "alert")).toHaveLength(2);
  expect(
    statusDot(
      0,
      marks.map((mark) => (mark?.kind === "alert" ? undefined : mark)),
    ),
  ).toBeUndefined();
});
