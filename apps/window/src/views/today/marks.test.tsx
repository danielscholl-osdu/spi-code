// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { parseRoute } from "../../app/navigation.js";
import { GapMark } from "./marks.js";

let unmount: (() => Promise<void>) | undefined;

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  window.location.hash = "";
});

async function render(selection: { kind: "gap"; id: string } | null) {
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
  const container = await render({ kind: "gap", id: "search" });
  const link = container.querySelector<HTMLAnchorElement>(".today-gap");
  expect(link?.getAttribute("href")).toBe("#evidence?sel=gap%7Esearch");
  expect(link?.getAttribute("aria-label")).toContain("Opens Evidence at search's sync PRs");
  expect(link?.closest("button, a:not(.today-gap)")).toBeNull();
  await act(async () => link?.click());
  expect(parseRoute(window.location.hash)).toEqual({
    kind: "evidence",
    from: { kind: "today" },
    selection: { kind: "gap", id: "search" },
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
