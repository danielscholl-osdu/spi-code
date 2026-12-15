// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { openSelection, setOpenSelection } from "../../app/navigation.js";
import { dayDateClock } from "../../time.js";
import { versionOf } from "./projection.js";
import { ageWords, lengthWords, stateWord } from "./State.js";
import { ANCHOR, STATE_NAMES, stateProjection } from "./states.test-helper.js";
import { templateTab } from "./tab.test-helper.js";

const tab = templateTab(readFixture);
const state = () => tab.container.querySelector<HTMLElement>(".template-state");
const version = () => tab.container.querySelector<HTMLElement>(".template-version");

it.each([
  ["today", "v2.0.0+dd100f6", "Rolling out"],
  ["after", "v2.0.0+dd100f6", "Current"],
  ["released", "v2.1.0", "Current"],
  ["later", "v2.1.0+a1c4e02", "Rolling out"],
  ["broke", "v2.1.0+a1c4e02", "Rolling out"],
] as const)("reads %s's name line as %s and %s", async (name, pill, word) => {
  await tab.inState(name);
  expect(version()?.textContent).toBe(pill);
  expect(version()?.title).toBe(stateProjection(name).head.sha);
  expect(version()?.textContent).not.toContain("main");
  expect(state()?.querySelector(".template-state-word")?.textContent).toBe(word);
  expect(tab.container.querySelector(".place-tab-actions")?.contains(state())).toBe(true);
});

it("never says Stopped or Held: a stop or a hold shows in the rows", async () => {
  expect(
    (["stopped", "held", "ready", "rolling", "current", "not-read"] as const).map(stateWord),
  ).toEqual(["Rolling out", "Rolling out", "Rolling out", "Rolling out", "Current", "Not read"]);
  await tab.inState("broke");
  expect(state()?.dataset.state).toBe("stopped");
  expect(tab.container.querySelector(".place-tab-actions")?.textContent).not.toMatch(
    /Stopped|Held/,
  );
  expect(tab.all('.todo-row[data-tone="failed"]')).toHaveLength(2);
});

it("says when a rollout started and how long it has run, on hover and on focus", async () => {
  await tab.inState("today");
  const word = state()?.querySelector<HTMLElement>(".template-state-word");
  expect(word?.tagName).toBe("BUTTON");
  const started = `Started ${dayDateClock("2026-12-09T09:20:00.000Z")}`;
  expect(started).toMatch(/^Started \w{3} \d{1,2} Dec, \d{2}:\d{2}$/);
  expect(word?.getAttribute("aria-label")).toBe(`Rolling out, ${started}, 6 days 8 hours`);
  const card = state()?.querySelector(".template-state-card");
  expect(card?.querySelector("b")?.textContent).toBe(started);
  expect(card?.querySelector("time")?.dateTime).toBe("2026-12-09T09:20:00.000Z");
  expect(card?.querySelector("span")?.textContent).toBe("6 days 8 hours");
});

it("says when the rollout finished once every fork is current", async () => {
  await tab.inState("after");
  expect(tab.text(".template-state-card > *")).toEqual([
    `Finished ${dayDateClock("2026-12-15T11:40:00.000Z")}`,
  ]);
});

