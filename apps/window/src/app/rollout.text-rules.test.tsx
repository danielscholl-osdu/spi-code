// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { expect, it, vi } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { rolloutState, STATE_NAMES } from "../rollout/states.test-helper.js";
import { fixtureLoader } from "../test-utils/harness.js";
import { assertRules, container, open, shellHooks } from "./text-rules.test-helper.js";

shellHooks();
const base = fixtureLoader(readFixture)("snapshot-1106.json");

it.each(STATE_NAMES)("holds the window's text rules on the Rollout page: %s", async (name) => {
  const { now, page } = rolloutState(name);
  vi.setSystemTime(now);
  await open({ ...base, rolloutPage: page }, { kind: "rollout" });
  const bars = [...container.querySelectorAll<HTMLElement>(".rp-bar")];
  expect(bars).toHaveLength(page.bars.length);
  expect(container.querySelector(".rp-lead h2")?.textContent).toBe(page.headline.text);
  assertRules(`${name} as it opens`);
  const states = new Set<string | undefined>();
  for (const bar of bars) {
    if (states.has(bar.dataset.state)) continue;
    states.add(bar.dataset.state);
    await act(async () => bar.click());
    assertRules(`${name} with a ${bar.dataset.state} fork selected`);
  }
});
