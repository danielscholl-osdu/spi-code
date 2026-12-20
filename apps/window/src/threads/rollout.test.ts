// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutProgress, TemplateProjection, ViewSnapshot } from "@spi-code/contracts";
import { expect, it, vi } from "vitest";
import {
  isRolloutPinned,
  knownRollouts,
  ROLLOUT_PIN_STORAGE_KEY,
  rolloutOf,
  rolloutThread,
  unpinRollout,
} from "./rollout.js";
import type { RolloutCommit } from "./store.js";

const SHA = "77e1a05c3b6f8e2d9a4b1c0d7e6f5a4b3c2d1e0f";
const OLDER = "5f0e1d2c3b4a59687706f5e4d3c2b1a098765432";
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
const progress = (counts: Partial<RolloutProgress>): RolloutProgress => ({
  total: 17,
  merged: 0,
  review: 0,
  merge: 0,
  stopped: 0,
  done: false,
  ...counts,
});
const commit = (sha: string, counts: Partial<RolloutProgress>): RolloutCommit => ({
  sha,
  label: sha.slice(0, 7),
  provedAt: "2026-12-19T10:00:00.000Z",
  progress: progress(counts),
});

it.each([
  ["rolling", { merged: 2, review: 15 }, "2 of 17 merged · 15 need review"],
  ["rolling", { merged: 2, merge: 3, review: 12 }, "2 of 17 merged · 3 ready to merge"],
  ["stopped", { stopped: 1, review: 16 }, "0 of 17 merged · 1 stopped"],
  ["ready", {}, "0 of 17 merged"],
  ["held", { merged: 17 }, "17 of 17 merged"],
  ["rolling", { merged: 2, atLeast: true, review: 14 }, "2+ of 17 merged · 14 need review"],
  ["not-read", { merged: 2, atLeast: true }, "Not read · 2+ of 17 merged"],
] as const)("words a %s rollout of %o as %s", (state, counts, words) => {
  expect(rolloutOf(sweep({ status: { state }, target, progress: progress(counts) }))).toEqual({
    sha: SHA,
    title: "Rollout 77e1a05",
    progress: words,
    done: false,
  });
});

it("counts by the model, not by stage: a fork stopped after its merge is merged, an approved draft needs no review", () => {
  const drawn = stages({ Verify: 1, Stopped: 1, Review: 15 });
  const read = rolloutOf(
    sweep({
      status: { state: "stopped" },
      target,
      stages: drawn,
      progress: progress({ merged: 2, stopped: 1, review: 14 }),
    }),
  );
  expect(read?.progress).toBe("2 of 17 merged · 1 stopped");
  const approved = rolloutOf(
    sweep({
      status: { state: "rolling" },
      target,
      stages: stages({ Review: 17 }),
      progress: progress({}),
    }),
  );
  expect(approved?.progress).toBe("0 of 17 merged");
});

it("is done only when the rollout model says so, never on a current status alone", () => {
  expect(
    rolloutOf(
      sweep({
        status: { state: "current" },
        target,
        progress: progress({ merged: 17, done: true }),
      }),
    ),
  ).toMatchObject({ progress: "17 of 17 merged", done: true });
  expect(
    rolloutOf(sweep({ status: { state: "current" }, target, stages: stages({ Current: 17 }) })),
  ).toEqual({
    sha: SHA,
    title: "Rollout 77e1a05",
    progress: "Not read",
    done: false,
  });
  expect(rolloutOf(sweep({ target, progress: progress({ merged: 17, done: true }) }))?.done).toBe(
    true,
  );
});

it("keeps the last proved rollout through a sweep that proves none, as Not read", () => {
  const known = [commit(SHA, { merged: 2, review: 15 }), commit(OLDER, { merged: 17, done: true })];
  expect(rolloutOf(sweep({ status: { state: "not-read" } }), known)).toEqual({
    sha: SHA,
    title: "Rollout 77e1a05",
    progress: "Not read · 2 of 17 merged",
    done: false,
  });
  expect(rolloutOf(undefined, known)?.progress).toBe("Not read · 2 of 17 merged");
  expect(rolloutOf(sweep({ status: { state: "current" }, target }), known)).toMatchObject({
    progress: "Not read · 2 of 17 merged",
    done: false,
  });
  expect(rolloutOf(sweep({ status: { state: "rolling" } }))).toBeNull();
  expect(rolloutOf(sweep(undefined))).toBeNull();
  expect(rolloutOf(undefined)).toBeNull();
});

it("lists every proved rollout for ⌘K, the sweep's own first and done ones included", () => {
  const known = [commit(OLDER, { merged: 17, done: true })];
  const live = sweep({
    status: { state: "rolling" },
    target,
    progress: progress({ merged: 2, review: 15 }),
  });
  expect(knownRollouts(live, known).map(({ title, done }) => [title, done])).toEqual([
    ["Rollout 77e1a05", false],
    ["Rollout 5f0e1d2", true],
  ]);
  expect(knownRollouts(undefined, known).map(({ title, progress }) => [title, progress])).toEqual([
    ["Rollout 5f0e1d2", "Not read · 17 of 17 merged"],
  ]);
  expect(knownRollouts(undefined, [])).toEqual([]);
});

it("persists a rollout pin choice per template commit, with each new commit pinned", async () => {
  localStorage.clear();
  expect(isRolloutPinned(SHA)).toBe(true);
  expect(isRolloutPinned(OLDER)).toBe(true);
  unpinRollout(SHA);
  expect(isRolloutPinned(SHA)).toBe(false);
  expect(isRolloutPinned(OLDER)).toBe(true);
  vi.resetModules();
  const restarted = await import("./rollout.js");
  expect(restarted.isRolloutPinned(SHA)).toBe(false);
  expect(restarted.isRolloutPinned(OLDER)).toBe(true);
  restarted.pinRollout(SHA);
  expect(restarted.isRolloutPinned(SHA)).toBe(true);
  expect(localStorage.getItem(ROLLOUT_PIN_STORAGE_KEY)).toBe("[]");
  localStorage.clear();
});

it("keeps a rollout bound to its open thread before filed history on a relist", () => {
  const summary = (id: string, status: "Open" | "Settled") => ({
    id,
    thread: { scope: "template", rollout: SHA },
    status,
    sequence: 1,
    updatedAt: 1,
    activeAt: 1,
    settledAt: status === "Settled" ? 1 : null,
    unread: false,
  });
  expect(rolloutThread([summary("filed", "Settled"), summary("open", "Open")], SHA)?.id).toBe(
    "open",
  );
});
