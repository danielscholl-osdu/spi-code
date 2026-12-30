// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type NextRelease, type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { watchStore } from "../../store/watch.js";
import { stubActEnvironment } from "../../test-utils/harness.js";
import Releases from "./index.js";
import { nextReleaseCases } from "./reachability.test-helper.js";

const load = (name: string) =>
  ViewSnapshotSchema.parse(
    JSON.parse(readFixture(`fixtures/watch/generated/snapshot-${name}.json`)),
  );
const cleanups: (() => Promise<void>)[] = [];

let restoreAct: () => void;
beforeAll(() => {
  restoreAct = stubActEnvironment();
});
afterAll(() => restoreAct());
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  watchStore.setState({ snapshot: null });
  window.location.hash = "";
});

const pr = (number: number) => ({
  number,
  url: `https://github.com/Azure/osdu-spi-legal/pull/${number}`,
});
const upkeep = (name: string, number: number) => ({
  repo: `Azure/osdu-spi-${name.toLowerCase()}`,
  name,
  service: name.toLowerCase(),
  changes: [],
  next: "2.0.1",
  pr: pr(number),
  openedAt: "2026-11-01T00:00:00Z",
});

/** A next release with every list the tab can draw. */
const full = (): NextRelease => ({
  last: {
    title: "Last release 2.0.0",
    detail: "1 December · 13 services",
    notes: "https://example.test/notes",
    bill: "https://example.test/bill",
    since: "Released since: Search 2.0.1.",
  },
  count: "5+ release PRs open, 4 services and 1 shared",
  unread: ["Release PRs not read: File."],
  groups: [
    {
      id: "code",
      title: "Code changes",
      rows: [
        {
          ...upkeep("Legal", 114),
          changes: [{ text: "Drop v1", breaking: true }, { text: "Add v3" }],
          next: "3.0.0",
          major: true,
          gate: { text: "Merge conflicts", tone: "warn" },
          several: "2 release PRs",
        },
      ],
    },
    {
      id: "first",
      title: "First releases",
      rows: [{ ...upkeep("Dataset", 13), note: "First release" }],
    },
    {
      id: "upkeep",
      title: "Upkeep only",
      rows: [upkeep("Partition", 271), upkeep("Schema", 129)],
      sentence: "Syncs and CI only.",
      waits: "1 checks running",
    },
    {
      id: "shared",
      title: "Shared by every service",
      rows: [
        {
          repo: "Azure/osdu-spi",
          name: "osdu-spi",
          changes: [{ text: "build: Use the cache" }],
          next: "2.1.0",
          pr: pr(309),
          openedAt: "2026-11-01T00:00:00Z",
        },
      ],
    },
  ],
  release: [
    {
      repo: "Azure/osdu-spi-legal",
      name: "Legal",
      now: "2.0.0",
      next: "3.0.0",
      gate: { text: "Merge conflicts", tone: "warn" },
    },
    { repo: "Azure/osdu-spi-dataset", name: "Dataset", now: "none", next: "2.0.1" },
  ],
  milestone: {
    title: "Milestone 3.0.0",
    note: "Cut a milestone after OSDU freezes a release.",
    rows: [
      { repo: "Azure/osdu-spi-legal", name: "Legal", now: "2.0.0", next: "3.0.0" },
      { repo: "Azure/osdu-spi-file", name: "File", now: "2.0.0", next: "3.0.0" },
    ],
  },
});

const withNext = (next: NextRelease | undefined): ViewSnapshot => {
  const body = load("busy");
  const { next: _next, ...releases } = body.releases;
  return { ...body, releases: { ...releases, ...(next ? { next } : {}) } };
};

async function render(body: ViewSnapshot) {
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Releases />));
  cleanups.push(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return container;
}

const click = (element: Element | null | undefined) =>
  act(async () => {
    if (!element) throw new Error("Nothing to click");
    (element as HTMLElement).click();
  });
const button = (root: ParentNode, name: string) =>
  [...root.querySelectorAll("button")].find(({ textContent }) => textContent?.trim() === name);
const words = (element: Element | null | undefined) =>
  element?.textContent?.replace(/\s+/g, " ").trim();
const versions = (panel: Element) =>
  [...panel.querySelectorAll(".cut-versions li")].map((row) => words(row));

async function openPanel(container: Element) {
  await click(button(container, "Cut a release"));
  const panel = document.querySelector(".cut-panel");
  if (!panel) throw new Error("The panel did not open");
  return panel;
}

