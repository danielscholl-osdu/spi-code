// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { endedRefusal, leftOutSentence, targetReason } from "./phase-words.js";

it("names each left-out fork with the design's sentence and the commit it names", () => {
  const say = (reason: string, marker?: string) => leftOutSentence(reason, "3fa9c21", marker);
  expect(say("current")).toBe(
    "its main is already on 3fa9c21, and Sync Template refuses a current fork even when the next sync would stage it",
  );
  expect(say("A Sync Template card is open in another thread.")).toBe(
    "a Sync Template card is open in another thread",
  );
  expect(say("Rollout 8be41d0 holds this fork.")).toBe("rollout 8be41d0 holds this fork");
  expect(say("other commit", "8be41d0aaaa")).toBe("on 8be41d0, not 3fa9c21");
  expect(say("other commit")).toBe("its pull request is not on 3fa9c21");
  expect(say("other commit", "3fa9c21bbbb")).toBe(
    "its pull request was not on 3fa9c21 when this card was drawn",
  );
  expect(say("needs approval")).toBe("review required");
  expect(say("needs review. auto-merge is on")).toBe("review required, auto-merge is on");
  expect(say("checks running")).toBe("checks running");
  expect(say("prs not read")).toBe("its pull requests were not read");
  expect(say("lanes not read")).toBe("the environment's lanes were not read");
  expect(say("Approval at this head was not proved.")).toBe("approval at this head was not proved");
  expect(say("CI on main")).toBe("CI on main");
});

it("says why a start is refused once the rollout closed and what to do", () => {
  expect(endedRefusal("ended")).toMatch(/Plan rollout › on the Template tab opens a new thread/);
  expect(endedRefusal("superseded", "8be41d0aaaa")).toBe(
    "This rollout was superseded by 8be41d0. Nothing more is sent from this thread. Start from the newer rollout's thread.",
  );
  expect(endedRefusal("done")).toMatch(/^This rollout is done\./);
  expect(endedRefusal("paused")).toBeUndefined();
});

it("words a ledger target's stored reason or retirement in the same place as a left-out fork", () => {
  const say = (reason: Parameters<typeof targetReason>[0], marker?: string) =>
    targetReason(reason, "3fa9c21", marker);
  expect(say("Run failed.")).toBe("run failed");
  expect(say("current")).toBe(leftOutSentence("current", "3fa9c21"));
  expect(say({ code: "held", forks: ["search"] })).toBe("it is held after a stop");
  expect(say({ code: "other-commit", marker: "8be41d0aaaa" }, "3fa9c21")).toBe(
    "on 8be41d0, not 3fa9c21",
  );
  expect(say({ code: "new-head", headSha: "b".repeat(40) })).toBe(
    "its pull request has a new head",
  );
  expect(say({ code: "nothing-to-take" })).toBe("it has nothing to take from 3fa9c21");
  expect(say({ code: "on-commit" })).toBe("its main is already on 3fa9c21");
});
