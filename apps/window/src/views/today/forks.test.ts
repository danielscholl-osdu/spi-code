// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type ServiceHome,
  type TodayFleet,
  type TodayLine,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import { expect, it } from "vitest";
import current from "../../../../../fixtures/watch/snapshot-1106.json?raw";
import { type ForkCell, forkCells, pullsTotal, sortForks } from "./Forks.js";

const FORK = "legal";

type Work = NonNullable<NonNullable<ViewSnapshot["services"]>[number]["work"]>;
type State = { body: ViewSnapshot; fleet: TodayFleet; home: ServiceHome; work: Work };
type Change = (state: State) => void;

/** Legal as a fully read fork holding nothing, with no rows on Yours. */
function quiet(): State {
  const body = ViewSnapshotSchema.parse(JSON.parse(current));
  const fleet = body.briefing.today?.fleet;
  const service = body.services?.find(({ service }) => service === FORK);
  if (!fleet || !service?.home || !service.work)
    throw new Error("6 Nov has legal's home, its work and the fleet");
  const { home, work } = service;
  work.issues = {
    ...work.issues,
    read: true,
    partial: false,
    rows: [],
    split: { human: 0, sync: 0, other: 0, unclassified: 0 },
  };
  body.briefing.lines = [];
  home.mark = { kind: "check" };
  home.template = "current";
  delete home.templateAt;
  delete home.releasePr;
  delete home.next;
  for (const door of home.doors) Object.assign(door, { count: 0, prs: [], red: 0 });
  home.stations = (["upstream", "sync", "integration", "main"] as const).map((id) => ({
    id,
    state: id === "main" ? "green" : "ready",
    word: id === "main" ? "Green" : id === "upstream" ? "Sync current" : "None open",
  })) as ServiceHome["stations"];
  for (const figure of [...fleet.stations, ...fleet.doors]) figure.notRead = [];
  for (const figure of fleet.stations)
    Object.assign(figure, { inProgress: [], waitingOnClock: [] });
  return { body, fleet, home, work };
}

const station =
  (id: string, change: Partial<ServiceHome["stations"][number]>): Change =>
  ({ home }) =>
    Object.assign(home.stations.find((entry) => entry.id === id) ?? {}, change);
const door =
  (id: string, change: Partial<ServiceHome["doors"][number]>): Change =>
  ({ home }) =>
    Object.assign(home.doors.find((entry) => entry.id === id) ?? {}, change);
const notRead =
  (id: string): Change =>
  ({ fleet }) =>
    [...fleet.stations, ...fleet.doors].find((figure) => figure.id === id)?.notRead.push(FORK);
const waiting: Change = ({ fleet }) => {
  for (const figure of fleet.stations) figure.waitingOnClock.push(FORK);
};
const row =
  (column: string, word: string, section: TodayLine["section"] = "waiting"): Change =>
  ({ body }) => {
    const [line] = ViewSnapshotSchema.parse(JSON.parse(current)).briefing.lines ?? [];
    const [member] = line?.members ?? [];
    if (!line || !member) throw new Error("6 Nov has a row");
    body.briefing.lines?.push({
      ...line,
      section,
      status: [{ n: 1, word }],
      rollout: undefined,
      members: [{ ...member, fork: FORK, station: column }],
    } as TodayLine);
  };
const releasePr =
  (age: string | undefined, title = "Release the fork"): Change =>
  ({ home }) => {
    home.releasePr = {
      number: 9,
      url: "https://example.test/9",
      title,
      ...(age ? { age } : {}),
    } as never;
  };
/** Legal's open issues as core split them, read whole this sweep unless the read says otherwise. */
const issues =
  (
    split: Partial<NonNullable<Work["issues"]["split"]>>,
    read: Partial<Pick<Work["issues"], "read" | "partial" | "at">> = {},
  ): Change =>
  ({ work }) => {
    Object.assign(work.issues, read);
    work.issues.split = { human: 0, sync: 0, other: 0, unclassified: 0, ...split };
  };