describe("the next release", () => {
  it.each([
    ["every list", () => withNext(full())],
    ["the busy sweep", () => load("busy")],
    ["the bad sweep", () => load("bad")],
    ["the calm sweep", () => load("calm")],
  ])("draws every field core sent for %s", async (_name, body) => {
    const snapshot = body();
    const container = await render(snapshot);
    const cases = nextReleaseCases(snapshot, {
      name: "Releases",
      start: { name: "Releases", surface: "today", route: { kind: "today", tab: "releases" } },
    });
    expect(cases.length).toBeGreaterThan(1);
    for (const { pointer, value, selector, attribute } of cases) {
      const element =
        typeof selector === "string" ? container.querySelector(selector) : selector(document);
      expect(element, `${pointer} at ${selector}`).toBeTruthy();
      const drawn = attribute ? element?.getAttribute(attribute) : element?.textContent;
      expect(attribute ? drawn : drawn?.trim(), pointer).toContain(value);
    }
  });

  it("marks a breaking change and a new major, and no other", async () => {
    const container = await render(withNext(full()));
    expect([...container.querySelectorAll(".kit-chip")].map((chip) => words(chip))).toEqual([
      "Breaking",
      "Major",
    ]);
    expect(words(container.querySelector("tbody td"))).toMatch(/^Breaking Drop v1/);
  });

  it("opens a service's page from its name, and leaves a shared repository's name as text", async () => {
    const container = await render(withNext(full()));
    expect(button(container, "osdu-spi")).toBeUndefined();
    await click(button(container, "Legal"));
    expect(window.location.hash).toBe("#service/legal");
  });

  it("keeps the upkeep PRs folded until asked", async () => {
    const container = await render(withNext(full()));
    const fold = () => container.querySelector('ul[aria-label="Upkeep only PRs"]');
    expect(fold()).toBeNull();
    const show = button(container, "Show PRs");
    expect(show?.getAttribute("aria-expanded")).toBe("false");
    await click(show);
    expect([...(fold()?.querySelectorAll("li") ?? [])].map((row) => words(row))).toEqual([
      "Partition2.0.1PR #271↗",
      "Schema2.0.1PR #129↗",
    ]);
    await click(button(container, "Hide PRs"));
    expect(fold()).toBeNull();
  });

  it("says how long ago each PR opened", async () => {
    const container = await render(withNext(full()));
    const ages = [...container.querySelectorAll("tbody td:last-child")].map((cell) => words(cell));
    expect(ages).toHaveLength(3);
    for (const age of ages) expect(age).toMatch(/^\d+d ago$/);
  });

  it("draws one visible column header, on the first table", async () => {
    const container = await render(withNext(full()));
    const heads = [...container.querySelectorAll("thead")];
    expect(heads.length).toBeGreaterThan(1);
    expect(heads.map(({ className }) => className === "visually-hidden")).toEqual(
      heads.map((_, index) => index > 0),
    );
  });

  it("says when the lists come on a sweep saved before core sent them", async () => {
    const container = await render(withNext(undefined));
    expect(words(container)).toBe("Releases show after the next sweep.");
  });
});

describe("Cut a release", () => {
  it("lists what a release and a milestone would set, and can cut neither", async () => {
    const container = await render(withNext(full()));
    const panel = await openPanel(container);
    expect(versions(panel)).toEqual([
      "LegalMerge conflicts2.0.0 → to 3.0.0",
      "Datasetnone → to 2.0.1",
    ]);
    expect(button(panel, "Cut release")?.disabled).toBe(true);
    expect(words(panel)).toContain("Not in the app yet");
    expect(words(panel)).not.toContain("freezes");

    await click(panel.querySelector('input[value="milestone"]'));
    expect(versions(panel)).toEqual(["Legal2.0.0 → to 3.0.0", "File2.0.0 → to 3.0.0"]);
    expect(words(panel.querySelector(".cut-note"))).toBe(
      "Cut a milestone after OSDU freezes a release.",
    );
    expect(button(panel, "Cut milestone 3.0.0")?.disabled).toBe(true);
  });

  it("repeats that no release PR is open, and still offers the milestone's versions", async () => {
    const next = full();
    const container = await render(
      withNext({ ...next, groups: [], release: [], empty: "No release PRs open." }),
    );
    const panel = await openPanel(container);
    expect(versions(panel)).toEqual([]);
    expect(words(panel)).toContain("No release PRs open.");
    await click(panel.querySelector('input[value="milestone"]'));
    expect(versions(panel)).toHaveLength(2);
  });
});
