// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type TemplateProjection,
  type TemplateRuns,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { openSelection, setOpenSelection } from "../../app/navigation.js";
import { createSelectionStore } from "../../panels/selection.js";
import { createWatchStore } from "../../store/watch.js";
import { fixtureLoader, installSpi } from "../../test-utils/harness.js";
import Today from "../today/index.js";

const loadFixture = fixtureLoader(readFixture);
type Engineering = NonNullable<ViewSnapshot["briefing"]["places"]>[number];
type State = Partial<TemplateProjection> & { noPr?: string[] };
/** The mock's six states on the 6 Nov fleet, with every optional field the tab draws. */
const states: { states: Record<string, State> } = JSON.parse(
  readFileSync(resolve("apps/window/src/views/template/states-1210.json"), "utf8"),
);
const sweep1116: { visual: Engineering["visual"] } = JSON.parse(
  readFileSync(resolve("apps/window/src/views/template/rollout-1116.json"), "utf8"),
);
const projection1116 = JSON.parse(
  readFileSync(resolve("apps/window/src/views/template/projection-1116.json"), "utf8"),
) as { projection: TemplateProjection; runs: TemplateRuns };
let harness: ReturnType<typeof installSpi>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setOpenSelection(null);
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
});

/** The 6 Nov snapshot with one of the mock's states as core's projection. */
function inState(name: string, edit: (projection: TemplateProjection) => void = () => {}) {
  const body = structuredClone(loadFixture("snapshot-1106.json"));
  const visual = body.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (visual?.kind !== "rollout" || !visual.projection) throw new Error("6 Nov has a projection");
  const { noPr = [], ...state } = structuredClone(states.states[name] ?? {});
  visual.projection = { ...visual.projection, ...state };
  edit(visual.projection);
  for (const service of body.services ?? [])
    if (noPr.includes(service.service))
      for (const door of service.home?.doors ?? []) if (door.id === "template") door.prs = [];
  for (const line of body.briefing.lines ?? [])
    for (const member of line.rollout ? line.members : [])
      if (noPr.includes(member.fork)) delete member.primary;
  return ViewSnapshotSchema.parse(body);
}

async function mount(body: ViewSnapshot) {
  const selection = createSelectionStore({ postMessage: vi.fn() });
  const store = createWatchStore(vi.fn(), selection);
  store.setState({ snapshot: { cursor: body.cursor, body } });
  await act(async () => root.render(<Today store={store} tab="template" />));
}

const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const section = (stage: string) =>
  container.querySelector<HTMLElement>(
    `.rollout-forks :is(section, details)[data-stage="${stage}"]`,
  );
const rowsIn = (stage: string) =>
  [...(section(stage)?.querySelectorAll<HTMLElement>(".rollout-row") ?? [])].map(
    ({ dataset }) => dataset.fork,
  );
const focusable = (element: Element) =>
  element instanceof HTMLButtonElement ||
  element instanceof HTMLAnchorElement ||
  element.getAttribute("tabindex") === "0";

it("lets the keyboard reach each status fact and track segment, each with its words", async () => {
  await mount(inState("waves"));
  const facts = all(".rollout-fact");
  expect(facts.map(({ dataset }) => dataset.fact)).toEqual(["sync", "lanes", "target"]);
  for (const fact of facts) expect(focusable(fact)).toBe(true);
  expect(facts.map((fact) => fact.getAttribute("aria-label"))).toEqual([
    expect.stringMatching(/^Next sync \w{3} \d\d:\d\d\. Sync Template re-pushes/),
    "Lanes: 0 of 5 busy",
    "Target v2.0.0 +9",
  ]);
  expect(facts[0]?.hasAttribute("data-hot")).toBe(true);
  const segments = all(".rollout-seg");
  expect(segments.map((segment) => segment.getAttribute("aria-label"))).toEqual([
    "1 Deliver: crs-conversion",
    "7 Review: storage, indexer, search, workflow, indexer-queue, unit, crs-catalog",
    "5 Current: partition, entitlements, legal, schema, file",
  ]);
  for (const segment of segments) expect(focusable(segment)).toBe(true);
  await act(async () => segments[1]?.click());
  expect(document.activeElement).toBe(section("Review")?.querySelector("[data-head]"));
  await act(async () => segments[2]?.click());
  expect(container.querySelector<HTMLDetailsElement>("details.rollout-current")?.open).toBe(true);
  expect(document.activeElement).toBe(container.querySelector(".rollout-current summary"));
});

