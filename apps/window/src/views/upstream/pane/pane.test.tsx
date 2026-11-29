// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { UpstreamPlace, UpstreamRow, ViewSnapshot } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readFixture } from "../../../../../../scripts/watch-generated.mjs";
import { watchStore } from "../../../store/watch.js";
import { fixtureLoader, installSpi } from "../../../test-utils/harness.js";
import UpstreamPane from "./index.js";
import { shown } from "./words.js";

const loadFixture = fixtureLoader(readFixture);
const initial = watchStore.getState();
let host: HTMLDivElement;
let unmount: () => Promise<void>;

async function render(body: ViewSnapshot | null, reading = false) {
  watchStore.setState({
    snapshot: body && { cursor: body.cursor, body },
    sweepRequest: reading ? { id: "r", previousSweep: null } : null,
  } as Partial<typeof initial>);
  await act(async () => root.render(<UpstreamPane />));
}

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  installSpi();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
});
afterEach(async () => {
  await unmount();
  watchStore.setState(initial, true);
});

const row = (change: Partial<UpstreamRow>): UpstreamRow => ({
  id: "row",
  icon: "upstream",
  where: { fork: "search" },
  what: { count: { n: 9, atLeast: true }, word: "commits" },
  status: [
    { count: { n: 1, atLeast: false }, word: "failed", section: "blocked" },
    { count: { n: 0, atLeast: true }, word: "to upgrade", section: "waiting" },
  ],
  ...change,
});

function snapshotOf(change: (place: UpstreamPlace) => void = () => {}) {
  const body = structuredClone(loadFixture("snapshot-1106.json"));
  if (!body.upstreamPlace) throw new Error("The fixture has no Upstream place");
  change(body.upstreamPlace);
  return body;
}

const queued = (change: Partial<UpstreamRow> = {}) =>
  snapshotOf((place) => {
    const { queued } = place.stages;
    queued.cell = {
      tone: "bad",
      value: { count: { n: 3, atLeast: false }, word: "stopped" },
      sub: [{ count: { n: 59, atLeast: true }, word: "commits" }],
      gaps: [],
    };
    queued.chips = { blocked: { n: 3, atLeast: false }, todo: { n: 5, atLeast: true } };
    queued.notes = ["Waiting for cascade on search."];
    queued.fork = { sections: [{ id: "blocked", label: "Blocked", rows: [row(change)] }] };
    place.opens = "queued";
  });

const text = (selector: string) =>
  [...host.querySelectorAll(selector)].map((node) => node.textContent);
const pressed = () =>
  [...host.querySelectorAll(".fleet-hit")].map((node) => node.getAttribute("aria-pressed"));
const click = (selector: string) =>
  act(async () => host.querySelector<HTMLElement>(selector)?.click());

it.each([
  [0, false, "0"],
  [0, true, "?"],
  [12, false, "12"],
  [12, true, "12+"],
])("draws %d, at least %s, as %s", (n, atLeast, drawn) => {
  expect(shown({ n, atLeast })).toBe(drawn);
});

it("opens on the place's stage and draws another stage's sheet when its cell is chosen", async () => {
  await render(queued());
  expect(pressed()).toEqual(["false", "true", "false"]);
  expect(text(".yours-head h2")).toEqual(["Blocked"]);
  expect(text(".today-filter-note")).toEqual(["Waiting for cascade on search."]);
  expect(text(".today-tab-count")).toEqual(["3 blocked", "5+ to do"]);
  await click('[data-station="open"] .fleet-hit');
  expect(pressed()).toEqual(["true", "false", "false"]);
  expect(text(".yours-head h2")).toEqual(["In review", "Backlog"]);
  expect(text(".today-tab-count")).toEqual([]);
  expect(text(".today-filter-note")).toEqual([]);
});

it("draws a row's counts, pairs and mark through Today's row", async () => {
  await render(queued({ gaps: [{ id: "g", text: "search's upstream queue" }] }));
  expect(text(".yours-what")).toEqual(["9+ commits"]);
  expect(text(".yours-n1")).toEqual(["1failed"]);
  expect(text(".yours-n2")).toEqual(["?to upgrade"]);
  expect(host.querySelector(".yours-status .today-gap")?.getAttribute("data-tip")).toBe(
    "Not read: search's upstream queue",
  );
});

it("marks a stage that was not read and says nothing was proved", async () => {
  await render(snapshotOf());
  await click('[data-station="synced"] .fleet-hit');
  expect(text('[data-station="synced"] .fleet-value')).toEqual(["? not read"]);
  expect(text(".today-calm")).toEqual(["No action found partial read"]);
});

it.each([
  ["a first read", null, true, ["Reading the fleet."]],
  [
    "a snapshot saved before the place",
    (({ upstreamPlace: _, ...old }) => old)(snapshotOf()),
    false,
    ["No action found partial read"],
  ],
] as const)("draws one line for %s", async (_, body, reading, line) => {
  await render(body, reading);
  expect(text(".today-calm")).toEqual(line);
  expect(host.querySelector(".fleet")).toBeNull();
});
