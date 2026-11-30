// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceCellId, ServiceView, ViewSnapshot } from "@spi-code/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  clear,
  critical,
  type Fork,
  forkOf,
  headRun,
  keptLists,
  merged,
  radarUnread,
  redMain,
  running,
  sweep1116Input,
} from "../../test/watch/service-fixture.js";
import { appStyle, recordedInput } from "../../test/watch/snapshot-fixture.js";
import { projectWatch, type WatchInput } from "./project.js";

const FORKS = [
  "partition",
  "entitlements",
  "legal",
  "schema",
  "file",
  "storage",
  "indexer",
  "search",
  "workflow",
  "indexer-queue",
  "unit",
  "crs-catalog",
  "crs-conversion",
];
const ZONES = ["UTC", "Pacific/Kiritimati"];
const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

const viewOf = (snapshot: ViewSnapshot, fork: string): ServiceView => {
  const view = snapshot.services?.find(({ service }) => service === fork)?.view;
  if (!view) throw new Error(`No view for ${fork}`);
  return view;
};
const rowsOf = (view: ServiceView) =>
  view.overview.sections.filter(({ id }) => id !== "moving").flatMap(({ rows }) => rows);

/** One fork's page on the 16 Nov sweep after an edit, or with the input the edit gives back. */
function page(fork: string, edit: Edit = () => undefined, at?: string) {
  const entry = forkOf(sweep1116Input(at), fork);
  const snapshot = projectWatch(edit(entry) ?? entry.input);
  const view = viewOf(snapshot, fork);
  const home = snapshot.services?.find(({ service }) => service === fork)?.home;
  const cell = (id: ServiceCellId) => view.cells.find((found) => found.id === id);
  return { view, home, cell, snapshot };
}

/** A fork's part of Today: Status on its own Blocked and To do members, and its dispatch. */
function partOfToday({ briefing }: ViewSnapshot, fork: string) {
  let count = 0;
  for (const { members, forks, status, rollout } of briefing.lines ?? []) {
    if (members.length > 0 && members.every(({ ids }) => ids.some((id) => id.startsWith("port:"))))
      continue;
    const own = members.filter((member) => member.fork === fork);
    if (own.length) count += members.length === 1 ? (status?.[0]?.n ?? 1) : own.length;
    else if (forks?.includes(fork) && (rollout || status?.[0]?.n === 1)) count += 1;
  }
  return count;
}

describe.each(ZONES)("a fork's mark, chips, rows and part of Today agree in TZ=%s", (tz) => {
  it.each([
    ["6 Nov", () => appStyle(recordedInput(), tz), [2, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 2], 1],
    ["16 Nov", () => sweep1116Input(), [1, 1, 1, 1, 0, 1, 3, 4, 2, 2, 2, 2, 3], 3],
  ] as const)("%s", (_, input, counts, blocked) => {
    process.env.TZ = tz;
    const snapshot = projectWatch(input());
    const read = FORKS.map((fork) => {
      const { chips } = viewOf(snapshot, fork);
      const mark = snapshot.services?.find(({ service }) => service === fork)?.home?.mark;
      return {
        mark: mark?.kind === "count" ? mark.count : 0,
        chips: chips.blocked.n + chips.todo.n,
        rows: rowsOf(viewOf(snapshot, fork)).reduce(
          (n, { status: [pair] }) => n + (pair?.count.n ?? 0),
          0,
        ),
        today: partOfToday(snapshot, fork),
      };
    });
    expect(read).toEqual(
      counts.map((count) => ({ mark: count, chips: count, rows: count, today: count })),
    );
    expect(FORKS.reduce((n, fork) => n + viewOf(snapshot, fork).chips.blocked.n, 0)).toBe(blocked);
  });
});

it("reads 0 behind on two forks and a count on the other eleven on 6 Nov", () => {
  const snapshot = projectWatch(appStyle(recordedInput()));
  const behind = FORKS.map((fork) => viewOf(snapshot, fork).cells[0]?.value);
  expect(behind).toEqual(
    [8, 0, 17, 16, 5, 11, 25, 6, 7, 3, 7, 0, 5].map((count) => `${count} behind`),
  );
});