it("names every row icon by its word, and marks the wave an ordering rule holds", async () => {
  await mount(inState("stop"));
  const marks = all(".rollout-forks .rollout-mark");
  expect(marks.length).toBeGreaterThan(0);
  for (const mark of marks) {
    expect(mark.getAttribute("role")).toBe("img");
    expect(mark.getAttribute("aria-label")).toBe(mark.getAttribute("title"));
    expect(mark.getAttribute("aria-label")).toBeTruthy();
  }
  const words = (fork: string) =>
    all(`.rollout-row[data-fork="${fork}"] .rollout-mark`).map((mark) => mark.title);
  expect(words("storage")).toEqual(["Main red", "Merged"]);
  expect(words("indexer")).toEqual(["Main running", "Merged"]);
  expect(words("search")).toEqual(["Required checks green", "Needs review"]);
  expect(words("crs-conversion")).toEqual([]);
  await act(async () => root.unmount());
  root = createRoot(container);
  await mount(inState("waves"));
  const wave = container.querySelector<HTMLElement>('[data-fork="search"] .rollout-wave');
  expect(wave?.hasAttribute("data-after")).toBe(true);
  expect(wave?.getAttribute("aria-label")).toBe(
    "Wave 3: merges after storage and indexer are settled",
  );
  expect(
    container.querySelector('[data-fork="storage"] .rollout-wave')?.getAttribute("aria-label"),
  ).toBe("Wave 2");
});

it("draws a section's shared note once on its header, not on each row", async () => {
  await mount(
    inState("deliver", (projection) => {
      projection.sections = [];
      projection.stages = projection.stages?.map((stage) => ({ ...stage, note: "PR carries +6" }));
    }),
  );
  const head = section("Deliver")?.querySelector(".rollout-section-note");
  expect(head?.textContent).toBe("PR carries +6");
  expect(all('.rollout-row[data-stage="Deliver"] .rollout-tag')).toHaveLength(0);
  await act(async () => root.unmount());
  root = createRoot(container);
  await mount(inState("stop"));
  expect(section("Review")?.querySelector(".rollout-section-note")?.textContent).toBe(
    "held by the stop",
  );
  expect(
    section("Review")
      ?.querySelector(".rollout-section-note [role=img]")
      ?.getAttribute("aria-label"),
  ).toBe("Held");
  expect(
    all('.rollout-row[data-stage="Review"] .rollout-tag').map(({ textContent }) => textContent),
  ).toEqual(["own diff"]);
});

it("folds Current to one line with its count and its notes tallied", async () => {
  await mount(inState("current"));
  const fold = container.querySelector<HTMLDetailsElement>("details.rollout-current");
  expect(fold?.open).toBe(false);
  expect(fold?.querySelector(".rollout-count")?.textContent).toBe("13");
  expect(fold?.querySelector(".rollout-section-note")?.textContent).toBe(
    "10 unvalidated · 3 template only ahead",
  );
  expect(all(".rollout-row")).toHaveLength(0);
  expect(container.querySelector(".rollout-none")?.textContent).toBe(
    "Nothing past the forks' markers",
  );
  expect(container.querySelector(".rollout-move h3")?.textContent).toBe("Rollout done");
  expect(container.querySelector(".rollout-move button.btn, .rollout-move [disabled]")).toBeNull();
});

it("sits a fork core could not read in Not read, never in Current", async () => {
  await mount(
    inState("current", (projection) => {
      projection.stages = projection.stages?.map((stage) =>
        stage.service === "legal"
          ? { service: "legal", stage: "Not read", note: "Evidence" }
          : stage,
      );
    }),
  );
  expect(rowsIn("Not read")).toEqual(["legal"]);
  expect(section("Current")?.textContent).not.toContain("legal");
  expect(section("Current")?.querySelector(".rollout-count")?.textContent).toBe("12");
  expect(container.querySelector('[data-fork="legal"] .rollout-tag')?.textContent).toBe(
    "not read · Evidence ›",
  );
});

