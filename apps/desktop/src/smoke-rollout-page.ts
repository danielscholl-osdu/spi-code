// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type RolloutPage,
  RolloutPageSchema,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import type { BrowserWindow } from "electron";

/** What the page draws of a state, read back from the window. */
const DRAWN = `(() => {
  const all = (selector) => [...document.querySelectorAll(selector)];
  const pane = document.querySelector(".centre-body");
  return {
    headline: document.querySelector(".rp-lead h2")?.textContent,
    bars: all(".rp-bar").map((bar) => [bar.id.replace("rollout-bar-", ""), bar.dataset.state]),
    selected: all('.rp-bar[aria-pressed="true"]').map((bar) => bar.id.replace("rollout-bar-", "")),
    counted: all(".rp-count b").reduce((sum, count) => sum + Number(count.textContent), 0),
    slides: all(".rp-slide").length,
    activity: all(".rp-line").length,
    sideways: pane.scrollWidth - pane.clientWidth,
    cut: all(".rp-lead h2, .rp-act > *, .rp-fact dd").filter((part) => part.scrollWidth > part.clientWidth + 1).map((part) => part.textContent),
    row: document.querySelector('[data-fixed="rollout"] .sidebar-thread-sub')?.textContent,
  };
})()`;

function expected(page: RolloutPage) {
  const read = page.readAt !== undefined;
  const [only, ...others] = page.selected;
  const lines =
    only !== undefined && others.length === 0
      ? page.activity.filter(({ services }) => services.includes(only))
      : page.activity;
  return {
    headline: page.headline.text,
    bars: page.bars.map(({ service, state }) => [service, state]),
    selected: page.bars
      .map(({ service }) => service)
      .filter((service) => page.selected.includes(service)),
    counted: read ? page.total : 0,
    slides: page.approve ? 1 : 0,
    activity: read ? lines.length : 0,
    sideways: 0,
    cut: [],
    row: read ? `${page.done} of ${page.total} done` : "Not read",
  };
}

/** The Rollout page in each of its drawn states, held to the page core sent. */
export async function captureRolloutPage(
  window: BrowserWindow,
  snapshot: ViewSnapshot,
  output: string,
  root: string,
  appearance: "light" | "dark",
  rendered: (condition: string) => Promise<void>,
  fixture: (snapshot: ViewSnapshot) => void,
): Promise<void> {
  const states: Record<string, { now: string; page: unknown }> = JSON.parse(
    readFileSync(join(root, "apps/window/src/rollout/states.json"), "utf8"),
  );
  const js = <T>(source: string): Promise<T> => window.webContents.executeJavaScript(source);
  let cursor = snapshot.cursor;
  await js("void (globalThis.smokeRolloutPageNow = Date.now)");
  try {
    await js('location.hash = "#rollout"');
    for (const [name, { now, page }] of Object.entries(states)) {
      const rolloutPage = RolloutPageSchema.parse(page);
      cursor += 1;
      await js(`void (Date.now = () => ${Date.parse(now)})`);
      fixture(ViewSnapshotSchema.parse({ ...snapshot, cursor, rolloutPage }));
      const { headline, bars } = rolloutPage;
      const drawn = bars.map(({ state }) => state).join();
      await rendered(
        `document.querySelector(".rp-lead h2")?.textContent === ${JSON.stringify(headline.text)} && [...document.querySelectorAll(".rp-bar")].map((bar) => bar.dataset.state).join() === ${JSON.stringify(drawn)}`,
      );
      assert.deepEqual(await js(DRAWN), expected(rolloutPage), `Rollout page: ${name}`);
      // Bars rise to their height; the capture wants them there.
      await js(
        "document.getAnimations().forEach((animation) => { if (animation.effect.getTiming().iterations !== Infinity) animation.finish(); })",
      );
      const file = `rollout-page-${name.toLowerCase().replaceAll(" ", "-")}-1440-${appearance}.png`;
      writeFileSync(join(output, file), (await window.webContents.capturePage()).toPNG());
    }
  } finally {
    fixture({ ...snapshot, cursor: cursor + 1 });
    await js("void (Date.now = globalThis.smokeRolloutPageNow)");
    await js('location.hash = "#today"');
    await rendered('document.querySelector(".today")');
  }
}
