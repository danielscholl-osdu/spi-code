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
  return {
    stages: [...container.querySelectorAll(".rollout-seg")].map((segment) =>
      segment.getAttribute("aria-label"),
    ),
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

it("names the 5 forks not read in the Template rollout's Not read stage", async () => {
  const place = await mount(unread, "#engineering-system");
  expect(place.stages).toEqual([
    "At least 8 Review: partition, entitlements, legal, schema, file, storage, indexer, search",
    "5 Not read: workflow, indexer-queue, unit, crs-catalog, crs-conversion",
  ]);
});

it("draws no Not read stage when every fork is read", async () => {
  const place = await mount(november6, "#engineering-system");
  expect(place.stages).toEqual([
    "At least 13 Review: partition, entitlements, legal, schema, file, storage, indexer, search, workflow, indexer-queue, unit, crs-catalog, crs-conversion",
  ]);
});

it("keeps a fork on 7d269b5 whose main is red out of Current", async () => {
  const place = await mount(unverified, "#engineering-system");
  expect(place.stages).toEqual([
    "At least 11 Review: entitlements, schema, file, storage, indexer, search, workflow, indexer-queue, unit, crs-catalog, crs-conversion",
    "At least 1 Current, 1 green on main: partition",
    "At least 1 Stopped: legal",
  ]);
});
