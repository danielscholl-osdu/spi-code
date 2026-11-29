// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type CanWaitCause,
  type CanWaitCauses,
  type TodaySummary,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import current from "../../../../../fixtures/watch/snapshot-1106.json?raw";
import { clockTime } from "../../time.js";
import { CanWait, causeRow } from "./CanWait.js";
import { activity, activityRows, automationRows, runningJobs, windowWords } from "./Lower.js";

const recorded = () => ViewSnapshotSchema.parse(JSON.parse(current));

function todayOf(body: ViewSnapshot): TodaySummary & { fleet: NonNullable<TodaySummary["fleet"]> } {
  const { today } = body.briefing;
  if (!today?.fleet) throw new Error("6 Nov has Today's fleet");
  return today as TodaySummary & { fleet: NonNullable<TodaySummary["fleet"]> };
}

/** Where, What, Status, Open and When of each row drawn. */
async function drawn(rows: React.ReactNode) {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(rows));
  const cells = [...container.querySelectorAll(".yours-row")].map((row) =>
    [...row.children].slice(-5).map(({ textContent }) => textContent),
  );
  const tips = [...container.querySelectorAll(".yours-status [data-tip]")].map((tip) =>
    tip.getAttribute("data-tip"),
  );
  await act(async () => root.unmount());
  return { cells, tips };
}

type Counts = TodaySummary["history"]["rows"][number]["counts"];
const of = (kind: Counts[number]["kind"], count: number, names: string[] = []): Counts[number] => ({
  kind,
  label: kind,
  count,
  tone: "neutral",
  names,
  urls: [],
});

it.each([
  ["nothing ran", [of("no-run", 6), of("due", 7)], [], null],
  ["only a running job", [of("running", 2)], [], null],
  ["nothing read", [of("not-read", 13, ["legal"])], [], null],
  ["nothing at all", [], [], null],
  ["a count of none", [of("failed", 0)], [], null],
  [
    "what ran",
    [of("empty", 4), of("due", 6), of("failed", 3)],
    [],
    ["7 forks", "3 failed 4 unchanged"],
  ],
  ["one fork", [of("done", 1)], [], ["1 fork", "1 merged"]],
  [
    "a fork not read",
    [of("failed", 3), of("not-read", 1, ["legal"])],
    [],
    ["3+ forks", "3+ failed"],
  ],
  ["a step not read", [of("occupied", 2)], ["Failed step"], ["2+ forks", "2+ new"]],
] as const)("Activity draws only what ran: %s", (_case, counts, notRead, expected) => {
  const body = recorded();
  const { history } = todayOf(body);
  const [row] = history.rows;
  if (!row) throw new Error("6 Nov has its history");
  history.rows = [{ ...row, counts: [...counts], notRead: [...notRead] }];
  const rows = activity(body).map(({ where, pairs }) => [
    where,
    pairs.map(({ n, word }) => `${n} ${word}`).join(" "),
  ]);
  expect(rows).toEqual(expected ? [expected] : []);
});

it.each([
  ["2026-11-06T13:00:00.000Z", true],
  [undefined, false],
])("an Activity row says when only where core sent a time: %s", async (at, says) => {
  const body = recorded();
  const { history } = todayOf(body);
  const [row] = history.rows;
  if (!row) throw new Error("6 Nov has its history");
  const { at: _at, ...rest } = row;
  history.rows = [{ ...rest, ...(at ? { at } : {}), counts: [of("done", 1)] }];
  const { cells } = await drawn(activityRows(body));
  expect(cells).toHaveLength(1);
  expect(/ago$/.test(cells[0]?.[4] ?? "")).toBe(says);
});

it.each([
  ["seen", undefined, "4m", "Since you last looked, {from}"],
  ["fallback", undefined, "24h", "The last 24 hours"],
  ["history-short", undefined, "4m", "As far back as the runs read, {from}"],
  ["stale", "2026-11-16T20:02:00.000Z", "24h", "The 24 hours to {asOf}"],
] as const)(
  "names a %s Activity window only as far as core vouches",
  (basis, asOf, length, words) => {
    const from = "2026-11-16T20:00:00.000Z";
    expect(
      windowWords({ basis, from, rows: [], ...(asOf ? { asOf } : {}) }, "2026-11-16T20:04:00.000Z"),
    ).toEqual({
      length,
      words: words
        .replace("{from}", clockTime(from, { hint: false }))
        .replace("{asOf}", clockTime(asOf ?? from, { hint: false })),
    });
  },
);

const jobs = (body: ViewSnapshot) =>
  runningJobs(body).map(({ what, where, n }) => `${where}: ${what} ${n}`);

it.each([
  ["upstream", "Upstream sync"],
  ["sync", "Sync PR"],
  ["integration", "Integration PR"],
  ["main", "Main"],
] as const)("every fork the %s cell shows running has its own row", (id, what) => {
  const body = recorded();
  const station = todayOf(body).fleet.stations.find((entry) => entry.id === id);
  if (!station) throw new Error(`The fleet has ${id}`);
  station.inProgress = ["legal", "file"];
  expect(jobs(body)).toEqual([`legal: ${what} 1`, `file: ${what} 1`]);
});