type Edit = (entry: Fork) => WatchInput | undefined;
const noResets: Edit = ({ input }) => void delete input.facts.lifecycle.data?.reset;
const PR76 = [{ text: "PR #76" }];
const PR77 = [{ text: "PR #77" }];
const upstreamSync = [{ text: "sync", at: "2026-11-18T00:00:00.000Z", as: "in" }];
const held = "search's pull requests";
const past = (entry: Fork, number: number, mergedAt: string): undefined => {
  entry.github.pastPrs = [
    ...(entry.github.pastPrs ?? []),
    {
      number,
      title: "Later change",
      url: `${entry.github.url}/pull/${number}`,
      head: "later",
      base: "main",
      createdAt: mergedAt,
      mergedAt,
      updatedAt: mergedAt,
    },
  ];
};

it.each<
  [
    what: string,
    fork: string,
    edit: Edit | undefined,
    cell: ServiceCellId,
    expected: object,
    at?: string,
  ]
>([
  [
    "stopped",
    "search",
    undefined,
    "upstream",
    {
      value: "Stopped",
      tone: "bad",
      sub: [{ text: "retry", at: "2026-11-18T00:00:00.000Z", as: "in" }],
    },
  ],
  [
    "halted, with the halt's age",
    "crs-conversion",
    undefined,
    "upstream",
    { value: "Stopped", tone: "bad", sub: [{ at: "2026-11-11T00:08:55Z", as: "ago" }] },
  ],
  [
    "caught up",
    "file",
    undefined,
    "upstream",
    { value: "0 behind", tone: "ok", sub: upstreamSync },
  ],
  [
    "behind and held by nothing on it",
    "workflow",
    undefined,
    "upstream",
    { value: "18 behind", sub: upstreamSync },
  ],
  [
    "unread",
    "file",
    ({ input }) => void delete input.facts.upstream.data?.file,
    "upstream",
    { value: "?", unread: true, gap: "file's upstream" },
  ],
  [
    "a Today member's word",
    "search",
    undefined,
    "sync",
    { value: "To upgrade", tone: "warn", sub: PR77 },
  ],
  [
    "none open, and when the last merged",
    "file",
    undefined,
    "sync",
    {
      value: "0",
      tone: "ok",
      spoken: " open",
      sub: [{ text: "merged", at: "2026-11-16T21:28:20Z", as: "age" }],
    },
  ],
  [
    "running",
    "file",
    running,
    "sync",
    { value: "Running", tone: "work", sub: [{ at: "2026-11-17T00:58:00Z", as: "age" }] },
  ],
  [
    "a held member's word and no colour",
    "search",
    keptLists,
    "sync",
    { value: "To upgrade", sub: PR77, gap: held },
  ],
  [
    "a held member's word and no colour",
    "search",
    keptLists,
    "integration",
    { value: "To approve", sub: PR76, gap: held },
  ],
  [
    "nothing held on an unread list",
    "file",
    (entry) => {
      clear(entry);
      return keptLists(entry);
    },
    "sync",
    { value: "?", unread: true, gap: "file's pull requests" },
  ],
  [
    "failing with no member",
    "entitlements",
    noResets,
    "integration",
    { value: "Failing", tone: "warn", sub: [{ text: "PR #152" }] },
  ],
  [
    "before the monitor",
    "file",
    merged,
    "integration",
    { value: "Waiting", sub: [{ text: "at", at: "2026-11-17T00:00:00.000Z", as: "clock" }] },
    "2026-11-16T23:40:00Z",
  ],
  [
    "after the monitor started nothing",
    "file",
    merged,
    "integration",
    {
      value: "Didn't start",
      tone: "warn",
      sub: [{ text: "due", at: "2026-11-17T00:00:00.000Z", as: "clock" }],
    },
  ],
  ["owed a dispatch", "search", undefined, "template", { value: "To dispatch", tone: "warn" }],
  ["merged everywhere", "file", undefined, "template", { value: "0", tone: "ok", spoken: " open" }],
  [
    "open, with its age",
    "search",
    undefined,
    "release",
    { value: "1", spoken: " open", more: "· 31d" },
  ],
  [
    "kept from an older read",
    "search",
    keptLists,
    "release",
    { value: "1+", spoken: " open", gap: held },
  ],
  ["counted", "search", undefined, "dependabot", { value: "2", spoken: " open" }],
  [
    "a minimum on an unread list",
    "search",
    keptLists,
    "dependabot",
    { value: "2+", spoken: " open", gap: held },
  ],
  ["Forks' figure", "search", undefined, "other", { value: "1", spoken: " open" }],
  [
    "passing, with the PR it covers",
    "search",
    undefined,
    "main",
    {
      value: "Passing",
      tone: "ok",
      sub: [{ text: "PR #70" }, { at: "2026-11-10T03:51:56Z", as: "age" }],
    },
  ],
  [
    "a title naming a PR no list holds",
    "search",
    (entry) => void headRun(entry, { title: "Merge pull request #999 from Azure/x" }),
    "main",
    { value: "Passing", tone: "ok", sub: [{ at: "2026-11-10T03:51:56Z", as: "age" }] },
  ],
  [
    "a title naming none",
    "search",
    (entry) => void headRun(entry, { title: "chore: mention #70" }),
    "main",
    { value: "Passing", tone: "ok", sub: [{ at: "2026-11-10T03:51:56Z", as: "age" }] },
  ],
  [
    "a newer merge with no run keeps the PR its result covers",
    "search",
    (entry) => past(entry, 90, "2026-11-17T00:50:00Z"),
    "main",
    {
      value: "Passing",
      tone: "ok",
      sub: [{ text: "PR #70" }, { at: "2026-11-10T03:51:56Z", as: "age" }],
    },
  ],
  [
    "running",
    "file",
    running,
    "main",
    {
      value: "Running",
      tone: "work",
      sub: [{ text: "PR #114" }, { at: "2026-11-17T00:07:29Z", as: "age" }],
    },
  ],
  [
    "failing",
    "search",
    redMain,
    "main",
    { value: "Failing", tone: "bad", sub: [{ text: "Validation" }] },
  ],
  [
    "re-running stays failing",
    "search",
    (entry) => {
      redMain(entry);
      const { id } = headRun(entry, { status: "in_progress", attempt: 2 });
      entry.runs.mainRunJobs = { [`${id}#1`]: entry.runs.mainRunJobs?.[id] ?? [] };
    },
    "main",
    { value: "Failing", tone: "bad", sub: [{ text: "re-running" }] },
  ],
  [
    "unread",
    "file",
    ({ input, repo }) => void delete input.facts.runs.data?.[repo],
    "main",
    { value: "?", unread: true, gap: "file's runs" },
  ],
  [
    "used by another",
    "file",
    undefined,
    "environment",
    { value: "Ready", tone: "work", sub: [{ text: "v0.35.5" }, { text: "2 busy" }] },
  ],
  [
    "in use here",
    "storage",
    undefined,
    "environment",
    { value: "In use", tone: "work", sub: [{ at: "2026-11-17T00:23:36.000Z", as: "age" }] },
  ],
  [
    "not read",
    "file",
    noResets,
    "environment",
    { value: "?", unread: true, gap: "the environment's resets" },
  ],
])("%s: %s", (_, fork, edit, id, expected, at) => {
  const { target: _target, ...cell } = page(fork, edit, at).cell(id) ?? {};
  expect(cell).toEqual({ id, ...expected });
});