const AT = "2026-11-06T08:15:00.000Z";
const capped = { partial: true };
const retained = { read: false, at: AT };
const issuesNotRead: Change = ({ work }) => {
  Object.assign(work.issues, { read: false, count: null });
  delete work.issues.split;
  delete work.issues.at;
};
const oldSnapshot: Change = ({ work }) => {
  delete work.issues.read;
  delete work.issues.split;
};
const noWork: Change = ({ body }) => {
  for (const service of body.services ?? []) if (service.service === FORK) delete service.work;
};
const noHome: Change = ({ body }) => {
  for (const service of body.services ?? []) if (service.service === FORK) delete service.home;
};

/** Legal's GitHub read put off: what the last good one found stays, marked by core as not all read. */
const putOff: Change = ({ fleet }) => {
  fleet.putOff = [FORK];
  for (const { id, notRead } of [...fleet.stations, ...fleet.doors])
    if (id !== "main") notRead.push(FORK);
};

/** A cell as drawn: ⚠ for its triangle, then its glyph and words, its tone in brackets. */
const words = ({ chip, value, age, unread, parts }: ForkCell) =>
  [
    unread ? "⚠" : "",
    chip
      ? `${chip.glyph ? `${chip.glyph} ` : ""}${chip.text} (${chip.tone})`
      : parts
        ? parts.map(({ kind, text }) => `${kind} ${text}`).join(" ")
        : value,
    age ? `· ${age}` : "",
  ]
    .filter(Boolean)
    .join(" ");

const PR = { number: 3, url: "https://example.test/3" };
/** The PR's open row, opened 45 minutes before the sweep. */
const openedBefore: Change = ({ body, work }) => {
  const sweptAt = Date.parse(body.briefing.sweptAt ?? "");
  work.pulls.rows.push({
    ...PR,
    title: "Integrate upstream",
    head: "release/upstream",
    base: "main",
    createdAt: new Date(sweptAt - 45 * 60_000).toISOString(),
    state: "open",
    draft: false,
    labels: [],
    checks: { state: "failing", passed: 0, failed: ["deploy"] },
  });
};
/** The overview row a stopped cascade names: its failed run and the issue it opened. */
const failedRun: Change = ({ home }) => {
  home.overview.push({
    id: "gate2:legal",
    section: "blocked",
    headline: "Cascade Integration failed",
    cause: "The cascade run failed.",
    steps: ["Open the failed run."],
    links: [
      { kind: "run", label: "Run 42329186322", url: "https://example.test/runs/42329186322" },
      { kind: "issue", label: "Issue #71", url: "https://example.test/issues/71" },
    ],
    age: "2h",
  } as never);
  Object.assign(home.stations.find(({ id }) => id === "integration") ?? {}, { row: "gate2:legal" });
};
/** Open issues held from a snapshot stored before the sync count, which counted them in other. */
const legacyIssues =
  (labels: string[][], split: { human: number; other: number }): Change =>
  ({ work }) => {
    work.issues.rows = labels.map((names, at) => ({
      number: 80 + at,
      url: `https://example.test/issues/${80 + at}`,
      title: "Issue",
      state: "open",
      labels: names,
    }));
    work.issues.split = { ...split, unclassified: 0 };
  };
const templateAt =
  (sha: string, behind: number, template: ServiceHome["template"] = "behind"): Change =>
  ({ home }) => {
    home.template = template;
    home.templateAt = { sha, behind, target: "77e1a05cafe" };
  };
const nextVersion =
  (next: string): Change =>
  ({ home }) => {
    home.next = next;
    home.bump = "patch";
  };

