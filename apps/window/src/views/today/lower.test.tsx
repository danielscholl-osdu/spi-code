// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type CanWaitCause,
  type CanWaitCauses,
  type TodaySummary,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import { act, isValidElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import current from "../../../../../fixtures/watch/snapshot-1106.json?raw";
import { todayGaps } from "../../components/evidence/today-gaps.js";
import { clockTime } from "../../time.js";
import { CanWait, causeRow } from "./CanWait.js";
import { flowCells } from "./fleet.js";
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
  const tips = [...container.querySelectorAll(".yours-row [data-tip]")].map((tip) =>
    tip.getAttribute("data-tip"),
  );
  const gaps = [...container.querySelectorAll<HTMLElement>(".yours-row .today-gap")].map(
    (gap) => gap.dataset.tip,
  );
  const deadlines = [...container.querySelectorAll<HTMLElement>(".yours-row .yours-due")].map(
    (deadline) => deadline.dataset.tip,
  );
  await act(async () => root.unmount());
  return { cells, deadlines, gaps, tips };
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
  [
    "a fork not read that core did not name",
    [of("failed", 3), of("not-read", 1)],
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

const READ = "2026-11-16T20:04:00.000Z";
it.each([
  ["seen", "2026-11-16T20:00:00.000Z", undefined, "4m", "Since you last looked, {from}"],
  ["seen", "2026-11-15T14:04:00.000Z", undefined, "30h", "Since you last looked, {from}"],
  ["seen", "2026-11-13T20:04:00.000Z", undefined, "3d", "Since you last looked, {from}"],
  ["fallback", "2026-11-15T20:04:00.000Z", undefined, "24h", "The last 24 hours"],
  ["fallback", "2026-11-15T20:04:14.000Z", undefined, "24h", "The last 24 hours"],
  ["fallback", "2026-11-16T17:04:00.000Z", undefined, "3h", "The last 3 hours"],
  ["fallback", "2026-11-16T19:04:00.000Z", undefined, "1h", "The last hour"],
  [
    "history-short",
    "2026-11-16T18:02:00.000Z",
    undefined,
    "2h",
    "As far back as the runs read, {from}",
  ],
  [
    "stale",
    "2026-11-15T08:00:00.000Z",
    "2026-11-16T08:00:00.000Z",
    "24h",
    "The 24 hours to {asOf}",
  ],
  ["stale", "2026-11-16T02:00:00.000Z", "2026-11-16T08:00:00.000Z", "6h", "The 6 hours to {asOf}"],
] as const)(
  "names a %s Activity window from %s to %s as %s",
  (basis, from, asOf, length, words) => {
    expect(windowWords({ basis, from, rows: [], ...(asOf ? { asOf } : {}) }, READ)).toEqual({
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

const GAP = {
  id: "legal",
  fork: "legal",
  parts: ["runs" as const],
  text: "legal's runs",
};
it.each([
  ["all read", "main", [], [], "1 running", undefined],
  ["Main not read on it", "main", ["legal"], [GAP], "1+ running", { kind: "gap", id: "legal" }],
  ["Main not read elsewhere", "main", ["file"], [GAP], "1 running", undefined],
  [
    "Upstream not read on it",
    "upstream",
    ["legal"],
    [GAP],
    "1+ running",
    { kind: "gap", id: "legal" },
  ],
  ["no gap named", "main", ["legal"], [], "1+ running", null],
] as const)(
  "a running job says when its station was not read on its fork: %s",
  async (_case, id, notRead, gaps, status, selection) => {
    const body = recorded();
    const { fleet } = todayOf(body);
    const station = fleet.stations.find((entry) => entry.id === id);
    if (!station) throw new Error(`The fleet has ${id}`);
    station.inProgress = ["legal"];
    station.notRead = [...notRead];
    fleet.gaps = gaps.map((gap) => ({ ...gap, parts: [...gap.parts] }));
    const [job] = runningJobs(body);
    expect(job?.gap?.selection).toEqual(selection);
    const { cells } = await drawn(automationRows(body, new Set()).rows);
    expect(cells[0]?.[2]).toBe(status.replace(" ", ""));
    const held = todayGaps(body).map((gap) => gap.id);
    if (selection) expect(held).toContain(selection.id);
  },
);

it.each([
  ["a fork's gap", [GAP], { kind: "gap", id: "legal" }],
  ["no gap of its fork", [], null],
] as const)("a running row core read in part opens %s", (_case, gaps, selection) => {
  const body = recorded();
  const today = todayOf(body);
  today.fleet.gaps = gaps.map((gap) => ({ ...gap, parts: [...gap.parts] }));
  today.moving = [
    {
      id: "rerun:legal",
      label: "legal",
      place: "line",
      time: "Now",
      count: 1,
      names: ["legal"],
      fork: "legal",
      notRead: ["Failed step"],
    },
  ];
  expect(runningJobs(body)[0]?.gap).toEqual({ text: "Failed step", selection });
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
  scheduled(
    body,
    notRead.length
      ? {
          ...complete(),
          coverage: { state: "unknown", reason: "legal: not read", forks: ["legal"] },
        }
      : complete(),
  );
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

const TEMPLATE_AT = "2026-11-07T08:00:00.000Z";
type ScheduledProof = {
  at?: string;
  proved: number;
  coverage: {
    state: "complete" | "partial" | "unknown";
    reason: string;
    forks: readonly string[];
  };
  deadline?: string;
};
function scheduled(
  body: ViewSnapshot,
  proof?: ScheduledProof,
): NonNullable<
  NonNullable<
    Extract<
      NonNullable<ViewSnapshot["briefing"]["places"]>[number]["visual"],
      { kind: "rollout" }
    >["projection"]
  >["nextSync"]
> {
  const engineering = body.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (engineering?.kind !== "rollout" || !engineering.projection)
    throw new Error("6 Nov has its Template projection");
  const next = {
    at: TEMPLATE_AT,
    hot: false,
    opens: proof?.proved ?? 0,
    reason: "legacy prediction",
    forks: [],
    ...(proof
      ? {
          proof: {
            ...proof,
            coverage: { ...proof.coverage, forks: [...proof.coverage.forks] },
          },
        }
      : {}),
  };
  engineering.projection.nextSync = next;
  return next;
}
function complete(proved = 0, deadline?: string): ScheduledProof {
  return {
    at: TEMPLATE_AT,
    proved,
    coverage: { state: "complete", reason: "all opener evidence read", forks: [] },
    ...(deadline ? { deadline } : {}),
  };
}

it.each([
  ["a proved scheduled opener", 1, "1to dispatch"],
  ["a manual dispatch alone", 0, "0to dispatch"],
])("Automation counts %s", async (_case, opens, status) => {
  const body = recorded();
  scheduled(body, complete(opens));
  const { cells } = await drawn(automationRows(body, new Set()).rows);
  expect(cells.find(([, what]) => what === "Template sync")?.[2]).toBe(status);
});

it.each([
  ["S1", complete(), "0to dispatch", undefined],
  ["S2", complete(3, "The sync opens 3 template PRs"), "3to dispatch", undefined],
  [
    "S3",
    {
      ...complete(2),
      coverage: {
        state: "partial" as const,
        reason: "capped: not read",
        forks: ["capped"],
      },
    },
    "2+to dispatch",
    "capped: not read",
  ],
  [
    "S4",
    {
      ...complete(),
      coverage: {
        state: "unknown" as const,
        reason: "capped: not read",
        forks: ["capped"],
      },
    },
    "?to dispatch",
    "capped: not read",
  ],
  [
    "S5",
    {
      ...complete(),
      coverage: {
        state: "unknown" as const,
        reason: "missing: not read",
        forks: ["missing"],
      },
    },
    "?to dispatch",
    "missing: not read",
  ],
  [
    "S6",
    {
      ...complete(),
      coverage: {
        state: "unknown" as const,
        reason: "legal: sync in flight",
        forks: ["legal"],
      },
    },
    "?to dispatch",
    "legal: sync in flight",
  ],
  [
    "S7",
    {
      ...complete(),
      coverage: {
        state: "unknown" as const,
        reason: "legal: run not read",
        forks: ["legal"],
      },
    },
    "?to dispatch",
    "legal: run not read",
  ],
  ["S8", complete(1), "1to dispatch", undefined],
  [
    "S9",
    {
      ...complete(),
      coverage: {
        state: "unknown" as const,
        reason: "stale: stale; capped: not read",
        forks: ["stale", "capped"],
      },
    },
    "?to dispatch",
    "stale: stale; capped: not read",
  ],
  [
    "S10",
    {
      ...complete(),
      coverage: {
        state: "unknown" as const,
        reason: "schedule not all read",
        forks: ["invalid"],
      },
    },
    "?to dispatch",
    "schedule not all read",
  ],
] as const)(
  "Automation's agreed %s proof draws its figure and coverage",
  async (_id, proof, status, gap) => {
    const body = recorded();
    scheduled(body, proof);
    const drawnRow = await drawn(automationRows(body, new Set()).rows);
    expect(drawnRow.cells.find(([, what]) => what === "Template sync")?.[2]).toBe(status);
    expect(drawnRow.gaps).toEqual(gap ? [`Not read: ${gap}`] : []);
  },
);

it.each([
  ["S11 absent", undefined],
  ["S11 without a time", complete()],
  ["S11 for another time", complete()],
  ["L legacy", undefined],
] as const)("Automation treats %s as not read", async (_id, proof) => {
  const body = recorded();
  const next = scheduled(body, proof);
  if (_id === "S11 without a time") delete next.proof?.at;
  if (_id === "S11 for another time")
    (next.proof as ScheduledProof).at = "2026-11-07T09:00:00.000Z";
  const { cells, gaps } = await drawn(automationRows(body, new Set()).rows);
  expect(cells.find(([, what]) => what === "Template sync")?.[2]).toBe("?to dispatch");
  expect(gaps).toContain("Not read: next sync not read");
});

it("the scheduled Upstream sync names the forks it will try, and Template sync the whole fleet", async () => {
  const body = recorded();
  scheduled(body, complete());
  const sync = todayOf(body).moving.find(({ id }) => id === "sync");
  if (!sync) throw new Error("6 Nov has a scheduled Upstream sync");
  sync.count = 11;
  const { cells } = await drawn(automationRows(body, new Set()).rows);
  const where = (noun: string) => cells.find(([, what]) => what?.startsWith(noun))?.[0];
  expect(where("Upstream sync")).toBe("11 forks");
  expect(where("Template sync")).toBe("13 forks");
});

it.each([
  ["S12", "Sync schedule not read"],
  ["S13", "Sync Template is manual-only"],
] as const)("Automation has no scheduled %s row", (_id, reason) => {
  const body = recorded();
  const today = todayOf(body);
  today.moving = today.moving.filter(({ id }) => id !== "template");
  scheduled(body, undefined).reason = reason;
  const rows = automationRows(body, new Set()).rows;
  expect(rows).toHaveLength(1);
  expect(rows.map((row) => (isValidElement(row) ? row.key : null))).not.toContain("template");
});

it("S14 keeps a proved retry in its own running row", async () => {
  const body = recorded();
  const today = todayOf(body);
  today.moving = [
    ...today.moving.filter(({ id }) => id !== "template"),
    {
      id: "rerun:legal",
      label: "legal",
      place: "engineering",
      time: "Now",
      count: 1,
      names: ["legal"],
      noun: "Template sync",
      station: "template",
      fork: "legal",
      notRead: [],
    },
  ];
  const { cells } = await drawn(automationRows(body, new Set()).rows);
  expect(cells.find(([, what]) => what === "Template sync")?.[2]).toBe("1running");
  expect(cells.filter(([, what]) => what === "Template sync")).toHaveLength(1);
});

it("S15 never turns the Template door's unrelated gap into opener coverage", async () => {
  const body = recorded();
  const { fleet } = todayOf(body);
  const door = fleet.doors.find(({ id }) => id === "template");
  if (!door) throw new Error("The fleet has Template");
  door.notRead = ["legal"];
  fleet.gaps = [{ ...GAP, text: "legal's rollout" }];
  scheduled(body, complete(2));
  const { cells, gaps } = await drawn(automationRows(body, new Set()).rows);
  expect(cells.find(([, what]) => what === "Template sync")?.[2]).toBe("2to dispatch");
  expect(gaps).toEqual([]);
});

it("the scheduled Template proof's not-read mark has no unrelated evidence link", async () => {
  const body = recorded();
  const { fleet } = todayOf(body);
  const door = fleet.doors.find(({ id }) => id === "template");
  if (!door) throw new Error("The fleet has Template");
  fleet.gaps = [{ ...GAP, text: "legal's rollout" }];
  scheduled(body, {
    ...complete(2),
    coverage: { state: "partial", reason: "legal: stale", forks: ["legal"] },
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(automationRows(body, new Set()).rows));
    const gap = container.querySelector('.yours-row[data-row="template"] .today-gap');
    expect(gap).not.toBeNull();
    expect(gap?.tagName).toBe("SPAN");
    expect(gap?.hasAttribute("href")).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  ["gap list not read", undefined],
  ["no gap matches", [{ ...GAP, fork: "file", parts: ["runs" as const] }]],
] as const)("the scheduled sync mark links to the whole sweep when %s", async (_case, gaps) => {
  const body = recorded();
  const { fleet } = todayOf(body);
  const upstream = fleet.stations.find(({ id }) => id === "upstream");
  if (!upstream) throw new Error("The fleet has Upstream");
  upstream.notRead = ["legal"];
  if (gaps) fleet.gaps = gaps.map((gap) => ({ ...gap, parts: [...gap.parts] }));
  else delete fleet.gaps;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(automationRows(body, new Set()).rows));
    const mark = container.querySelector('.yours-row[data-row="sync"] .today-gap');
    expect(mark?.tagName).toBe("A");
    expect(mark?.getAttribute("href")).toBe("#evidence");
    expect(mark?.getAttribute("aria-label")).toContain("Opens Evidence for the whole sweep");
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  ["D1", "An open template PR keeps the clock hot", "complete" as const],
  ["D2", "The sync opens 1 template PR", "complete" as const],
  ["D3", "An open template PR will get a new head and Validation will re-run", "partial" as const],
] as const)(
  "Automation's %s deadline is an amber clock independent of coverage",
  async (_id, deadline, state) => {
    const body = recorded();
    scheduled(body, {
      ...complete(1, deadline),
      coverage:
        state === "complete"
          ? complete().coverage
          : { state, reason: "legal: stale", forks: ["legal"] },
    });
    const { deadlines, gaps } = await drawn(automationRows(body, new Set()).rows);
    expect(deadlines).toHaveLength(1);
    expect(deadlines[0]).toContain(deadline);
    expect(gaps).toHaveLength(state === "partial" ? 1 : 0);
  },
);

it.each([
  ["an unknown fork", "unknown", true],
  ["a stale fork", "stale", true],
  ["an unread schedule", "nothing", false],
] as const)(
  "Automation marks its Template figure partial for %s",
  async (_case, _state, hasSlot) => {
    const body = recorded();
    const reason = hasSlot
      ? "Some forks were not read; they are not counted"
      : "Sync schedule not read";
    const next = scheduled(body, {
      ...complete(),
      coverage: { state: "unknown", reason, forks: ["legal"] },
    });
    if (!hasSlot) delete next.proof;
    const { cells, tips } = await drawn(automationRows(body, new Set()).rows);
    expect(cells.find(([, what]) => what === "Template sync")?.[2]).toBe("?to dispatch");
    expect(tips.some((tip) => tip?.includes(hasSlot ? reason : "next sync not read"))).toBe(true);
  },
);

it.each([
  ["every fork read", true, "0to dispatch"],
  ["a capped template compare", false, "?to dispatch"],
])("the scheduled Template sync keeps its row with no rollout: %s", async (_case, read, says) => {
  const body = recorded();
  const { fleet } = todayOf(body);
  const door = fleet.doors.find(({ id }) => id === "template");
  if (!door?.coverage) throw new Error("6 Nov has its Template coverage");
  Object.assign(door, { count: 0, forks: [], coverage: { ...door.coverage, merged: 12, read } });
  if (read) door.owed = { dispatch: 0, review: 0 };
  else delete door.owed;
  body.briefing.lines = [];
  scheduled(body, read ? complete() : undefined);
  const { cells, tips } = await drawn(automationRows(body, new Set()).rows);
  expect(cells.find(([, what]) => what === "Template sync")?.[2]).toBe(says);
  expect(tips.some((tip) => tip?.includes("next sync not read"))).toBe(!read);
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

it("keeps a Chore PR noun and its conventional title prefix in the detail", () => {
  const title = "chore(notice): refresh NOTICE from Component Governance";
  const row = cause({
    kind: "other",
    headline: title,
    count: 1,
    forks: [held("legal", { objects: [opened("2026-11-05T08:00:00Z")] })],
  });
  expect(causeRow(row, [])).toMatchObject({ what: "Chore PR", detail: title });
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

const LOOK = "2026-11-06T08:00:00Z";
const opened = (since?: string) => ({
  id: "pr",
  url: "https://pr",
  label: "PR #1",
  count: 1,
  since,
});
const OLD = opened("2026-11-05T08:00:00Z");
const NEW = opened("2026-11-06T09:00:00Z");
const program: Partial<CanWaitCause["forks"][number]> = { group: "program", objects: [NEW] };
const STACK = "osdu-spi-stack";

it.each([
  ["opened since", [held("legal", { objects: [NEW, OLD] })], 1, 1, ""],
  ["opened before", [held("legal", { objects: [OLD] })], 0, 0, ""],
  ["opened at the look", [held("legal", { objects: [opened(LOOK)] })], 0, 0, ""],
  ["an unknown open time", [held("legal", { objects: [opened()] })], 0, 0, ""],
  [
    "a fork not read beside one read",
    [held("legal", { objects: [NEW], notRead: true }), held("file", { objects: [NEW] })],
    1,
    1,
    "",
  ],
  ["an unknown group", [held("x", { group: "unknown", objects: [NEW] })], 0, 0, ""],
  ["a program PR", [held("legal"), held(STACK, program)], 1, 0, ""],
  [
    "two program repositories",
    [held("legal"), held(STACK, program), held("osdu-spi", program)],
    2,
    0,
    "",
  ],
  [
    "a program repository not read",
    [held("legal"), held(STACK, { ...program, notRead: true })],
    0,
    0,
    "",
  ],
  ["only a program repository", [held(STACK, program)], 1, 0, ""],
] as [string, CanWaitCause["forks"], number, number, string][])(
  "a Backlog row and its tile mark new PRs: %s",
  async (_case, forks, row, tile, outside) => {
    const body = recorded();
    const today = todayOf(body);
    const causes: CanWaitCauses = {
      rows: [cause({ forks })],
      notRead: { release: [], dependabot: [], other: [], issue: [], alert: [] },
    };
    for (const newFrom of [LOOK, undefined]) {
      Object.assign(today, { causes, newFrom });
      const container = document.createElement("div");
      const root = createRoot(container);
      await act(async () =>
        root.render(<CanWait causes={causes} snapshot={body} services={new Set()} />),
      );
      const words = (count: number) =>
        newFrom && count ? `${count} new since ${clockTime(newFrom, { hint: false })}` : undefined;
      expect(container.querySelector(".yours-new")?.getAttribute("aria-label") ?? undefined).toBe(
        words(row),
      );
      expect(container.textContent).not.toMatch(/ on osdu-spi|Outside the forks/);
      expect(outside).toBe("");
      expect(flowCells(body)?.doors.map(({ fresh }) => fresh)).toEqual([
        undefined,
        undefined,
        words(tile),
        undefined,
      ]);
      await act(async () => root.unmount());
    }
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