it.each([
  ["00:40", []],
  ["00:52", [["Ready", "ready again · 2026-11-17T00:52:00Z"]]],
] as const)(
  "opens a red Main on its lane when the environment was last green at %s",
  (at, ready) => {
    const { view } = page("search", (entry) => {
      redMain(entry);
      const { data } = entry.input.facts.lifecycle;
      const [refresh] = data?.refresh ?? [];
      if (!data || !refresh) throw new Error("16 Nov has a refresh");
      const updatedAt = `2026-11-17T${at}:00Z`;
      data.refresh = [
        { ...refresh, createdAt: updatedAt, updatedAt, status: "completed", conclusion: "success" },
      ];
    });
    const main = rowsOf(view).find(({ id }) => id === "main:search");
    const group = main?.groups?.find(({ label }) => label === "Environment");
    expect(group?.items.map(({ lead, title }) => [lead, title])).toEqual([
      ["Deploy lane", "failed in attempt 1 · 2026-11-17T00:44:00Z"],
      ...ready,
    ]);
  },
);

it.each([
  ["search", "10 commits", undefined, ["commit 3e8b5376"]],
  ["crs-conversion", "7 commits", "13 upstream commits wait on this PR.", []],
])("a Sync PR says what its What and group do not: %s", (fork, what, rest, commits) => {
  const row = rowsOf(page(fork).view).find(({ id }) => id === `gate1:${fork}`);
  const also = row?.also?.filter(({ kind }) => kind === "commit") ?? [];
  expect([row?.what, row?.rest, also.map(({ label }) => label)]).toEqual([what, rest, commits]);
});