it.each<[string, keyof ReturnType<typeof forkCells>, Change[], string]>([
  ["current", "upstream", [], "0 behind"],
  [
    "behind",
    "upstream",
    [station("upstream", { state: "waiting-on-clock", word: "13 behind · sync" })],
    "13 behind",
  ],
  [
    "stopped",
    "upstream",
    [station("upstream", { state: "stopped", word: "Halted" })],
    "✕ Blocked (bad)",
  ],
  [
    "syncing",
    "upstream",
    [station("upstream", { state: "in-progress", word: "Syncing" })],
    "◐ Running (work)",
  ],
  ["not read", "upstream", [notRead("upstream")], "⚠ ?"],
  [
    "behind when its read was put off",
    "upstream",
    [station("upstream", { state: "waiting-on-clock", word: "13 behind · sync" }), putOff],
    "⚠ 13+ behind",
  ],
  [
    "behind when its read failed",
    "upstream",
    [station("upstream", { state: "waiting-on-clock", word: "13 behind" }), notRead("upstream")],
    "⚠ ?",
  ],
  ["not behind when its read was put off", "upstream", [putOff], "⚠ ?"],
  [
    "a backlog put off",
    "backlog",
    [issues({ human: 2 }), door("dependabot", { count: 1, prs: [PR] }), putOff],
    "⚠ dependabot 1+ other ? human 2+",
  ],
  ["an empty backlog put off", "backlog", [putOff], "⚠ dependabot ? other ? issue ?"],
  ["not read by its own word", "upstream", [station("upstream", { word: "not read" })], "⚠ ?"],
  [
    "stopped, the rest not read",
    "upstream",
    [station("upstream", { state: "stopped" }), notRead("upstream")],
    "⚠ ✕ Blocked (bad)",
  ],
  ["no home", "upstream", [noHome], "⚠ ?"],
  ["none", "sync", [], "0"],
  ["open", "sync", [station("sync", { state: "waiting-on-person", pr: PR })], "1"],
  ["open, not read", "sync", [station("sync", { pr: PR }), notRead("sync")], "⚠ 1+"],
  ["not read", "sync", [notRead("sync")], "⚠ ?"],
  ["to upgrade", "sync", [row("sync", "to upgrade")], "Upgrade (line)"],
  ["to review", "integration", [row("integration", "to review")], "Review (line) · 21h"],
  [
    "didn't start",
    "integration",
    [row("integration", "didn't start")],
    "Didn't start (warn) · 21h",
  ],
  ["failing", "integration", [row("integration", "failing")], "✕ Failing (bad) · 21h"],
  [
    "a stopped cascade with no PR",
    "integration",
    [station("integration", { state: "stopped" })],
    "✕ Blocked (bad)",
  ],
  [
    "a stopped cascade with its PR",
    "integration",
    [station("integration", { state: "stopped", pr: PR })],
    "✕ Failing (bad)",
  ],
  [
    "a red PR, aged from when it opened",
    "integration",
    [station("integration", { state: "stopped", pr: PR }), openedBefore],
    "✕ Failing (bad) · 45m",
  ],
  [
    "a stopped cascade, aged from its failed run",
    "integration",
    [station("integration", { state: "stopped" }), failedRun],
    "✕ Blocked (bad) · 2h",
  ],
  [
    "an older snapshot's upstream-sync issue",
    "backlog",
    [legacyIssues([["upstream-sync", "validated"], ["bug"]], { human: 0, other: 2 })],
    "sync 1 issue 1",
  ],
  [
    "an older snapshot's human-required upstream-sync issue",
    "backlog",
    [legacyIssues([["upstream-sync", "human-required"]], { human: 1, other: 0 })],
    "human 1",
  ],
  ["blocked", "integration", [row("integration", "failing", "blocked")], "✕ Blocked (bad) · 21h"],
  [
    "checks running",
    "integration",
    [station("integration", { state: "in-progress" })],
    "◐ Running (work)",
  ],
  [
    "checks running, not read",
    "integration",
    [station("integration", { state: "in-progress", pr: PR }), notRead("integration")],
    "⚠ 1+",
  ],
  ["waiting", "integration", [waiting], "Waiting"],
  ["waiting is Integration's alone", "sync", [waiting], "0"],
  ["passing", "main", [], "✓ Passing (ok)"],
  ["failing", "main", [station("main", { state: "stopped", word: "Red" })], "✕ Failing (bad)"],
  ["building", "main", [station("main", { state: "in-progress" })], "◐ Running (work)"],
  ["not read", "main", [notRead("main")], "⚠ ?"],
  ["not read, with a human-required issue", "main", [notRead("main"), issues({ human: 1 })], "⚠ ?"],
  ["verified on the target", "template", [], "✓ Latest (ok)"],
  ["on the target, not yet verified", "template", [templateAt("77e1a05", 0)], "✓ Latest (ok)"],
  ["on an older commit", "template", [templateAt("1abbfc6cafe", 3)], "1abbfc6"],
  [
    "behind with no marker read",
    "template",
    [templateAt("1abbfc6", 3), ({ home }) => delete home.templateAt],
    "⚠ ?",
  ],
  ["position not read", "template", [templateAt("1abbfc6", 3, "unknown")], "⚠ ?"],
  ["to approve", "template", [row("template", "to approve")], "Approve (line)"],
  ["not read", "template", [notRead("template")], "⚠ ?"],
  ["none", "release", [], "0"],
  [
    "its version and age",
    "release",
    [door("release", { count: 1, prs: [PR] }), releasePr("11d 2h"), nextVersion("2.0.1")],
    "2.0.1 · 11d",
  ],
  [
    "no version read",
    "release",
    [door("release", { count: 1, prs: [PR] }), releasePr("11d 2h")],
    "Open · 11d",
  ],
  [
    "the version its title names",
    "release",
    [door("release", { count: 1, prs: [PR] }), releasePr("11d 2h", "chore: release 2.1.0")],
    "2.1.0 · 11d",
  ],
  [
    "the version core proposes over its title",
    "release",
    [
      door("release", { count: 1, prs: [PR] }),
      releasePr("11d 2h", "chore: release 2.1.0"),
      nextVersion("2.0.1"),
    ],
    "2.0.1 · 11d",
  ],
  [
    "age not read",
    "release",
    [door("release", { count: 1, prs: [PR] }), releasePr(undefined)],
    "⚠ 1",
  ],
  ["a release PR its count missed", "release", [releasePr(undefined)], "⚠ ?"],
  ["not read", "release", [notRead("release")], "⚠ ?"],
  ["none", "backlog", [], "0"],
  ["three Dependabot PRs", "backlog", [door("dependabot", { count: 3 })], "dependabot 3"],
  [
    "Dependabot held, not read",
    "backlog",
    [door("dependabot", { count: 3 }), notRead("dependabot")],
    "⚠ dependabot 3+",
  ],
  [
    "a null Dependabot count",
    "backlog",
    [door("dependabot", { count: null, prs: [] })],
    "⚠ dependabot ?",
  ],
  ["other PRs not read", "backlog", [notRead("other")], "⚠ other ?"],
  [
    "PRs, then issues by kind",
    "backlog",
    [
      door("dependabot", { count: 2 }),
      door("other", { count: 1, prs: [PR] }),
      issues({ human: 1, sync: 1, other: 1 }),
    ],
    "dependabot 2 other 1 human 1 sync 1 issue 1",
  ],
  ["an upstream sync issue", "backlog", [issues({ sync: 1 })], "sync 1"],
  ["capped, human seen", "backlog", [issues({ human: 2 }, capped)], "⚠ human 2+"],
  ["capped, no human seen", "backlog", [issues({ other: 3 }, capped)], "⚠ issue 3+"],
  ["one unclassified", "backlog", [issues({ other: 2, unclassified: 1 })], "⚠ issue 2+"],
  ["retained", "backlog", [issues({ human: 1, other: 2 }, retained)], "⚠ human 1 issue 2"],
  [
    "retained from a capped read",
    "backlog",
    [issues({ human: 1 }, { ...retained, ...capped })],
    "⚠ human 1+",
  ],
  ["retained, none", "backlog", [issues({}, retained)], "⚠ issue ?"],
  ["issues not read", "backlog", [issuesNotRead], "⚠ issue ?"],
  ["an old snapshot's", "backlog", [oldSnapshot], "⚠ issue ?"],
  ["no work", "backlog", [noWork], "⚠ issue ?"],
])("%s: the %s cell", (_case, column, changes, expected) => {
  const state = quiet();
  for (const change of changes) change(state);
  expect(words(forkCells(state.body, state.fleet, FORK)[column])).toBe(expected);
});

