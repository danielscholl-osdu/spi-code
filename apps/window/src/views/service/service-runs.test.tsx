// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ServiceRow, type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readGenerated } from "../../../../../scripts/watch-generated.mjs";

const states = JSON.parse(readGenerated("service/states.json"));

function stateOf(name: string): ViewSnapshot {
  const { fork, service, lines, environment, fleet } = states[name];
  const body = ViewSnapshotSchema.parse(JSON.parse(readGenerated("service/snapshot-1116.json")));
  Object.assign(body, { provenance: [] });
  Object.assign(body.briefing, { lines, environment });
  Object.assign(body.briefing.today ?? {}, { fleet });
  body.services = (body.services ?? []).map((entry) => (entry.service === fork ? service : entry));
  return ViewSnapshotSchema.parse(body);
}

const pairs = (count: { n: number; atLeast: boolean }, word = "running") => [
  { count: { n: 1, atLeast: false }, word: "failing" },
  { count, word },
];

const zone = process.env.TZ;
let container: HTMLElement;
let unmount = async () => {};

async function mount(body: ViewSnapshot, id: string, row?: string) {
  const { default: ServicePage } = await import("./index.js");
  const { watchStore: watch } = await import("../../store/watch.js");
  watch.setState({ snapshot: { cursor: body.cursor, body } });
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<ServicePage id={id} tab="runs" row={row} store={watch} />));
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
}

const $ = <T extends Element = HTMLElement>(selector: string) =>
  container.querySelector<T>(selector);
const words = (element: Element | null | undefined) =>
  element?.textContent?.replace(/\s+/g, " ").trim();
const text = (selector: string) => words($(selector));
const cells = (row: string) =>
  ["where", "what", "status", "open", "when"].map((name) =>
    text(`[data-row="${row}"] > .yours-${name}`),
  );
