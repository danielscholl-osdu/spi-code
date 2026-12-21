// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { selectionStore } from "../panels/selection.js";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, installSpi, type SnapshotName } from "../test-utils/harness.js";
import { Shell } from "./Shell.js";

const loadFixture = fixtureLoader(readFixture);

const november6 = "snapshot-1106.json" as const;
const unread = "snapshot-1106-unread.json" as const;
const unverified = "snapshot-1106-unverified.json" as const;
const previousWatch = watchStore.getState();
let harness: ReturnType<typeof installSpi>;
let unmount: (() => Promise<void>) | undefined;

async function mount(name: SnapshotName, hash: string) {
  const body = loadFixture(name);
  watchStore.setState({ snapshot: { cursor: body.cursor, body }, setup: null });
  window.location.hash = hash;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Shell />));
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  const names = (selector: string) =>
    [...container.querySelectorAll(selector)].map(({ textContent }) => textContent);
  const toggle = container.querySelector<HTMLElement>(".template-next button.todo-group");
  if (toggle) await act(async () => toggle.click());
  return {
    notRead: names('.todo-row[data-tone="not-read"] .todo-name'),
    failed: names('.todo-row[data-tone="failed"] .todo-name'),
    behind: [...container.querySelectorAll<HTMLElement>(".todo-row--member")].map(
      ({ dataset }) => dataset.member,
    ),
    offLine: names(".tl-notread .tl-fork-name"),
    current: [
      ...container.querySelectorAll<HTMLElement>(
        '.tl-group[data-tone="current"] + .tl-card .tl-fork',
      ),
    ].map(({ dataset }) => dataset.fork),
    timeline: !!container.querySelector(".template-timeline"),
  };
}

beforeEach(() => {
  harness = installSpi({
    openExternal: vi.fn(async () => true),
    setAppearance: vi.fn(async () => true),
  });
  selectionStore.getState().clear();
});

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  watchStore.setState(previousWatch, true);
  harness.restore();
  window.location.hash = "";
  vi.unstubAllGlobals();
});

const UNREAD = ["workflow", "indexer-queue", "unit", "crs-catalog", "crs-conversion"];
const REVIEW = [
  "partition",
  "entitlements",
  "legal",
  "schema",
  "file",
  "storage",
  "indexer",
  "search",
];
const FORKS = [...REVIEW, ...UNREAD];

it("names every fork held by unread rollout evidence without placing unread GitHub forks", async () => {
  const place = await mount(unread, "#engineering-system");
  expect(place.notRead).toEqual(FORKS);
  expect(place.behind).toEqual([]);
  expect(place.current.filter((fork) => fork && UNREAD.includes(fork))).toEqual([]);
  if (place.timeline) expect(place.offLine).toEqual(UNREAD);
});

it("names unread rollout evidence even when every fork's GitHub reads are present", async () => {
  const place = await mount(november6, "#engineering-system");
  expect(place.notRead).toEqual(FORKS);
  expect(place.offLine).toEqual([]);
  expect(place.behind).toEqual([]);
});

it("keeps a fork on 7d269b5 whose main is red out of current, on a row of its own", async () => {
  const place = await mount(unverified, "#engineering-system");
  expect(place.failed).toEqual(["legal"]);
  expect(place.current).not.toContain("legal");
  expect(place.behind).toEqual(FORKS.filter((fork) => !/^(partition|legal|search)$/.test(fork)));
  expect(place.notRead).toEqual([]);
});