const group = ({ body, fleet }: State) => {
  fleet.forks = { ...fleet.forks, yours: [], rest: { ...fleet.forks.rest, forks: [FORK] } };
  const { holding, unread, quiet } = sortForks(body, fleet);
  return holding.length ? "holding" : unread.length ? "unread" : quiet.length ? "quiet" : "none";
};

it.each<[string, Change[], string]>([
  ["nothing", [], "quiet"],
  ["a release PR", [door("release", { count: 1, prs: [PR] }), releasePr("2d")], "quiet"],
  ["a row", [row("template", "to review")], "holding"],
  [
    "a dispatch owed to it",
    [
      ({ body }) => {
        const line = ViewSnapshotSchema.parse(JSON.parse(current)).briefing.lines?.find(
          ({ rollout }) => rollout,
        );
        if (!line) throw new Error("6 Nov has its rollout row");
        body.briefing.lines = [{ ...line, members: [], forks: [FORK] }];
      },
    ],
    "holding",
  ],
  ["a Dependabot PR", [door("dependabot", { count: 1 })], "holding"],
  ["one human-required issue", [issues({ human: 1 })], "holding"],
  ["a human-required issue and Main not read", [issues({ human: 1 }), notRead("main")], "holding"],
  [
    "an other issue and a release PR",
    [issues({ other: 1 }), door("release", { count: 1, prs: [PR] }), releasePr("2d")],
    "holding",
  ],
  ["an upstream sync issue", [issues({ sync: 1 })], "holding"],
  ["a human-required issue under a cap", [issues({ human: 1 }, capped)], "holding"],
  ["capped issues with no human one seen", [issues({ other: 2 }, capped)], "holding"],
  ["an issue whose labels were cut", [issues({ unclassified: 1 })], "unread"],
  ["a retained human-required issue", [issues({ human: 1 }, retained)], "unread"],
  ["a put-off human-required issue", [issues({ human: 1 }), putOff], "unread"],
  [
    "retained issues and a Dependabot PR",
    [issues({ human: 1 }, retained), door("dependabot", { count: 1 })],
    "holding",
  ],
  ["its issues not read", [issuesNotRead], "unread"],
  ["an old snapshot's issues", [oldSnapshot], "unread"],
  ["no work", [noWork], "unread"],
  ["a station not read", [notRead("main")], "unread"],
  ["a door not read", [notRead("release")], "unread"],
  ["no home", [noHome], "unread"],
])("a fork with %s is sorted", (_case, changes, expected) => {
  const state = quiet();
  for (const change of changes) change(state);
  expect(group(state)).toBe(expected);
});