it("a running job read twice is one row, and every busy lane has one", () => {
  const body = recorded();
  const today = todayOf(body);
  const main = today.fleet.stations.find(({ id }) => id === "main");
  if (!main) throw new Error("The fleet has Main");
  main.inProgress = ["indexer"];
  today.fleet.environment.lanes = 3;
  today.moving = [
    {
      id: "rerun:indexer",
      label: "indexer",
      place: "line",
      time: "Now",
      count: 1,
      names: ["indexer"],
      noun: "Main build",
      station: "main",
      fork: "indexer",
    },
    { id: "lanes", label: "Lanes", place: "line", time: "Now", count: 1, names: ["partition"] },
  ];
  expect(jobs(body)).toEqual([
    "indexer: Main build 1",
    "partition: Environment lane 1",
    "Environment: Environment lane 2",
  ]);
  expect(automationRows(body, new Set()).live).toBe(true);
});

it("Automation is not live with only scheduled work", () => {
  expect(automationRows(recorded(), new Set()).live).toBe(false);
});

it.each([
  ["all read", [], "11behind", "0to dispatch"],
  ["a fork not read", ["legal"], "11+behind", "?to dispatch"],
])("scheduled rows read the flow's figure: %s", async (_case, notRead, sync, template) => {
  const body = recorded();
  const { fleet } = todayOf(body);
  const upstream = fleet.stations.find(({ id }) => id === "upstream");
  const door = fleet.doors.find(({ id }) => id === "template");
  if (!upstream || !door) throw new Error("The fleet has Upstream and Template");
  upstream.notRead = [...notRead];
  door.notRead = [...notRead];
  const { cells } = await drawn(automationRows(body, new Set()).rows);
  expect(cells.map(([, what, status]) => [what, status])).toEqual([
    ["Upstream sync", sync],
    ["Template sync", template],
  ]);
});

it("a scheduled row whose figure core did not send is not zero", async () => {
  const body = recorded();
  const { fleet } = todayOf(body);
  for (const station of fleet.stations) if (station.id === "upstream") delete station.behind;
  for (const door of fleet.doors) if (door.id === "template") delete door.owed;
  const { cells } = await drawn(automationRows(body, new Set()).rows);
  expect(cells.map(([, , status]) => status)).toEqual(["?behind", "?to dispatch"]);
});

const held = (fork: string, change: Partial<CanWaitCause["forks"][number]> = {}) =>
  ({ fork, group: "fork", count: 1, objects: [], ...change }) as CanWaitCause["forks"][number];
const cause = (change: Partial<CanWaitCause>): CanWaitCause => ({
  id: "cause",
  kind: "dependabot",
  headline: "Dependabot PRs",
  count: 4,
  forkCount: 2,
  forks: [held("legal", { count: 3 }), held("file")],
  ...change,
});

it.each([
  ["all read", {}, [], "2 forks", "4open"],
  ["a fork not read", {}, ["storage"], "2+ forks", "4+open"],
  ["one fork", { count: 3, forks: [held("legal", { count: 3 })] }, [], "legal", "3open"],
  ["one fork, one not read", { count: 1, forks: [held("legal")] }, ["storage"], "legal", "1+open"],
  [
    "a repository's group unread",
    { forks: [held("legal"), held("x", { group: "unknown" })] },
    [],
    "legal",
    "4+open",
  ],
  [
    "every fork unread",
    { count: 1, forks: [held("legal", { notRead: true })] },
    ["legal"],
    "Not read",
    "?open",
  ],
] as const)(
  "a Backlog row with a gap never reads an exact count: %s",
  async (_case, change, notRead, where, status) => {
    const row = cause(change as Partial<CanWaitCause>);
    const causes: CanWaitCauses = {
      rows: [row],
      notRead: { release: [], dependabot: [...notRead], other: [], issue: [], alert: [] },
    };
    const { cells } = await drawn(
      <CanWait causes={causes} snapshot={recorded()} services={new Set()} />,
    );
    expect(cells.map((found) => [found[0], found[2]])).toEqual([[where, status]]);
    expect(causeRow(row, notRead).where).toBe(where);
  },
);

it.each([
  [undefined, []],
  [{ spi: 24, upstream: 97 }, ["24 SPI · 97 upstream"]],
])("the alert row gives the split core sent, and none without it: %o", async (split, tips) => {
  const causes: CanWaitCauses = {
    rows: [
      cause({ kind: "alert", headline: "High alerts", count: 121, ...(split ? { split } : {}) }),
    ],
    notRead: { release: [], dependabot: [], other: [], issue: [], alert: [] },
  };
  const { cells, tips: found } = await drawn(
    <CanWait causes={causes} snapshot={recorded()} services={new Set()} />,
  );
  expect(cells.map(([, what, status]) => [what, status])).toEqual([["High alerts", "121open"]]);
  expect(found).toEqual(tips);
});

it.each([
  ["9d", "9d ago"],
  [undefined, ""],
])("a Backlog row shows core's oldest age, or none: %s", async (age, when) => {
  const causes: CanWaitCauses = {
    rows: [cause(age ? { age } : {})],
    notRead: { release: [], dependabot: [], other: [], issue: [], alert: [] },
  };
  const { cells } = await drawn(
    <CanWait causes={causes} snapshot={recorded()} services={new Set()} />,
  );
  expect(cells[0]?.[4]).toBe(when);
});
