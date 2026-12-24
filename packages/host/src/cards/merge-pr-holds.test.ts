// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { AUTOMATION_APP } from "@spi-code/core";
import { expect, it } from "vitest";
import {
  baseSha,
  cardId,
  check,
  checkName,
  collect,
  compareUrl,
  fixtureExec,
  graphPull,
  headSha,
  liveChecks,
  number,
  open,
  other,
  peer,
  primary,
  rawPull,
  repo,
  review,
  reviewsUrl,
  rules,
  rulesUrl,
  sends,
  url,
  useMergeFixture,
  validSweep,
  variableUrl,
  world,
} from "../../test/merge-pr-fixture.js";
import { mergePrTool } from "../tools/merge-pr.js";

useMergeFixture();

const cases: [string, () => void, string][] = [
  [
    "automation author",
    () => graphPull({ author: { __typename: "User", login: AUTOMATION_APP } }),
    "automation author not proved",
  ],
  ["template branch", () => graphPull({ headRefName: "typo" }), "template-sync branch not proved"],
  ["head repository", () => graphPull({ headRepository: null }), "head repository not read"],
  [
    "base repository",
    () => graphPull({ baseRepository: { nameWithOwner: peer } }),
    "base is not the fork's main",
  ],
  ["base branch", () => graphPull({ baseRefName: "staging" }), "base is not the fork's main"],
  ["head SHA", () => graphPull({ headRefOid: other }), "head or base moved"],
  ["main SHA", () => graphPull({}, other), "head or base moved"],
  [
    "base SHA",
    () => {
      world.replies[url] = { json: rawPull(repo, primary.pr, other) };
    },
    "head or base moved",
  ],
  ["draft", () => graphPull({ isDraft: null }), "draft state not read"],
  ["review decision", () => graphPull({ reviewDecision: "REVIEW_REQUIRED" }), "needs review"],
  [
    "approval only at the old head",
    () => {
      world.replies[reviewsUrl] = { json: [review(other)] };
    },
    "no approval at the bound head",
  ],
  [
    "last-push approval",
    () => {
      const [pullRule, checkRule] = rules;
      world.replies[rulesUrl] = {
        json: [
          {
            ...pullRule,
            parameters: { ...pullRule?.parameters, require_last_push_approval: false },
          },
          checkRule,
        ],
      };
    },
    "branch rules do not require the bound review",
  ],
  [
    "strict checks",
    () => {
      const [pullRule, checkRule] = rules;
      world.replies[rulesUrl] = {
        json: [
          pullRule,
          {
            ...checkRule,
            parameters: { ...checkRule?.parameters, strict_required_status_checks_policy: false },
          },
        ],
      };
    },
    "required checks are not strict",
  ],
  [
    "pinned check source",
    () => {
      world.replies[rulesUrl] = {
        json: [
          rules[0],
          {
            type: "required_status_checks",
            parameters: {
              strict_required_status_checks_policy: true,
              required_status_checks: [{ context: checkName, integration_id: 202 }],
            },
          },
        ],
      };
    },
    "Validation Summary: wrong source",
  ],
  [
    "unpinned red and green from different apps",
    () => {
      world.replies[liveChecks] = {
        json: { total_count: 2, check_runs: [check(headSha, 101), check(headSha, 202, "failure")] },
      };
    },
    "Validation Summary: failing",
  ],
  [
    "required checks page cut",
    () => {
      world.replies[liveChecks] = { json: { total_count: 2, check_runs: [check(headSha, 101)] } };
    },
    "Validation Summary: not read",
  ],
  [
    "required checks red",
    () => {
      world.replies[liveChecks] = {
        json: { total_count: 1, check_runs: [check(headSha, 101, "failure")] },
      };
    },
    "Validation Summary: failing",
  ],
  ["merge state", () => graphPull({ mergeStateStatus: "HAS_HOOKS" }), "merge state HAS_HOOKS"],
  [
    "auto-merge",
    () => {
      world.replies[url] = {
        json: { ...rawPull(repo, primary.pr, baseSha), auto_merge: { merge_method: "merge" } },
      };
    },
    "auto-merge is on",
  ],
  [
    "queue requirement",
    () => graphPull({ isMergeQueueEnabled: true }),
    "base requires a merge queue",
  ],
  [
    "queue entry",
    () => graphPull({ mergeQueueEntry: { id: "MQE_1" } }),
    "pull request is in the merge queue",
  ],
  [
    "core held gates",
    () =>
      graphPull({ commits: { nodes: [{ commit: { oid: headSha, statusCheckRollup: null } }] } }),
    "checks not read",
  ],
  [
    "delta JSON cut",
    () => {
      world.replies[compareUrl] = { stdout: '{"files":[' };
    },
    "template delta not read",
  ],
  [
    "mirror",
    () => {
      world.replies[variableUrl(repo)] = {
        json: { total_count: 1, variables: [{ name: "SYNC_MODE", value: "mirror" }] },
      };
    },
    "mirror fork",
  ],
  [
    "sync mode unread",
    () => {
      world.replies[variableUrl(repo)] = { stdout: "<html>Not available.</html>" };
    },
    "sync mode not read",
  ],
];

it.each(cases)("holds %s both when raising and when approving", async (field, change, reason) => {
  const exec = fixtureExec();
  const original = await validSweep(exec);
  const { host, threadId, raise } = open(exec);
  world.saved = original;
  const id = cardId(await raise());

  change();
  world.saved = await collect(exec);
  const otherThread = host.engine.create({ scope: "legal" });
  await host.decideCard({ threadId, cardId: id, decision: "decline" });
  const refused = await mergePrTool({ cards: host.cards, latest: () => world.saved }, repo, {
    threadId: otherThread,
    signal: new AbortController().signal,
  }).tool.handler(
    { number },
    { sessionId: "session", toolCallId: "bad", toolName: "merge_pr", arguments: { number } },
  );
  expect(refused).toMatchObject({ raised: false, reason: expect.stringContaining(reason) });
  expect(host.engine.read(otherThread).cards).toEqual([]);

  world.saved = original;
  const fresh = await mergePrTool({ cards: host.cards, latest: () => world.saved }, repo, {
    threadId: otherThread,
    signal: new AbortController().signal,
  }).tool.handler(
    { number },
    { sessionId: "session", toolCallId: "retry", toolName: "merge_pr", arguments: { number } },
  );
  const card = cardId(fresh);
  const result = await host.decideCard({
    threadId: otherThread,
    cardId: card,
    decision: "approve",
  });
  expect(result).toMatchObject({
    decided: true,
    card: {
      state: [
        "head repository",
        "draft",
        "required checks page cut",
        "core held gates",
        "delta JSON cut",
        "sync mode unread",
      ].includes(field)
        ? "waiting"
        : "binding failed",
      outcome: { reason: expect.stringContaining(reason) },
    },
  });
  expect(host.cards.listIntents()).toEqual([]);
  expect(sends()).toEqual([]);
});
