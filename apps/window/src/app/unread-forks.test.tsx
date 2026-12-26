// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, installSpi, type SnapshotName } from "../test-utils/harness.js";
import { withState } from "../views/template/states.test-helper.js";
import { Shell } from "./Shell.js";

const loadFixture = fixtureLoader(readFixture);

const november6 = "snapshot-1106.json" as const;
const unread = "snapshot-1106-unread.json" as const;
const unverified = "snapshot-1106-unverified.json" as const;
const previousWatch = watchStore.getState();
let harness: ReturnType<typeof installSpi>;
let unmount: (() => Promise<void>) | undefined;

async function mount(name: SnapshotName, hash: string, body = loadFixture(name)) {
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
    /** The Timeline's forks by the tone of the group that holds them. */
    placed: (tone: string) =>
      [...container.querySelectorAll<HTMLElement>(".tl-node .tl-hover")]
        .filter((group) => group.querySelector(`.tl-group[data-tone="${tone}"]`))
        .flatMap((group) => [...group.querySelectorAll<HTMLElement>(".tl-fork")])
        .map(({ dataset }) => dataset.fork),
  };
}

beforeEach(() => {
  harness = installSpi({
    openExternal: vi.fn(async () => true),
    setAppearance: vi.fn(async () => true),
  });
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

it("names the 5 forks not read on the Template tab, each its own row", async () => {
  const place = await mount(unread, "#engineering-system");
  expect(place.notRead).toEqual(UNREAD);
  expect(place.behind).toEqual(REVIEW.filter((fork) => fork !== "search"));
});

it("draws no fork as not read when every fork is read", async () => {
  const place = await mount(november6, "#engineering-system");
  expect(place.notRead).toEqual([]);
  expect(place.behind).toEqual([...REVIEW, ...UNREAD].filter((fork) => fork !== "search"));
});

it("keeps a fork on 7d269b5 whose main is red on a row of its own", async () => {
  const place = await mount(unverified, "#engineering-system");
  expect(place.failed).toEqual(["legal"]);
  expect(place.behind).toEqual(
    [...REVIEW, ...UNREAD].filter((fork) => !/^(partition|legal|search)$/.test(fork)),
  );
  expect(place.notRead).toEqual([]);
});

it.each([unread, unverified])(
  "keeps an unread fork off the Timeline's line and one with a red main out of current: %s",
  async (name) => {
    // The recorded sweeps read no template history, so the Timeline comes from a recorded state.
    const place = await mount(name, "#engineering-system", withState(loadFixture(name), "broke"));
    expect(place.offLine).toEqual(["register"]);
    expect(place.placed("failed")).toEqual(["schema", "indexer-queue"]);
    expect(place.placed("current")).toHaveLength(12);
    for (const fork of ["register", "indexer-queue"])
      expect(place.placed("current")).not.toContain(fork);
    for (const tone of ["behind", "verifying", "failed"])
      expect(place.placed(tone)).not.toContain("register");
  },
);