it("reads the environment ready with no lane on 6 Nov, and in maintenance while a run holds it", () => {
  const input = appStyle(recordedInput());
  expect(viewOf(projectWatch(input), "file").cells.at(-1)).toMatchObject({
    value: "v0.35.3",
    tone: "ok",
    sub: [{ text: "ready" }],
  });
  const [refresh] = input.facts.lifecycle.data?.refresh ?? [];
  if (!refresh) throw new Error("6 Nov has a refresh");
  const { conclusion: _, ...flying } = refresh;
  input.facts.lifecycle.data?.refresh?.unshift({
    ...flying,
    id: 1,
    status: "in_progress",
    createdAt: "2026-11-06T13:55:00Z",
  });
  expect(viewOf(projectWatch(input), "file").cells.at(-1)).toMatchObject({
    value: "Maintenance",
    tone: "warn",
    sub: [{ text: "v0.35.3" }],
  });
});

it("gives a red Integration PR's cell its member's Failed and its age on 6 Nov", () => {
  const cell = viewOf(projectWatch(appStyle(recordedInput())), "entitlements").cells.find(
    ({ id }) => id === "integration",
  );
  expect(cell).toMatchObject({
    value: "Failed",
    tone: "bad",
    sub: [{ at: "2026-11-05T16:30:59Z", as: "ago" }],
    target: { kind: "row", id: "conflict:entitlements:121" },
  });
});

it.each<
  [
    what: string,
    fork: string,
    edit: Edit | undefined,
    cell: ServiceCellId,
    target: object | undefined,
    at?: string,
  ]
>([
  ["its Overview row", "search", undefined, "upstream", { kind: "row", id: "sync-run:search" }],
  ["its dispatch row", "search", undefined, "template", { kind: "row", id: "rollout:search" }],
  ["a red Main's row", "search", redMain, "main", { kind: "row", id: "main:search" }],
  [
    "a tab when nothing needs action",
    "file",
    undefined,
    "upstream",
    { kind: "tab", id: "upstream" },
  ],
  [
    "Upstream while it waits",
    "file",
    merged,
    "integration",
    { kind: "tab", id: "upstream" },
    "2026-11-16T23:40:00Z",
  ],
  ["nothing at 0", "file", undefined, "sync", undefined],
  ["Runs from Main", "file", undefined, "main", { kind: "tab", id: "runs" }],
  ["Environment", "file", undefined, "environment", { kind: "place", id: "environment" }],
])("opens %s", (_, fork, edit, id, target, at) => {
  expect(page(fork, edit, at).cell(id)?.target).toEqual(target);
});

