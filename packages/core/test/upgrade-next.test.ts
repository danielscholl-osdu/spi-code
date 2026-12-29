// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { buildBriefing } from "../src/brief/index";
import { STACK_REPO } from "../src/config";
import type { Facts, PrFact, RepoFact } from "../src/facts";
import { buildModel } from "../src/model/index";
import { sweep1116Context as context, SWEEP_1116_NOW, sweep1116Facts } from "./sweep-1116";

const recorded = JSON.parse(
  readFileSync(new URL("./fixtures/program-prs-1208.json", import.meta.url), "utf8"),
) as { asOf: string; prs: PrFact[] };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const STACK_PRS = recorded.prs.filter(({ repo }) => repo === STACK_REPO);
const [RELEASE] = STACK_PRS;
if (!RELEASE) throw new Error("8 Dec has #529");

function stackOf(facts: Facts): RepoFact {
  const repo = facts.github.data?.repos[STACK_REPO];
  if (!repo) throw new Error("16 Nov reads the stack repository");
  return repo;
}

/** The 16 Nov sweep with osdu-spi-stack's PRs as read on 8 Dec and v2.1.0 the latest published. */
function facts1208(prs: readonly PrFact[] = STACK_PRS): Facts {
  const facts = sweep1116Facts();
  const stack = stackOf(facts);
  stack.prs = clone([...prs]);
  stack.openPrs = stack.prs.length;
  stack.release = {
    tag: "v2.1.0",
    at: "2026-12-04T15:00:00Z",
    url: `https://github.com/${STACK_REPO}/releases/tag/v2.1.0`,
  };
  return facts;
}

const release = (number: number, version: string): PrFact => ({
  ...clone(RELEASE),
  number,
  title: `chore: release ${version}`,
  url: `https://github.com/${STACK_REPO}/pull/${number}`,
});

function upgradeLane(facts: Facts, voice = context) {
  const model = buildModel(facts, SWEEP_1116_NOW, { dismissed: [] }, voice);
  const { environment } = buildBriefing(
    model,
    { state: "clear", problems: [] },
    SWEEP_1116_NOW,
    voice,
  );
  const lane = environment.lanes.find(({ id }) => id === "upgrade");
  if (!lane) throw new Error("The environment draws an Upgrade lane");
  return { lane, stack: model.stack };
}

describe("the Upgrade lane names the next version and the release PR it waits on", () => {
  test("a whole read with exactly one release PR above the latest pairs them", () => {
    const { lane, stack } = upgradeLane(facts1208());
    expect(lane.next).toEqual({
      version: "2.2.0",
      pr: { number: 529, url: `https://github.com/${STACK_REPO}/pull/529` },
      text: "v2.2.0 waits on PR #529",
    });
    expect(stack.next?.pr.number).toBe(529);
  });

  test("the app's words name the next version and add what the release PR's own row says; the default voice sends the same bytes", () => {
    const { lane } = upgradeLane(facts1208(), { ...context, words: "app" });
    expect(lane.next).toMatchObject({
      text: "v2.2.0 next",
      waits: "Upgrade to v2.2.0 waits on it",
    });
    const plain = upgradeLane(facts1208()).lane;
    expect(JSON.stringify(plain.next)).toBe(
      JSON.stringify({
        version: "2.2.0",
        pr: { number: 529, url: `https://github.com/${STACK_REPO}/pull/529` },
        text: "v2.2.0 waits on PR #529",
      }),
    );
  });

  test.each([
    [
      "two release PRs, both above the latest",
      () => facts1208([...STACK_PRS, release(530, "2.3.0")]),
    ],
    ["two release PRs, one at the latest", () => facts1208([...STACK_PRS, release(530, "2.1.0")])],
    ["no release PR", () => facts1208(STACK_PRS.filter(({ number }) => number !== 529))],
    ["the only release PR at the latest", () => facts1208([release(529, "2.1.0")])],
    ["the only release PR below the latest", () => facts1208([release(529, "2.0.3")])],
    ["the only release PR a pre-release", () => facts1208([release(529, "2.2.0-rc.1")])],
    [
      "the latest published a pre-release",
      () => {
        const facts = facts1208();
        const published = stackOf(facts).release;
        if (published) published.tag = "v2.1.0-rc.1";
        return facts;
      },
    ],
    [
      "a release PR whose title names no version",
      () => facts1208([{ ...clone(RELEASE), title: "chore: release main" }]),
    ],
    [
      "a PR whose labels were cut, which could be a second release PR",
      () =>
        facts1208(
          STACK_PRS.map((pr) => (pr.number === 522 ? { ...pr, labelsCut: true as const } : pr)),
        ),
    ],
    [
      "a capped read with the one release PR visible",
      () => {
        const facts = facts1208();
        stackOf(facts).openPrs = STACK_PRS.length + 1;
        return facts;
      },
    ],
    [
      "the latest published version not read",
      () => {
        const facts = facts1208();
        delete stackOf(facts).release;
        return facts;
      },
    ],
    [
      "the PR list not read",
      () => {
        const facts = facts1208();
        Object.assign(stackOf(facts), { prs: [], prsUnread: true, openPrs: undefined });
        return facts;
      },
    ],
    [
      "the PR list not read, with the release PR still held",
      () => {
        const facts = facts1208();
        Object.assign(stackOf(facts), { prsUnread: true });
        return facts;
      },
    ],
    [
      "a PR list kept from an earlier read",
      () => {
        const facts = facts1208();
        const data = facts.github.data;
        if (!data) throw new Error("16 Nov reads GitHub");
        data.programReads = {
          ...data.programReads,
          [STACK_REPO]: {
            pullRequests: {
              source: "github-list",
              object: `${STACK_REPO}@pullRequests`,
              observedAt: recorded.asOf,
              completeness: { kind: "complete" },
              failure: "HTTP 502",
              retainedFrom: "2026-12-08T18:00:00.000Z",
            },
          },
        };
        return facts;
      },
    ],
  ])("leaves the lane as it was with %s", (_, facts) => {
    const { lane, stack } = upgradeLane(facts());
    expect(lane.next).toBeUndefined();
    expect(stack.next).toBeUndefined();
  });

  test("pairs only the Upgrade lane", () => {
    const model = buildModel(facts1208(), SWEEP_1116_NOW, { dismissed: [] }, context);
    const { environment } = buildBriefing(
      model,
      { state: "clear", problems: [] },
      SWEEP_1116_NOW,
      context,
    );
    expect(environment.lanes.filter(({ next }) => next).map(({ id }) => id)).toEqual(["upgrade"]);
  });
});
