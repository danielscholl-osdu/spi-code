// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { expect, it } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { type Home, leaves, type Reach, STARTS } from "../../app/reachability.test-helper.js";
import { templateTabCases } from "./reachability.test-helper.js";
import { STATE_NAMES, withState } from "./states.test-helper.js";
import { templateTab } from "./tab.test-helper.js";

const tab = templateTab(readFixture);
const HOME: Home = { name: "Template", start: STARTS.engineering };
const DRAWN = /\/visual\/projection\/(timeline|todo|status|head|nextSync)\//;

function shown(row: Reach) {
  const element =
    typeof row.selector === "string"
      ? tab.container.querySelector(row.selector)
      : row.selector(tab.container);
  if (!element) throw new Error(`${row.pointer} is not drawn at ${String(row.selector)}`);
  return (
    row.read?.(element) ??
    (row.attribute ? element.getAttribute(row.attribute) : element.textContent) ??
    ""
  );
}

it.each(STATE_NAMES)(
  "reaches every timeline and todo leaf of %s within one click",
  async (name) => {
    const body = withState(tab.sweep(), name);
    const cases = templateTabCases(body, HOME).filter(({ pointer }) => DRAWN.test(pointer));
    const held = leaves(body)
      .map(({ pointer }) => pointer)
      .filter((pointer) => DRAWN.test(pointer));
    expect(held.filter((pointer) => !cases.some((row) => row.pointer === pointer))).toEqual([]);
    expect(cases.filter(({ pointer }) => !held.includes(pointer))).toEqual([]);
    const drawn = cases.filter(({ exempt }) => !exempt);
    expect(drawn.length).toBeGreaterThan(held.length / 2);
    for (const home of new Map(drawn.map((row) => [row.home.name, row.home])).values()) {
      await tab.mount(body);
      if (typeof home.step === "string") {
        const step = tab.container.querySelector<HTMLElement>(home.step);
        expect(step, home.name).not.toBeNull();
        await act(async () => step?.click());
      }
      for (const row of drawn.filter((entry) => entry.home.name === home.name)) {
        if (row.contains) expect(shown(row), row.pointer).toContain(row.value);
        else expect(shown(row), row.pointer).toBe(row.value);
      }
    }
  },
);