const OTHER = "file";
/** Two forks, both read: legal holds 3 open pull requests and file holds 4. */
function two(): State & { other: ServiceHome } {
  const state = quiet();
  const other = state.body.services?.find(({ service }) => service === OTHER)?.home;
  if (!other) throw new Error("6 Nov has file's home");
  for (const door of other.doors) Object.assign(door, { count: 0, prs: [] });
  state.home.openPrTotal = 3;
  other.openPrTotal = 4;
  state.fleet.gaps = [];
  state.fleet.forks = {
    ...state.fleet.forks,
    yours: [FORK],
    rest: { ...state.fleet.forks.rest, forks: [OTHER] },
  };
  return { ...state, other };
}
const pullsGap =
  (...forks: string[]): Change =>
  ({ fleet }) => {
    fleet.gaps = forks.map((fork) => ({
      id: fork,
      fork,
      parts: ["pulls"],
      text: `${fork}'s pulls`,
    }));
  };
const everyDoor =
  (...forks: string[]): Change =>
  ({ fleet }) => {
    for (const figure of fleet.doors) figure.notRead = forks;
  };

it.each<[string, Change[], string]>([
  ["every fork read", [], "7"],
  ["a fork whose pulls were not read", [pullsGap(FORK)], "4+"],
  ["a fork with a door not read", [notRead("dependabot")], "4+"],
  ["a fork with a station's pull requests not read", [notRead("sync")], "4+"],
  ["a fork with a door's count missing", [door("other", { count: null })], "4+"],
  ["a fork whose total core did not send", [({ home }) => delete home.openPrTotal], "4+"],
  ["Upstream alone not read", [notRead("upstream")], "7"],
  ["a fork whose pulls were put off", [pullsGap(FORK), putOff], "7+"],
  [
    "put off with none held",
    [
      putOff,
      ({ home }) => Object.assign(home, { openPrTotal: 0 }),
      (state) => Object.assign((state as ReturnType<typeof two>).other, { openPrTotal: 0 }),
    ],
    "?",
  ],
  ["no fork's pulls read", [pullsGap(FORK, OTHER)], "?"],
  ["no fork's doors read", [everyDoor(FORK, OTHER)], "?"],
])("the Forks total reads %s", (_case, changes, expected) => {
  const state = two();
  for (const change of changes) change(state);
  expect(`${pullsTotal(state.body, state.fleet)}`).toBe(expected);
});
