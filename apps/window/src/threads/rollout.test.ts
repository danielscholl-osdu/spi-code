// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TemplateProjection, ViewSnapshot } from "@spi-code/contracts";
import { expect, it } from "vitest";
import { rolloutOf } from "./rollout.js";

const SHA = "77e1a05c3b6f8e2d9a4b1c0d7e6f5a4b3c2d1e0f";
type Stage = NonNullable<TemplateProjection["stages"]>[number]["stage"];

function sweep(projection: Partial<TemplateProjection> | undefined) {
  return {
    briefing: {
      places: [
        {
          place: "engineering",
          visual: { kind: "rollout", target: "osdu-spi", slots: [], projection },
        },
      ],
    },
  } as unknown as Pick<ViewSnapshot, "briefing">;
}
const stages = (counts: Partial<Record<Stage, number>>) =>
  Object.entries(counts).flatMap(([stage, n]) =>
    Array.from({ length: n }, (_, at) => ({ service: `${stage}-${at}`, stage: stage as Stage })),
  );
const target = { sha: SHA, label: "v2.1.0" };

it.each([
  ["rolling", { Verify: 1, Current: 1, Review: 15 }, "2 of 17 merged · 15 need review"],
  ["rolling", { Verify: 2, Merge: 3, Review: 12 }, "2 of 17 merged · 3 ready to merge"],
  ["stopped", { Stopped: 1, Review: 16 }, "0 of 17 merged · 1 stopped"],
  ["ready", { Deliver: 17 }, "0 of 17 merged"],
  ["held", { Verify: 17 }, "17 of 17 merged"],
  ["not-read", { Verify: 2, Review: 15 }, "Not read · 2 of 17 merged"],
  ["not-read", { Verify: 2, "Not read": 1, Review: 14 }, "Not read · 2+ of 17 merged"],
  ["not-read", {}, "Not read"],
] as const)("words a %s rollout of %o as %s", (state, counts, progress) => {
  expect(rolloutOf(sweep({ status: { state }, target, stages: stages(counts) }))).toEqual({
    sha: SHA,
    title: "Rollout 77e1a05",
    progress,
    done: false,
  });
});

it("is done only when the sweep read the rollout current, and never when its status is missing", () => {
  expect(rolloutOf(sweep({ status: { state: "current" }, target }))?.done).toBe(true);
  expect(rolloutOf(sweep({ target, stages: stages({ Current: 17 }) }))).toMatchObject({
    progress: "Not read · 17 of 17 merged",
    done: false,
  });
});

it("names no rollout without a target or a projection", () => {
  expect(rolloutOf(sweep({ status: { state: "rolling" } }))).toBeNull();
  expect(rolloutOf(sweep(undefined))).toBeNull();
  expect(rolloutOf(undefined)).toBeNull();
});