it("draws an old snapshot without the optional facts and without errors", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const old = loadFixture("snapshot-1106.json");
  await mount(old);
  expect(container.querySelector(".rollout-status")).toBeNull();
  expect(container.querySelector(".template-version")).toBeNull();
  expect(container.querySelector(".rollout-changes")).toBeNull();
  expect(rowsIn("Review")).toHaveLength(13);
  expect(container.querySelector(".rollout-move h3")?.textContent).toBe("Nothing ready yet");
  expect(container.querySelector('[data-fork="legal"] .rollout-pr a')?.textContent).toBe("#66");
  await act(async () => root.unmount());
  root = createRoot(container);
  const body = structuredClone(old);
  const engineering = body.briefing.places?.find(({ place }) => place === "engineering");
  if (!engineering) throw new Error("6 Nov has the engineering place");
  const visual = structuredClone(sweep1116.visual);
  engineering.visual = visual;
  await mount(ViewSnapshotSchema.parse(body));
  expect(container.querySelector(".rollout")).toBeNull();
  if (visual?.kind !== "rollout") throw new Error("16 Nov is a rollout");
  visual.projection = structuredClone(projection1116.projection);
  await act(async () => root.unmount());
  root = createRoot(container);
  await mount(ViewSnapshotSchema.parse(body));
  expect(container.querySelector(".rollout-forks")).toBeNull();
  expect(container.querySelector(".template-own")).not.toBeNull();
  expect(errors).not.toHaveBeenCalled();
  errors.mockRestore();
});

it("opens an old rung route at that fork's row in place, and gives focus back when it closes", async () => {
  setOpenSelection({ kind: "rung", id: "indexer" });
  await mount(inState("waves"));
  const head = container.querySelector<HTMLElement>('.rollout-fork[data-rung="indexer"]');
  expect(head?.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(head);
  const body = container.querySelector(".rollout-body");
  expect(body?.querySelector(".rollout-pull dd code")?.textContent).toBeTruthy();
  expect(container.querySelectorAll(".popover")).toHaveLength(0);
  await act(async () =>
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  expect(openSelection()).toBeNull();
  expect(container.querySelector(".rollout-body")).toBeNull();
  expect(document.activeElement).toBe(head);
  setOpenSelection({ kind: "rung", id: "partition" });
  await act(async () => {});
  expect(container.querySelector<HTMLDetailsElement>("details.rollout-current")?.open).toBe(true);
});

it("draws the move with its links and Ask about this, and no button before M4", async () => {
  await mount(inState("stop"));
  const move = container.querySelector(".rollout-move");
  expect(move?.querySelector("h3")?.textContent).toBe("Fix storage forward in osdu-spi");
  expect(move?.querySelector("p")?.textContent).toBe(
    "Deploy and Test failed in storage's own suite",
  );
  expect([...(move?.querySelectorAll("a") ?? [])].map(({ href }) => href)).toEqual([
    "https://github.com/Azure/osdu-spi-storage/actions/runs/1",
    "https://github.com/Azure/osdu-spi-storage/commit/1a2b3c4",
  ]);
  expect(
    [...(move?.querySelectorAll("button") ?? [])].map(({ textContent }) => textContent),
  ).toEqual([expect.stringContaining("Ask about this")]);
  expect(all(".rollout-seg[data-move]").map(({ dataset }) => dataset.stage)).toEqual(["Stopped"]);
  await act(async () => setOpenSelection({ kind: "item", id: "rollout" }));
  expect(move?.hasAttribute("data-selected")).toBe(true);
  expect(container.querySelectorAll(".popover")).toHaveLength(0);
});

it("links Stack from a held move card and draws no button but Ask about this", async () => {
  await mount(inState("held"));
  const card = container.querySelector(".rollout-move");
  expect(card?.querySelector("h3")?.textContent).toBe("Held: the environment is in maintenance");
  expect(card?.querySelector<HTMLAnchorElement>("a.rollout-place")?.getAttribute("href")).toBe(
    "#today/stack",
  );
  expect(
    [...(card?.querySelectorAll("button") ?? [])].every((button) =>
      button.classList.contains("ask-about"),
    ),
  ).toBe(true);
});
