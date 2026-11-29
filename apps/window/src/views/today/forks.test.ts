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

type State = { body: ViewSnapshot; fleet: TodayFleet; home: ServiceHome };
type Change = (state: State) => void;

/** Legal as a fully read fork holding nothing, with no rows on Yours. */
function quiet(): State {
  const body = ViewSnapshotSchema.parse(JSON.parse(current));
  const fleet = body.briefing.today?.fleet;
  const service = body.services?.find(({ service }) => service === FORK);
  if (!fleet || !service?.home) throw new Error("6 Nov has legal's home and the fleet");
  const { home } = service;
  body.briefing.lines = [];
  home.mark = { kind: "check" };
  delete home.releasePr;
  for (const door of home.doors) Object.assign(door, { count: 0, prs: [], red: 0 });
  home.stations = (["upstream", "sync", "integration", "main"] as const).map((id) => ({
    id,
    state: id === "main" ? "green" : "ready",
    word: id === "main" ? "Green" : id === "upstream" ? "Sync current" : "None open",
  })) as ServiceHome["stations"];
  for (const figure of [...fleet.stations, ...fleet.doors]) figure.notRead = [];
  for (const figure of fleet.stations)
    Object.assign(figure, { inProgress: [], waitingOnClock: [] });
  return { body, fleet, home };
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
  (age: string | undefined): Change =>
  ({ home }) => {
    home.releasePr = { number: 9, url: "https://example.test/9", ...(age ? { age } : {}) } as never;
  };
const noHome: Change = ({ body }) => {
  for (const service of body.services ?? []) if (service.service === FORK) delete service.home;
};

/** A cell as drawn: ⚠ for its triangle, then its glyph and words, its tone in brackets. */
const words = ({ chip, value, age, unread }: ForkCell) =>
  [
    unread ? "⚠" : "",
    chip ? `${chip.glyph ? `${chip.glyph} ` : ""}${chip.text} (${chip.tone})` : value,
    age ? `· ${age}` : "",
  ]
    .filter(Boolean)
    .join(" ");

const PR = { number: 3, url: "https://example.test/3" };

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
    "✕ Stopped (bad)",
  ],
  [
    "syncing",
    "upstream",
    [station("upstream", { state: "in-progress", word: "Syncing" })],
    "◐ Running (work)",
  ],
  ["not read", "upstream", [notRead("upstream")], "⚠ ?"],
  ["not read by its own word", "upstream", [station("upstream", { word: "not read" })], "⚠ ?"],
  [
    "stopped, the rest not read",
    "upstream",
    [station("upstream", { state: "stopped" }), notRead("upstream")],
    "⚠ ✕ Stopped (bad)",
  ],
  ["no home", "upstream", [noHome], "⚠ ?"],
  ["none", "sync", [], "0"],
  ["open", "sync", [station("sync", { state: "waiting-on-person", pr: PR })], "1"],
  ["open, not read", "sync", [station("sync", { pr: PR }), notRead("sync")], "⚠ 1+"],
  ["not read", "sync", [notRead("sync")], "⚠ ?"],
  ["to upgrade", "sync", [row("sync", "to upgrade")], "To upgrade (warn)"],
  ["to review", "integration", [row("integration", "to review")], "To review (warn)"],
  ["failing", "integration", [row("integration", "failing")], "! Failing (warn)"],
  [
    "stopped without a row",
    "integration",
    [station("integration", { state: "stopped" })],
    "! Failing (warn)",
  ],
  ["blocked", "integration", [row("integration", "failing", "blocked")], "✕ Failing (bad)"],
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
  ["none", "template", [], "0"],
  ["to approve", "template", [row("template", "to approve")], "To approve (warn)"],
  ["open", "template", [door("template", { count: 1, prs: [PR] })], "1"],
  ["not read", "template", [notRead("template")], "⚠ ?"],
  ["null count", "template", [door("template", { count: null })], "⚠ ?"],
  ["none", "release", [], "0"],
  [
    "one with its age",
    "release",
    [door("release", { count: 1, prs: [PR] }), releasePr("11d 2h")],
    "1 · 11d",
  ],
  [
    "age not read",
    "release",
    [door("release", { count: 1, prs: [PR] }), releasePr(undefined)],
    "⚠ 1",
  ],
  ["a release PR its count missed", "release", [releasePr(undefined)], "⚠ ?"],
  ["not read", "release", [notRead("release")], "⚠ ?"],
  ["none", "dependabot", [], "0"],
  ["three", "dependabot", [door("dependabot", { count: 3 })], "3"],
  [
    "some held, not read",
    "dependabot",
    [door("dependabot", { count: 3 }), notRead("dependabot")],
    "⚠ 3+",
  ],
  ["null count", "dependabot", [door("dependabot", { count: null, prs: [] })], "⚠ ?"],
  ["not read", "other", [notRead("other")], "⚠ ?"],
  ["no home", "other", [noHome], "⚠ ?"],
])("%s: the %s cell", (_case, column, changes, expected) => {
  const state = quiet();
  for (const change of changes) change(state);
  expect(words(forkCells(state.body, state.fleet, FORK)[column])).toBe(expected);
});

const group = ({ body, fleet }: State) => {
  fleet.forks = { ...fleet.forks, yours: [], rest: { ...fleet.forks.rest, forks: [FORK] } };
  const { holding, unread, folded } = sortForks(body, fleet);
  return holding.length ? "holding" : unread.length ? "unread" : folded.length ? "folded" : "none";
};

it.each<[string, Change[], string]>([
  ["nothing", [], "folded"],
  ["a release PR", [door("release", { count: 1, prs: [PR] }), releasePr("2d")], "folded"],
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
  ["no fork's pulls read", [pullsGap(FORK, OTHER)], "?"],
  ["no fork's doors read", [everyDoor(FORK, OTHER)], "?"],
])("the Forks total reads %s", (_case, changes, expected) => {
  const state = two();
  for (const change of changes) change(state);
  expect(`${pullsTotal(state.body, state.fleet)}`).toBe(expected);
});
