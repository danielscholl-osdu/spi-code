// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import type { PrFact } from "../src/facts.js";
import { forkFacts } from "../src/model/fork-facts.js";
import type { RolloutFork, RolloutModel } from "../src/model/rollout.js";

const commit = { sha: "target", at: "2026-12-18T12:00:00Z", label: "v2" };
const model = {
  target: commit,
  phaseEvidence: { history: ["newer", "target", "older"], ahead: {} },
} as unknown as RolloutModel;

type Evidence = NonNullable<RolloutFork["phaseEvidence"]>;
const template = { title: "Sync Template", head: "template-sync/rollout", base: "main" };
const open = (headMarker?: string) =>
  ({ ...template, number: 31, ...(headMarker ? { headMarker } : {}) }) as PrFact;

function fork(evidence: Partial<Evidence> = {}, over: Partial<RolloutFork> = {}): RolloutFork {
  return {
    phaseEvidence: { mainMarker: "older", prsRead: true, past: [], ...evidence },
    ...over,
  } as unknown as RolloutFork;
}

function merged(
  evidence: Partial<Evidence> = {},
  at = "2026-12-20T12:00:00Z",
  templateCommit = "target",
) {
  const merge = { at, number: 31, url: "https://github.com/org/one/pull/31", sha: "merge" };
  const past = { ...template, ...merge, mergedAt: at, createdAt: at, updatedAt: at };
  return {
    mainMarker: "target",
    latestMerge: merge,
    past: [{ ...past, templateCommit }],
    ...evidence,
  } as Partial<Evidence>;
}

const early = "2026-12-01T12:00:00Z";

test.each<[string, RolloutFork, "in" | "out" | "not-read"]>([
  ["behind the commit", fork(), "in"],
  ["a mirror, whatever else it shows", fork({}, { skip: "mirror" }), "out"],
  ["a sync that would change nothing", fork({ nextSync: "nothing" }), "out"],
  ["a pull request on the commit", fork({ nextSync: "nothing", pr: open("target") }), "in"],
  ["a pull request on an older commit", fork({ nextSync: "nothing", pr: open("older") }), "out"],
  ["a pull request with no marker", fork({ pr: open() }), "not-read"],
  ["a sync nobody could predict", fork({ nextSync: "unknown" }), "not-read"],
  ["a stale prediction", fork({ nextSync: "stale" }), "not-read"],
  ["an unknown place in the history", fork({ mainMarker: "elsewhere" }), "not-read"],
  ["pull requests not read", fork({ prsRead: false }), "not-read"],
  ["only the open list read, and empty", fork({ prsRead: false, openRead: true }), "in"],
  ["past pull requests not read", fork({ past: undefined }), "not-read"],
  ["merged since the commit", fork(merged({ prsRead: false, nextSync: "unknown" })), "in"],
  [
    "merged since the commit, with nothing left to sync",
    fork(merged({ nextSync: "nothing" })),
    "in",
  ],
  ["on the commit from before it", fork(merged({ nextSync: "stage" }, early)), "out"],
  ["merged, then reverted", fork(merged({ mainMarker: "older", nextSync: "nothing" })), "in"],
  [
    "reverted with a new pull request open, that read cut",
    fork(merged({ mainMarker: "older", prsRead: false, repoRead: true, pr: open("target") })),
    "not-read",
  ],
  [
    "an older commit merged since",
    fork(merged({ mainMarker: "older", nextSync: "nothing" }, undefined, "older")),
    "out",
  ],
])("a fork takes part or not: %s", (_, given, member) => {
  expect(forkFacts(given, model, { commit }).member).toBe(member);
});

test("only a merge since the commit has a result, and the fork's own row says it first", () => {
  const own = { state: "settled", how: "green", at: "2026-12-20T13:00:00Z" } as const;
  const held = { state: "held", reason: "main runs not read" } as RolloutFork["settle"];
  const latest = merged({ latestSettlement: own });
  expect(forkFacts(fork(latest), model, { commit }).settlement).toEqual(own);
  expect(forkFacts(fork(latest, { settle: held }), model, { commit }).settlement).toEqual(held);
  const before = forkFacts(fork(merged({ latestSettlement: own }, early)), model, { commit });
  expect(before).toMatchObject({ campaign: undefined, settlement: undefined, on: true });
});

test("a merge the history read does not hold leaves the history unread", () => {
  const facts = forkFacts(fork({ ...merged(), latestMerge: undefined }), model, { commit });
  expect(facts).toMatchObject({ historyRead: false, member: "not-read" });
});
