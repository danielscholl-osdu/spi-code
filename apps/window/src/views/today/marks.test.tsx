// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayLine, TodayMember } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { parseRoute } from "../../app/navigation.js";
import { GapMark, gapSelection } from "./marks.js";

let unmount: (() => Promise<void>) | undefined;

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  window.location.hash = "";
});

async function render(selection: { kind: "item"; id: string } | null) {
  window.location.hash = "#today";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<GapMark what="search's sync PRs" selection={selection} />));
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return container;
}

it("a triangle names its gap, is its own link, and opens its proven item", async () => {
  const container = await render({ kind: "item", id: "sync:search" });
  const link = container.querySelector<HTMLAnchorElement>(".today-gap");
  expect(link?.getAttribute("href")).toBe("#evidence?sel=item%7Esync%3Asearch");
  expect(link?.getAttribute("aria-label")).toContain("Opens Evidence for sync:search");
  expect(link?.closest("button, a:not(.today-gap)")).toBeNull();
  await act(async () => link?.click());
  expect(parseRoute(window.location.hash)).toEqual({
    kind: "evidence",
    from: { kind: "today" },
    selection: { kind: "item", id: "sync:search" },
  });
});

it("without a proven identity a triangle opens the whole sweep and claims no match", async () => {
  const container = await render(null);
  const link = container.querySelector<HTMLAnchorElement>(".today-gap");
  expect(link?.getAttribute("href")).toBe("#evidence");
  expect(link?.getAttribute("aria-label")).toContain("Opens Evidence for the whole sweep");
  await act(async () => link?.click());
  expect(parseRoute(window.location.hash)).toEqual({
    kind: "evidence",
    from: { kind: "today" },
  });
});

it("proves an item only for one member with the fork and station identity", () => {
  const member: TodayMember = {
    id: "sync:search",
    ids: [],
    fork: "search",
    station: "sync",
    cause: "cause",
    effect: "effect",
    steps: [],
    evidence: { areas: ["github"], attributed: "item", notRead: ["Sync PRs"] },
  };
  const line: TodayLine = {
    id: "waiting:sync",
    section: "waiting",
    subject: "search",
    headline: "Sync PR to review",
    cause: "cause",
    effect: "effect",
    steps: [],
    members: [member],
  };
  expect(gapSelection([line], { fork: "search", station: "sync" })).toEqual({
    kind: "item",
    id: "sync:search",
  });
  expect(
    gapSelection(
      [line, { ...line, id: "waiting:sync:second", members: [{ ...member, id: "second" }] }],
      { fork: "search", station: "sync" },
    ),
  ).toBeNull();
  expect(gapSelection([line], { fork: "file", station: "sync" })).toBeNull();
});
