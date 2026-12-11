// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type SecurityCount,
  type SecurityPane,
  SecurityPaneSchema,
  type TemplateRuns,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { openSelection, parseRoute, setOpenSelection } from "../../app/navigation.js";
import { createSelectionStore } from "../../panels/selection.js";
import { createWatchStore } from "../../store/watch.js";
import { fixtureLoader, installSpi } from "../../test-utils/harness.js";
import Today from "../today/index.js";
import { ownAlerts } from "./Own.js";

const loadFixture = fixtureLoader(readFixture);
const security1116 = (): SecurityPane =>
  SecurityPaneSchema.parse(JSON.parse(readFixture("fixtures/watch/generated/security/1116.json")));
let harness: ReturnType<typeof installSpi>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.location.hash = "";
  harness = installSpi({ openExternal: async () => true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => setOpenSelection(null));
  await act(async () => root.unmount());
  container.remove();
  harness.restore();
  window.location.hash = "";
});

/** The 6 Nov sweep with osdu-spi's runs as core read them and the 16 Nov alerts. */
function snapshot(
  runs?: Readonly<Omit<TemplateRuns, "rows">> & { rows: readonly TemplateRuns["rows"][number][] },
  security: SecurityPane = security1116(),
): ViewSnapshot {
  const body = structuredClone(loadFixture("snapshot-1106.json"));
  const visual = body.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (visual?.kind !== "rollout") throw new Error("6 Nov has the rollout visual");
  if (runs) visual.runs = { ...runs, rows: [...runs.rows] };
  else delete visual.runs;
  body.security = security;
  return ViewSnapshotSchema.parse(body);
}

const store = (body: ViewSnapshot) => {
  const watch = createWatchStore(vi.fn(), createSelectionStore({ postMessage: vi.fn() }));
  watch.setState({ snapshot: { cursor: body.cursor, body } });
  return watch;
};

const own = (name: string) =>
  container.querySelector<HTMLElement>(`.template-own .yours-row[data-own="${name}"]`);

const RUN = {
  id: 1,
  workflow: "Validate",
  status: "completed",
  result: "success",
  at: "2026-11-06T10:00:00Z",
  url: "https://github.com/Azure/osdu-spi/actions/runs/1",
};
const READ = {
  source: "github",
  object: "repos/Azure/osdu-spi/actions/runs",
  observedAt: "2026-11-06T10:00:00Z",
  completeness: { kind: "complete" as const },
};

it.each([
  ["absent", undefined, "Not read", "osdu-spi's runs"],
  ["not-read", { state: "not-read", rows: [] }, "Not read", "osdu-spi's runs"],
  [
    "partial",
    { state: "partial", rows: [RUN], read: READ },
    "Older runs not read",
    "older osdu-spi runs",
  ],
] as const)(
  "an osdu-spi run list %s is a Backlog line that says not read, never 0",
  async (_name, runs, detail, gap) => {
    await act(async () => root.render(<Today store={store(snapshot(runs))} tab="template" />));
    const row = own("runs");
    expect(row?.closest("[data-section]")?.getAttribute("data-section")).toBe("can-wait");
    expect(row?.querySelector(".yours-what small")?.textContent).toBe(detail);
    expect(row?.querySelector(".yours-n1")?.textContent).toBe("?runs");
    expect(row?.querySelector(".today-gap")?.getAttribute("data-tip")).toBe(`Not read: ${gap}`);
  },
);

it.each([
  ["read", { state: "read", rows: [RUN], read: READ }],
  ["empty", { state: "empty", rows: [], read: READ }],
] as const)(
  "an osdu-spi run list %s draws no line: its runs are in the menu's Actions",
  async (_name, runs) => {
    await act(async () => root.render(<Today store={store(snapshot(runs))} tab="template" />));
    expect(own("runs")).toBeNull();
    expect(container.querySelector(".template-runs")).toBeNull();
  },
);