it.each<[what: string, edit: Edit, blocked: boolean, todo: boolean, gaps: string[]]>([
  ["every source read", () => undefined, false, false, []],
  ["radar, which hides no Blocked", radarUnread, false, true, ["upstream radar"]],
  [
    "approvals, which hide no Blocked",
    ({ input }) => {
      input.facts.approvals.error = "HTTP 504";
    },
    false,
    true,
    ["approvals"],
  ],
  ["runs", ({ input, repo }) => void delete input.facts.runs.data?.[repo], true, true, ["runs"]],
  [
    "checks",
    ({ input }) => {
      input.facts.details.error = "HTTP 504";
    },
    true,
    true,
    ["checks"],
  ],
  ["the pull request and issue lists", keptLists, true, true, ["pull requests", "issues"]],
  ["the environment's resets", noResets, true, true, ["the environment's resets"]],
])("chips are a minimum only where a hidden row could be: %s", (_, edit, blocked, todo, gaps) => {
  const { view } = page("search", edit);
  expect(view.chips).toMatchObject({ blocked: { atLeast: blocked }, todo: { atLeast: todo } });
  expect(view.gaps.map(({ text }) => text)).toEqual(gaps);
});

it("keeps a held row on the page and out of every total", () => {
  const { view, home } = page("search", keptLists);
  const todo = view.overview.sections.find(({ id }) => id === "waiting");
  expect(todo?.held).toEqual({ text: "Pull requests not read", at: "2026-11-17T00:52:00Z" });
  expect(todo?.rows.map(({ id, held }) => [id, held])).toEqual([
    ["rollout:search", undefined],
    ["gate2:search", true],
    ["gate1:search", true],
  ]);
  expect(view.chips).toEqual({ blocked: { n: 1, atLeast: true }, todo: { n: 1, atLeast: true } });
  expect(home?.mark).toEqual({ kind: "count", count: 2, tone: "error" });
});

it("is never calm while a row is held, and marks a fork with only held rows as not read", () => {
  const { view, home } = page("storage", keptLists);
  expect(view.overview.sections.map(({ id, held }) => [id, !!held])).toEqual([["waiting", true]]);
  expect(view.overview).not.toHaveProperty("calm");
  expect(home?.mark).toEqual({ kind: "unread" });
});

it("counts a line of 1 across the fleet once on each fork it names", () => {
  const { snapshot } = page("legal", ({ input }) => critical(input, ["legal", "partition"]));
  const id = "security:dependabot:org.asynchttpclient:async-http-client";
  for (const [fork, link] of [
    ["legal", "https://github.com/Azure/osdu-spi-legal/security/dependabot"],
    ["partition", "https://github.com/Azure/osdu-spi-partition/security/dependabot/900"],
  ] as const) {
    const row = rowsOf(viewOf(snapshot, fork)).find((found) => found.id === id);
    expect(row).toMatchObject({
      part: "Critical alert",
      what: "async-http-client",
      status: [{ count: { n: 1, atLeast: false }, word: "critical" }],
      link: { url: link },
    });
    expect(row).not.toHaveProperty("notes");
    expect(viewOf(snapshot, fork).chips.todo.n).toBe(2);
  }
  expect(rowsOf(viewOf(snapshot, "schema")).some((found) => found.id === id)).toBe(false);
});

it("gives each fork due a template dispatch one To do row that opens Template", () => {
  const { view } = page("workflow");
  expect(rowsOf(view)[0]).toEqual({
    id: "rollout:workflow",
    part: "Template",
    icon: "layers",
    tone: "warn",
    what: "Template sync",
    notes: [{ text: "Template 1a4730d not synced yet" }],
    status: [{ count: { n: 1, atLeast: false }, word: "to dispatch" }],
    place: "template",
    deadline: expect.objectContaining({ at: "2026-11-17T08:00:00.000Z" }),
  });
});

it.each<[what: string, fork: string, edit: Edit, calm: string | undefined]>([
  ["nothing needs action", "file", clear, "clear"],
  ["a source was not read", "file", radarUnread, "partial"],
  ["the environment was not read", "file", noResets, "partial"],
  ["a row needs action", "search", () => undefined, undefined],
])("says the calm line only when %s", (_, fork, edit, calm) => {
  expect(page(fork, edit).view.overview.calm).toBe(calm);
});
