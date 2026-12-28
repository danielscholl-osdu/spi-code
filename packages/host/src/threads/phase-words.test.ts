// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutFork } from "@spi-code/core";
import { expect, it } from "vitest";
import { endedRefusal, leftOutSentence, phaseWords, targetReason } from "./phase-words.js";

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
  expect(say("review required · earlier approval not read")).toBe(
    "review required · earlier approval not read",
  );
});

it("says why a start is refused once the rollout closed and what to do", () => {
  expect(endedRefusal("ended")).toMatch(/Plan rollout › on the Template tab opens a new thread/);
  expect(endedRefusal("superseded", "8be41d0aaaa")).toBe(
    "This rollout was superseded by 8be41d0. Nothing more is sent from this thread. Start from the newer rollout's thread.",
  );
  expect(endedRefusal("done")).toBe("This rollout is done. Nothing is left to start.");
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

it("says CI on main does not run only where the host proved the push ignored at the card's head", () => {
  const sha = "77e1a05".padEnd(40, "0");
  const head = (n: number) => String(n).padEnd(40, "a");
  const target = (service: string, n: number) => ({
    service,
    repo: `Azure/osdu-spi-${service}`,
    number: n,
    headSha: head(n),
  });
  const fork = (service: string, n: number, run: boolean, proved = true) =>
    ({
      service,
      repo: `Azure/osdu-spi-${service}`,
      borrow: { pr: false, merge: false, run, proved: { pr: true, merge: true, run: proved } },
      phaseEvidence: { pr: { number: n, headSha: head(n) } },
    }) as unknown as RolloutFork;
  const ci = (forks: RolloutFork[] | undefined) =>
    phaseWords({
      card: {
        id: "c1",
        threadId: "t1",
        kind: "merge",
        commit: { sha, at: "2026-12-19T04:15:29Z", label: "77e1a05" },
        targets: [target("legal", 1), target("schema", 2)],
        leftOut: [],
        confirmation: "merge 2",
      },
      plan: undefined,
      modelRead: true,
      crons: undefined,
      now: new Date(),
      marker: () => undefined,
      ...(forks ? { forks } : {}),
    }).ci;
  expect(ci([fork("legal", 1, false), fork("schema", 2, false)])).toBe("none");
  expect(ci([fork("legal", 1, false), fork("schema", 2, true)])).toBe("some");
  expect(ci([fork("legal", 1, false, false), fork("schema", 2, false, false)])).toBeUndefined();
  expect(ci([fork("legal", 9, false), fork("schema", 2, true)])).toBeUndefined();
  expect(ci(undefined)).toBeUndefined();
});

it("says a left-out fork waits for others only when the order is proved", () => {
  const sha = "77e1a05".padEnd(40, "0");
  const leftOut = (order: unknown, reason = "needs review. merge state BLOCKED") =>
    phaseWords({
      card: {
        id: "c1",
        threadId: "t1",
        kind: "merge",
        commit: { sha, at: "2026-12-19T04:15:29Z", label: "77e1a05" },
        targets: [{ service: "legal", repo: "Azure/osdu-spi-legal", number: 1, headSha: sha }],
        leftOut: [
          {
            service: "search",
            repo: "Azure/osdu-spi-search",
            reason,
          },
        ],
        confirmation: "merge 1",
      },
      plan: { order, send: [] } as never,
      modelRead: true,
      crons: undefined,
      now: new Date(),
      marker: () => undefined,
      forks: [{ service: "search", heldBy: ["storage", "indexer"] }] as never,
    }).leftOut;
  expect(leftOut("not-read")).toEqual([
    { service: "search", reason: "review required, merge state BLOCKED" },
  ]);
  expect(leftOut({ deploys: true, cap: 1, after: [], outside: [] })).toEqual([
    {
      service: "search",
      reason: "review required, merge state BLOCKED, waits for storage and indexer",
    },
  ]);

  // Cards stored before the draft dropped the order from a refusal.
  const proved = { deploys: true, cap: 1, after: [], outside: [] };
  for (const [stored, refusal] of [
    [
      "needs review. merge state BLOCKED. merges after storage, indexer. merges after legal settles",
      "review required, merge state BLOCKED",
    ],
    ["merges after storage, indexer", "approval at this head was not proved"],
  ] as const) {
    expect(leftOut("not-read", stored)).toEqual([{ service: "search", reason: refusal }]);
    expect(leftOut(proved, stored)).toEqual([
      { service: "search", reason: `${refusal}, waits for storage and indexer` },
    ]);
  }
});
