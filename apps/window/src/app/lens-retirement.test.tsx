// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { selectionStore } from "../panels/selection.js";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, installSpi } from "../test-utils/harness.js";
import { type LensField, lensFields } from "./lens-fields.test-helper.js";
import { navigate, relaunch } from "./navigation.js";
import { Shell } from "./Shell.js";

const loadFixture = fixtureLoader((path) => readFileSync(path, "utf8"));

const fixture = () => loadFixture("snapshot-1106.json");
const table = lensFields(fixture());
const homes = [...new Set(table.filter((row) => !row.exempt).map((row) => row.home))];
const previous = watchStore.getState();
let harness: ReturnType<typeof installSpi>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  relaunch();
  localStorage.clear();
  window.location.hash = "#today";
  harness = installSpi();
  selectionStore.getState().clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  selectionStore.getState().clear();
  watchStore.setState(previous, true);
  harness.restore();
  relaunch();
  vi.unstubAllGlobals();
});

async function openHome(home: string, body = fixture()) {
  await act(async () => root.render(null));
  const [place, target] = home.split(" · ");
  await act(async () => {
    watchStore.setState({ snapshot: { cursor: body.cursor, body }, setup: null });
    if (place?.startsWith("Service ")) navigate({ kind: "service", id: place.slice(8) });
    else if (place === "Today") navigate({ kind: "today" });
    else if (place === "Environment") navigate({ kind: "environment" });
    else if (place === "Template") navigate({ kind: "engineering-system" });
    else throw new Error(`No place for ${home}`);
    root.render(<Shell />);
  });
  const selector =
    target === "Stack repository"
      ? ".env-repository-name"
      : target === "Repository"
        ? '[data-section="repository"] > summary'
        : target === "Upstream sync Detail"
          ? "[data-service-detail='upstream']"
          : undefined;
  if (!selector) return;
  const button = container.querySelector<HTMLElement>(selector);
  expect(button, home).not.toBeNull();
  await act(async () => button?.click());
  if (button?.tagName === "SUMMARY") expect(button.closest("details")?.open, home).toBe(true);
}

function assertField(row: LensField) {
  const element =
    container.querySelector(row.selector) ??
    document.querySelector("[data-repository-menu]")?.querySelector(row.selector);
  expect(element, row.pointer).not.toBeNull();
  for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor instanceof HTMLDetailsElement) expect(ancestor.open, row.pointer).toBe(true);
    expect(ancestor.hasAttribute("hidden"), row.pointer).toBe(false);
    expect(getComputedStyle(ancestor).display, row.pointer).not.toBe("none");
    expect(getComputedStyle(ancestor).visibility, row.pointer).not.toBe("hidden");
  }
  const value = row.attribute ? element?.getAttribute(row.attribute) : element?.textContent;
  if (row.contains) expect(value, row.pointer).toContain(row.value);
  else expect(value, row.pointer).toBe(row.blank ? "" : row.value);
}

it.each(homes)("resolves every recorded lens field at %s in at most one click", async (home) => {
  await openHome(home);
  for (const row of table.filter((row) => row.home === home && !row.exempt)) assertField(row);
});

it("keeps the explicit unread exemptions out of the resting window", async () => {
  for (const home of [
    ...new Set(table.filter((row) => row.exempt?.startsWith("Unread")).map((row) => row.home)),
  ]) {
    await openHome(home);
    for (const row of table.filter(
      (row) => row.home === home && row.exempt?.startsWith("Unread"),
    )) {
      expect(container.querySelector(row.selector), row.pointer).toBeNull();
    }
  }
});

const drawnRepositories = fixture()
  .briefing.repositories.rows.map((repo, index) => [repo.name, index] as const)
  .filter(([, index]) =>
    table.some(
      (row) =>
        row.pointer === `/briefing/repositories/rows/${index}/cells/issues/text` && !row.exempt,
    ),
  );

it.each(drawnRepositories)(
  "detects a per-repository count mutation in %s's disclosure",
  async (_name, index) => {
    const body = fixture();
    const repo = body.briefing.repositories.rows[index];
    if (!repo) throw new Error("Missing repository");
    repo.cells.issues.text = "91";
    const row = table.find(
      (row) => row.pointer === `/briefing/repositories/rows/${index}/cells/issues/text`,
    );
    if (!row) throw new Error("Missing repository count coverage");
    await openHome(row.home, body);
    expect(() => assertField(row)).toThrow();
  },
);