const chips = () => {
  const tab = $('[data-tab="runs"]');
  return [...(tab?.querySelectorAll<HTMLElement>(".service-tab-count") ?? [])]
    .map(({ dataset: { tone = "grey", at }, firstChild }) =>
      [tone, firstChild?.textContent, ...(at ? [at] : [])].join(" "),
    )
    .concat(tab?.querySelector(".service-tab-gap") ? ["⚠"] : []);
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-11-17T01:06:12.682Z"));
  window.location.hash = "";
});
afterEach(async () => {
  await unmount();
  unmount = async () => {};
  vi.useRealTimers();
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

it("prints a red Main with its retry, then each workflow", async () => {
  await mount(stateOf("runsRetry"), "search", "main:search");
  expect(chips()).toEqual(["bad 2"]);
  expect([...container.querySelectorAll(".yours-head h2")].map(words)).toEqual([
    "Failed",
    "Workflows",
  ]);
  expect(cells("main:search")).toEqual([
    "Validation",
    "Environment timeoutDeploy and Test · Prove",
    "1failing1running",
    "Attempt 1↗Attempt 2↗",
    "20m ago",
  ]);
  expect(cells("workflow:1").slice(2)).toEqual(["Failed◐ Running", "Run↗Live run↗", "20m ago"]);
  const links = [
    ...container.querySelectorAll<HTMLAnchorElement>('[data-row="workflow:1"] .kit-link'),
  ];
  expect(links.map(({ href }) => href.split("/attempts/")[1])).toEqual(["1", "2"]);
  expect($('[data-row="workflow:1"] .service-bars > a')?.title).toMatch(
    /^Validation · running · .+ · attempt 2 · main$/,
  );
  expect($(".ask-about")).not.toBeNull();
  await act(async () => $(".upstream-opened .yours-place")?.click());
  expect(window.location.hash).toBe("#service/search/overview/main%3Asearch");
});

it.each<[string, Partial<ServiceRow>, string | undefined]>([
  ["a re-run adds", {}, "running"],
  ["no re-run adds", { retry: undefined }, undefined],
  ["a held row keeps", { held: true }, undefined],
  ["only a bound counts", { status: pairs({ n: 1, atLeast: true }) }, undefined],
  ["stands first", { status: pairs({ n: 1, atLeast: false }).slice(1) }, undefined],
  ["is not a run", { status: pairs({ n: 1, atLeast: false }, "failing") }, undefined],
])("gives the work tone to the second pair alone: one %s", async (_, edit, word) => {
  const body = stateOf("runsRetry");
  const runs = body.services?.find(({ service }) => service === "search")?.view?.runs;
  const row = runs?.sections[0]?.rows.find(({ id }) => id === "main:search");
  if (!row) throw new Error("No Failed row");
  Object.assign(row, edit);
  await mount(body, "search");
  expect(text('[data-row="main:search"] .yours-word-work')).toBe(word);
});

const PASSED = {
  result: "passed",
  running: { text: "running", at: "2026-11-17T01:04:00Z", as: "age" as const },
};
it.each<[string, Partial<ServiceRow>, string, string]>([
  [
    "draws Live run alone while nothing has a result",
    { link: undefined },
    "Failed◐ Running",
    "Live run↗",
  ],
  [
    "draws a row saved by 0.21.0 as it was",
    { states: undefined, link: undefined, live: undefined, ...PASSED },
    "passedrunning 2m",
    "",
  ],
])("%s", async (_, edit, status, open) => {
  const body = stateOf("runsRetry");
  const runs = body.services?.find(({ service }) => service === "search")?.view?.runs;
  const row = runs?.sections.flatMap(({ rows }) => rows).find(({ id }) => id === "workflow:1");
  if (!row) throw new Error("No Validation row");
  Object.assign(row, edit);
  await mount(ViewSnapshotSchema.parse(JSON.parse(JSON.stringify(body))), "search");
  expect(cells("workflow:1").slice(2, 4)).toEqual([status, open]);
});

it.each([
  ["UTC", "00:52"],
  ["Pacific/Kiritimati", "14:52"],
])("bands what is held in TZ=%s", async (tz, at) => {
  process.env.TZ = tz;
  vi.resetModules();
  await mount(stateOf("runsHeld"), "search", "main:search");
  expect(chips()).toEqual(["grey 1+", "⚠"]);
  expect([...container.querySelectorAll(".service-held")].map(words)).toEqual([
    `Runs not read · Showing the read from ${at}`,
    `Runs not read · Showing the read from ${at}`,
  ]);
  expect($(".ask-about, .upstream-opened .yours-place")).toBeNull();
  expect($('[data-row="workflow:5"] .yours-status .today-gap')).not.toBeNull();
});

it.each([
  [1, 1, true, ["bad 1 wide", "bad 1+ narrow", "grey 1+", "⚠"]],
  [1, 1, false, ["bad 1", "grey 1"]],
  [2, 0, true, ["bad 2+", "⚠"]],
])(
  "marks the part of a split chip a narrow bar leaves: %i red, %i grey",
  async (blocked, other, atLeast, drawn) => {
    const body = stateOf("runsRed");
    const runs = body.services?.find(({ service }) => service === "search")?.view?.runs;
    if (!runs) throw new Error("No Runs page");
    runs.chip = { blocked, other, atLeast };
    await mount(body, "search");
    expect(chips()).toEqual(drawn);
  },
);

it.each([
  ["runsRed", "search", 2],
  ["runsHeld", "search", "1+"],
  ["runsClean", "file", 0],
  ["red", "search", "1+"],
])("gives Find the tab's count: %s", async (name, id, count) => {
  const { runsTab } = await import("./runs.js");
  const snapshot = stateOf(name);
  const home = snapshot.services?.find(({ service }) => service === id)?.home;
  if (!home) throw new Error("No home");
  expect(runsTab.count?.({ id, home, snapshot })).toBe(count);
});

it.each(["Runs", "a view"])("reads a page saved without %s as not read", async (saved) => {
  const body = stateOf("runsRed");
  for (const service of body.services ?? []) {
    if (saved === "Runs") delete service.view?.runs;
    else delete service.view;
  }
  await mount(ViewSnapshotSchema.parse(body), "search");
  expect(chips()).toEqual(["⚠"]);
  expect(text(".service-runs")).toBe("Workflows not read");
});
