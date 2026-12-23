// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubActEnvironment } from "../test-utils/harness.js";
import { LandsInChip } from "./LandsInChip.js";
import { draftLanding, threadLanding } from "./lands-in.js";
import type { ThreadSummary } from "./store.js";

let root: Root;
let host: HTMLDivElement;
let restoreAct: () => void;

beforeEach(() => {
  restoreAct = stubActEnvironment();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreAct();
});

const chip = () => host.querySelector<HTMLButtonElement>("button.thread-lands-in-chip");
const offered = () =>
  [...host.querySelectorAll('[role="menuitemradio"] > span')].map((item) => item.textContent);
const thread = (landsIn?: ThreadSummary["thread"]["landsIn"]): ThreadSummary =>
  ({ id: "t1", thread: { scope: "partition", ...(landsIn ? { landsIn } : {}) } }) as ThreadSummary;

it.each([
  ["partition", ["Asking", "Fork · main", "Fork · fork_integration", "Upstream"]],
  ["template", ["Asking", "Fork · main"]],
  ["environment", ["Asking", "Fork · main"]],
  ["program", []],
])("offers a %s draft its destinations", (scope, choices) => {
  act(() => root.render(<LandsInChip {...draftLanding(scope, "asking", () => {})} />));
  act(() => chip()?.click());
  expect(offered()).toEqual(choices);
});

it("starts a branch from an asking thread's chip, and is fixed once one exists", () => {
  const onLand = vi.fn();
  act(() => root.render(<LandsInChip {...threadLanding(thread(), undefined, onLand)} />));
  act(() => chip()?.click());
  act(() => host.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[0]?.click());
  expect(onLand).not.toHaveBeenCalled();
  act(() => chip()?.click());
  act(() => host.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[2]?.click());
  expect(onLand).toHaveBeenCalledWith("fork-integration");

  act(() => root.render(<LandsInChip {...threadLanding(thread(), "fork-integration", onLand)} />));
  expect(chip()).toBeNull();
  const landed = thread({
    target: "upstream",
    branch: "spi/retry",
    worktree: "/w",
    baseRef: "main",
    head: "a".repeat(40),
  });
  act(() => root.render(<LandsInChip {...threadLanding(landed, undefined, onLand)} />));
  expect(chip()).toBeNull();
  expect(host.textContent).toBe("Lands in Upstream");
});
