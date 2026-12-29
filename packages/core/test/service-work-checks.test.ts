// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT
//
// Copyright (c) 2026 T3 Tools Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import { expect, test } from "vitest";
import { forkRequests } from "../src/brief/service/requests";
import { serviceWork } from "../src/brief/service-work";
import { checksOf, pullRequestChecksState } from "../src/brief/service-work-checks";
import {
  type CheckFact,
  emptyFacts,
  type Facts,
  type GithubLists,
  type PrFact,
  type RepoFact,
} from "../src/facts";
import { buildModel } from "../src/model/index";
import sweep1106 from "./fixtures/upstream-1106.json";
import { sweep1116Context } from "./sweep-1116";

// Check combinations in T3 Code's pullRequestDetail.logic.test.ts, plus terminal edge cases.
test.each([
  [["success"], "passing"],
  [["success", "pending"], "pending"],
  [["action-required"], "pending"],
  [["failure"], "failing"],
  [["failure", "pending"], "failing"],
  [["cancelled", "success"], "failing"],
  [["neutral"], null],
  [[], null],
] as const)("classifies %j as %s", (statuses, state) => {
  expect(pullRequestChecksState(statuses.map((status) => ({ status })))).toBe(state);
});

test("keeps the newest attempt and names failed checks beside the passed count", () => {
  expect(
    checksOf([
      { id: 1, name: "Build", status: "COMPLETED", conclusion: "FAILURE" },
      { id: 2, name: "Build", status: "COMPLETED", conclusion: "SUCCESS" },
      { id: 3, name: "license/cla", status: "COMPLETED", conclusion: "FAILURE" },
    ]),
  ).toEqual({ state: "failing", passed: 1, failed: ["license/cla"] });
});

test("counts skipped checks apart from the passed", () => {
  const check = (id: number, conclusion: string, status = "COMPLETED") => ({
    id,
    name: `Check ${id}`,
    status,
    conclusion,
  });
  expect(
    checksOf([
      check(1, "SUCCESS"),
      check(2, "SKIPPED"),
      check(3, "SKIPPED"),
      check(4, "NEUTRAL"),
      check(5, "SKIPPED", "QUEUED"),
    ]),
  ).toEqual({ state: "pending", passed: 1, failed: [], skipped: 2 });
});

test("distinguishes an empty list from skipped and neutral checks", () => {
  expect(checksOf([])).toEqual({ state: null, passed: 0, failed: [], skipped: 0 });
  expect(
    checksOf([
      { id: 1, name: "Optional", status: "COMPLETED", conclusion: "SKIPPED" },
      { id: 2, name: "Report", status: "COMPLETED", conclusion: "NEUTRAL" },
    ]),
  ).toEqual({ state: null, passed: 0, failed: [], skipped: 2 });
});

/** The 1106 sweep with every fork's lists held apart from its record, as a real sweep holds them. */
function heldSweep(edit: (repos: Record<string, RepoFact>) => void = () => {}) {
  const facts = {
    ...emptyFacts(),
    ...(structuredClone(sweep1106) as unknown as Partial<Facts>),
  } as Facts;
  const { github } = facts;
  if (!github.data) throw new Error("The sweep lacks GitHub");
  edit(github.data.repos);
  const observedAt = facts.sweep?.at ?? "";
  github.data.lists = Object.fromEntries(
    sweep1116Context.fleet.forks.flatMap(({ repo }): [string, GithubLists][] => {
      const fork = github.data?.repos[repo];
      if (!fork) return [];
      const list = <T>(name: keyof GithubLists, rows: T[], total = rows.length) => ({
        read: {
          source: "github-list",
          object: `${repo}@${name}`,
          observedAt,
          completeness: { kind: "complete" as const },
        },
        data: { rows, total },
      });
      return [
        [
          repo,
          {
            pullRequests: list("pullRequests", fork.prs, fork.openPrs),
            issues: list("issues", fork.issues, fork.openIssues),
            pastPrs: list("pastPrs", fork.pastPrs ?? []),
            closedIssues: list("closedIssues", fork.closedIssues ?? []),
          },
        ],
      ];
    }),
  );
  const model = buildModel(facts, new Date(observedAt), { reads: {} }, sweep1116Context);
  const work = serviceWork(model, facts, {}, new Map());
  const tab = [...work.values()].flatMap(({ pulls }) =>
    pulls.rows.flatMap((row) => (row.state === "open" ? [[row.url, row.checks] as const] : [])),
  );
  const rows = model.lines.flatMap((line) =>
    forkRequests({ facts, reads: {}, now: new Date() }, line).pulls.rows.map(
      ({ url, pr }) => [url, checksOf(pr?.checks ?? [])] as const,
    ),
  );
  const own = model.lines.flatMap(({ prs }) =>
    prs.map(({ pr }) => [pr.url, checksOf(pr.checks)] as const),
  );
  return {
    tab: Object.fromEntries(tab),
    rows: Object.fromEntries(rows),
    model: Object.fromEntries(own),
  };
}

test("reads every open pull request of a held list as the model does", () => {
  const { tab, rows, model } = heldSweep();
  expect(Object.keys(model)).toHaveLength(30);
  expect(tab).toEqual(model);
  expect(rows).toEqual(model);
});

const cla: CheckFact = { id: 1, name: "license/cla", status: "QUEUED" };
const image: CheckFact = {
  ...{ id: 2, name: "Docker Build", workflow: "Validation" },
  ...{ status: "COMPLETED", conclusion: "SKIPPED" },
};
const build: CheckFact = {
  ...{ id: 3, name: "Java Build", workflow: "Validation" },
  ...{ status: "COMPLETED", conclusion: "SUCCESS" },
};
const running = {
  ...build,
  id: 4,
  name: "Unit Tests",
  status: "IN_PROGRESS",
  conclusion: undefined,
};
const failed = { ...build, id: 5, name: "Unit Tests", conclusion: "FAILURE" };
const app = { author: "osdu-spi-automation", authorApp: true };
const person = { author: "ada", authorApp: false };
const passing: ReturnType<typeof checksOf> = { state: "passing", passed: 1, failed: [] };

test.each<[string, Partial<PrFact>, CheckFact[], ReturnType<typeof checksOf>]>([
  ["an app's, only the CLA unfinished", app, [cla, image, build], passing],
  ["a person's, the CLA unfinished", person, [cla, image, build], { ...passing, state: "pending" }],
  [
    "an app's, nothing but noise",
    app,
    [cla, image],
    { state: null, passed: 0, failed: [], skipped: 0 },
  ],
  ["an app's, a real check running", app, [cla, build, running], { ...passing, state: "pending" }],
  [
    "an app's, a real check failed",
    app,
    [cla, build, failed],
    { state: "failing", passed: 1, failed: ["Unit Tests"] },
  ],
  [
    "an app's, the CLA failed",
    app,
    [{ ...cla, status: "COMPLETED", conclusion: "FAILURE" }, build],
    passing,
  ],
])("counts a held pull request without its noise: %s", (_, author, checks, expected) => {
  let url = "";
  const { tab, rows } = heldSweep((repos) => {
    const pr = sweep1116Context.fleet.forks.flatMap(({ repo }) => repos[repo]?.prs ?? [])[0];
    if (!pr) throw new Error("The sweep has no open pull request");
    Object.assign(pr, author, { checks });
    url = pr.url;
  });
  expect(tab[url]).toEqual(expected);
  expect(rows[url]).toEqual(expected);
});