it("links a rollout not read to Evidence, with no start to show", async () => {
  await tab.inState("today", (projection) => {
    projection.status = { state: "not-read" };
  });
  const word = state()?.querySelector<HTMLAnchorElement>("a.template-state-word");
  expect(word?.textContent).toBe("Not read");
  expect(word?.getAttribute("href")).toMatch(/^#evidence/);
  expect(state()?.querySelector(".template-state-card")).toBeNull();
});

it("counts a length in its two largest units and an age in one", () => {
  const since = (minutes: number) => new Date(ANCHOR - minutes * 60_000).toJSON();
  expect(
    [0, 1, 59, 60, 61, 1439, 1440, 1500, 9140].map((n) => lengthWords(since(n), ANCHOR)),
  ).toEqual([
    "0 minutes",
    "1 minute",
    "59 minutes",
    "1 hour",
    "1 hour 1 minute",
    "23 hours 59 minutes",
    "1 day",
    "1 day 1 hour",
    "6 days 8 hours",
  ]);
  expect([0, 20, 60, 180, 1440, 9140].map((n) => ageWords(since(n), ANCHOR))).toEqual([
    "1\u00a0min",
    "20\u00a0min",
    "1 hour",
    "3 hours",
    "1 day",
    "6 days",
  ]);
});

it("reads the version as the tag, then main's commit once past it, or the commit alone", () => {
  const sha = "dd100f6c3e5a7b9d1f20416385a7c9e1b3d5f708";
  expect(versionOf({ sha, tag: "v2.0.0", ahead: 8 })).toBe("v2.0.0+dd100f6");
  expect(versionOf({ sha, tag: "v2.0.0", ahead: 0 })).toBe("v2.0.0");
  expect(versionOf({ sha, tag: "v2.0.0" })).toBe("v2.0.0");
  expect(versionOf({ sha })).toBe("dd100f6");
});

it.each(STATE_NAMES)(
  "draws %s as the name line, the Timeline, Next move and osdu-spi",
  async (name) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await tab.inState(name);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
    expect(tab.all(".template-cards > *").map((part) => part.getAttribute("aria-label"))).toEqual([
      "Timeline",
      "Next move",
    ]);
    expect(tab.container.querySelector(".template > .template-own")).not.toBeNull();
    expect(
      tab.container.querySelector(
        ".place-headline, [class^='rollout-'], .template-not-read, .place-tile",
      ),
    ).toBeNull();
  },
);

it("says Not read in place of the cards on a snapshot older than the timeline", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const body = tab.sweep();
  const visual = body.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (visual?.kind !== "rollout" || !visual.projection) throw new Error("6 Nov has a projection");
  const { forks, groups, batch } = visual.projection;
  visual.projection = { forks, groups, batch };
  try {
    await tab.mount(ViewSnapshotSchema.parse(body));
    expect(errors).not.toHaveBeenCalled();
  } finally {
    errors.mockRestore();
  }
  expect(tab.text(".template-cards > *")).toEqual(["Not readEvidence ›"]);
  expect(tab.container.querySelector(".template-not-read a")?.getAttribute("href")).toMatch(
    /^#evidence/,
  );
  expect(tab.container.querySelector(".template-timeline, .template-next")).toBeNull();
  expect(tab.container.querySelector(".template-version, .template-state")).toBeNull();
  expect(tab.container.querySelector(".repo-menu-trigger")).not.toBeNull();
  expect(tab.container.querySelector(".template-own")).not.toBeNull();
});

it("keeps Next move when only the timeline was not read", async () => {
  await tab.inState("today", (projection) => {
    delete (projection as { timeline?: unknown }).timeline;
  });
  expect(tab.all(".template-cards > *").map(({ className }) => className)).toEqual([
    "template-not-read",
    "card template-next",
  ]);
});

it.each(["indexer", "partition", "no-such-fork"])(
  "clears an old route that selected the fork row %s, and draws the tab",
  async (fork) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    setOpenSelection({ kind: "rung", id: fork });
    try {
      await tab.inState("today");
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
    expect(openSelection()).toBeNull();
    expect(tab.container.querySelector(".template-timeline")).not.toBeNull();
    expect(tab.container.querySelectorAll(".popover")).toHaveLength(0);
    await act(async () => setOpenSelection(null));
  },
);

it("carries osdu-spi main's SHA in the repository menu, as on the version's hover", async () => {
  await tab.inState("today");
  const { sha } = stateProjection("today").head;
  await act(async () => tab.container.querySelector<HTMLElement>(".repo-menu-trigger")?.click());
  expect(document.querySelector(".template-menu-head code")?.textContent).toBe(sha);
  expect(document.querySelector(".template-menu-head")?.textContent).toContain("v2.0.0+dd100f6");
  await act(async () =>
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
});