it("draws each of osdu-spi's alert tallies with + only from core's own flag for it", () => {
  expect(ownAlerts(security1116())).toEqual({ label: "Alerts", n: 13, high: 8, unread: false });
  const pane = scorecardOnly();
  expect(ownAlerts(pane)).toEqual({ label: "Scorecard alerts", n: 12, high: 8, unread: false });
  pane.unread = [{ repository: "osdu-spi", list: "dependabot", retained: false }];
  expect(ownAlerts(pane)).toEqual({ label: "Scorecard alerts", n: 12, high: 8, unread: true });
  tallies(pane, { n: 12, atLeast: true }, { n: 8, atLeast: true });
  expect(ownAlerts(pane)).toEqual({
    label: "Scorecard alerts",
    n: "12+",
    high: "8+",
    unread: true,
  });
  tallies(pane, { n: 12, atLeast: false }, { n: 8, atLeast: true });
  expect(ownAlerts(pane)).toMatchObject({ n: 12, high: "8+" });
  tallies(pane, { n: 1, atLeast: true }, { n: 0, atLeast: true });
  expect(ownAlerts(pane)).toMatchObject({ n: "1+", high: "?" });
  tallies(pane, { n: 1, atLeast: false }, { n: 0, atLeast: false });
  expect(ownAlerts(pane)).toMatchObject({ n: 1, high: 0 });
  tallies(pane, { n: 0, atLeast: true }, { n: 0, atLeast: true });
  expect(ownAlerts(pane)).toMatchObject({ n: "?", unread: true });
  tallies(pane, { n: 0, atLeast: false }, { n: 0, atLeast: false });
  pane.unread = [];
  expect(ownAlerts(pane)).toBeUndefined();
  expect(ownAlerts({ ...pane, read: false })).toMatchObject({ n: "?", unread: true });
  const before = scorecardOnly();
  for (const entry of before.repositories) {
    delete entry.open;
    delete entry.high;
  }
  expect(ownAlerts(before)).toMatchObject({ n: "?", unread: true });
});

const tallies = (pane: SecurityPane, open: SecurityCount, high: SecurityCount) => {
  const entry = pane.repositories.find(({ name }) => name === "osdu-spi");
  if (entry) Object.assign(entry, { open, high });
};

/** The live shape: osdu-spi's alerts all Scorecard's, in one lane the page does not open on. */
const scorecardOnly = () => {
  const pane = security1116();
  for (const lane of pane.lanes)
    if (lane.id !== "tests")
      lane.byRepository.rows = lane.byRepository.rows.filter(
        ({ repository }) => repository !== "osdu-spi",
      );
  tallies(pane, { n: 12, atLeast: false }, { n: 8, atLeast: false });
  return pane;
};

it.each([
  [{ n: 12, atLeast: true }, { n: 8, atLeast: true }, ["12+", "8+"]],
  [{ n: 1, atLeast: true }, { n: 0, atLeast: true }, ["1+", "?"]],
])(
  "draws a partial read of osdu-spi's alerts as at least, on both tallies",
  async (open, high, drawn) => {
    const pane = scorecardOnly();
    pane.unread = [{ repository: "osdu-spi", list: "dependabot", retained: false }];
    tallies(pane, open, high);
    await act(async () =>
      root.render(<Today store={store(snapshot(undefined, pane))} tab="template" />),
    );
    const row = own("alerts");
    expect([...(row?.querySelectorAll(".yours-status b") ?? [])].map((b) => b.textContent)).toEqual(
      drawn,
    );
  },
);

it("opens Security at osdu-spi's repository pile, in the lane that holds it, from its Alerts row", async () => {
  const pane = scorecardOnly();
  expect(pane.page.opens).not.toBe("tests");
  const watch = store(snapshot(undefined, pane));
  await act(async () => root.render(<Today store={watch} tab="template" />));
  const row = own("alerts");
  expect(row?.closest("[data-section]")?.getAttribute("data-section")).toBe("can-wait");
  expect(row?.querySelector(".yours-what")?.textContent).toBe("Scorecard alerts");
  expect([...(row?.querySelectorAll(".yours-status b") ?? [])].map((b) => b.textContent)).toEqual([
    "12",
    "8",
  ]);
  await act(async () => row?.querySelector<HTMLElement>(".yours-place")?.click());
  expect(parseRoute(window.location.hash)).toEqual({ kind: "today", tab: "security" });
  expect(openSelection()).toEqual({ kind: "repository", id: "osdu-spi" });
  await act(async () => root.render(<Today store={watch} tab="security" />));
  const pile = container.querySelector<HTMLElement>('[data-security-repository="osdu-spi"]');
  expect(pile?.hasAttribute("data-open")).toBe(true);
  expect(document.activeElement).toBe(pile);
  expect(container.querySelector('.security-views [aria-pressed="true"]')?.textContent).toBe(
    pane.views.repository,
  );
  expect(
    container
      .querySelector('.security-fig-row [aria-pressed="true"]')
      ?.closest("[data-lane]")
      ?.getAttribute("data-lane"),
  ).toBe("tests");
});
