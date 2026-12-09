// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { todayLines } from "../src/brief/lines";
import { todaySummary } from "../src/brief/today-summary";
import { STACK_REPO, TEMPLATE_REPO } from "../src/config";
import type { Facts, IssueFact, PrFact } from "../src/facts";
import {
  sweep1116Context as context,
  sweep1116Facts,
  sweep1116Items,
  sweep1116Model,
} from "./sweep-1116";

const recorded = JSON.parse(
  readFileSync(new URL("./fixtures/program-prs-1208.json", import.meta.url), "utf8"),
) as { asOf: string; prs: PrFact[] };
const now = new Date(recorded.asOf);
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** The 16 Nov forks with the program repositories as read on 8 Dec. */
function facts1208(prs: readonly PrFact[] = recorded.prs): Facts {
  const facts = sweep1116Facts();
  for (const repo of [TEMPLATE_REPO, STACK_REPO]) {
    const fact = facts.github.data?.repos[repo];
    if (!fact) throw new Error(`16 Nov reads ${repo}`);
    fact.prs = clone(prs.filter((pr) => pr.repo === repo));
    fact.openPrs = fact.prs.length;
    fact.issues = [];
    fact.openIssues = 0;
  }
  return facts;
}

function project(facts: Facts) {
  const model = sweep1116Model(facts);
  const items = sweep1116Items(model);
  const lines = todayLines(model, items, now, context);
  const { causes } = todaySummary({ model, facts, items, lines, since: undefined, now, context });
  return { causes, lines };
}

const objects = (row: { forks: { objects: { url: string }[] }[] }) =>
  row.forks.flatMap((fork) => fork.objects.map(({ url }) => url));
const lineUrls = (lines: ReturnType<typeof project>["lines"]) =>
  new Set(lines.flatMap((line) => line.members.flatMap((m) => [m.subject, m.primary?.url])));
const pull = (url: string) => `https://github.com/${url}`;

describe("program repositories' own Backlog rows on 8 Dec", () => {
  test("osdu-spi-stack's release PR and two Dependabot PRs get rows of their own; the fork row counts forks only", () => {
    const { causes } = project(facts1208());
    const stack = causes.rows.filter(({ repository }) => repository === STACK_REPO);
    expect(stack).toMatchObject([
      {
        id: `release:${STACK_REPO}`,
        kind: "release",
        count: 1,
        forkCount: 0,
        home: "environment",
        detail: "chore: release 2.2.0",
        forks: [{ fork: "osdu-spi-stack", group: "program", objects: [{ label: "PR #529" }] }],
      },
      {
        id: `dependabot:${STACK_REPO}`,
        kind: "dependabot",
        count: 2,
        home: "environment",
        detail: "python-minor-patch group · gh-actions group",
        forks: [{ fork: "osdu-spi-stack", count: 2 }],
      },
    ]);
    expect(causes.rows.filter(({ repository }) => repository === TEMPLATE_REPO)).toMatchObject([
      { kind: "release", count: 1, home: "engineering", detail: "chore: release 2.1.0" },
    ]);
    const forks = causes.rows.find(({ kind, repository }) => kind === "dependabot" && !repository);
    if (!forks) throw new Error("16 Nov's forks hold Dependabot PRs");
    expect(forks.forks.every(({ group }) => group === "fork")).toBe(true);
    expect(forks.count).toBe(forks.forks.reduce((sum, { count }) => sum + count, 0));
    expect(objects(forks).some((url) => url.includes("osdu-spi-stack"))).toBe(false);
  });

  test("the program PRs add nothing to To do, and no PR sits on two rows or on a row and a line", () => {
    const without = project(facts1208([]));
    const { causes, lines } = project(facts1208());
    const waiting = (held: typeof lines) =>
      held.filter(({ section }) => section === "waiting").flatMap(({ members }) => members.length);
    expect(waiting(lines)).toEqual(waiting(without.lines));
    const urls = causes.rows.flatMap(objects);
    expect(new Set(urls).size).toBe(urls.length);
    const held = lineUrls(lines);
    expect(urls.filter((url) => held.has(url))).toEqual([]);
    for (const { url } of recorded.prs)
      expect(urls.filter((found) => found === url)).toHaveLength(1);
  });

  test("of two release PRs on one program repository, the green one is Backlog and the red one the release-red line", () => {
    const [release] = recorded.prs;
    if (!release) throw new Error("8 Dec has #529");
    const red: PrFact = {
      ...clone(release),
      number: 530,
      url: pull(`${STACK_REPO}/pull/530`),
      checks: release.checks.map((check, index) =>
        index === 0 ? { ...check, id: check.id + 1, conclusion: "FAILURE" } : check,
      ),
    };
    const { causes, lines } = project(facts1208([release, red]));
    const backlog = causes.rows.filter(({ kind }) => kind === "release").flatMap(objects);
    expect(backlog.filter((url) => url.includes(STACK_REPO))).toEqual([release.url]);
    const member = lines
      .flatMap((line) => line.members.map((m) => ({ section: line.section, ...m })))
      .find(({ id }) => id === `release-red:${STACK_REPO}#530`);
    expect(member).toMatchObject({
      section: "waiting",
      primary: { url: red.url },
      cause: `Release PR #530 fails ${release.checks[0]?.name}.`,
      steps: ["Open the failed check on GitHub; SPI Code could not read its job."],
      evidence: { notRead: [`${release.checks[0]?.name} job`] },
    });
    expect([...lineUrls(lines)].filter((url) => url === release.url)).toEqual([]);
  });

  test("a release PR whose failed check was retried and is running again is read by its latest check, so Backlog", () => {
    const [release] = recorded.prs;
    if (!release) throw new Error("8 Dec has #529");
    const [first] = release.checks;
    if (!first) throw new Error("#529 has checks");
    const retried = {
      ...clone(release),
      checks: [
        { ...first, conclusion: "FAILURE" },
        { ...first, id: first.id + 1, status: "IN_PROGRESS", conclusion: undefined },
        ...release.checks.slice(1),
      ],
    };
    const { causes } = project(facts1208([retried]));
    expect(causes.rows.find(({ id }) => id === `release:${STACK_REPO}`)).toMatchObject({
      count: 1,
    });
  });

  test("a program release PR carries when it opened only when the time was read; a fork's never does", () => {
    const { causes } = project(facts1208());
    const since = (repository?: string) =>
      causes.rows
        .filter((row) => row.kind === "release" && row.repository === repository)
        .flatMap(({ forks }) => forks.flatMap((fork) => fork.objects.map((o) => o.since)));
    expect(since(STACK_REPO)).toEqual(["2026-12-08T20:36:04Z"]);
    expect(since(undefined).length).toBeGreaterThan(0);
    expect(since(undefined).every((at) => at === undefined)).toBe(true);
    const [release] = recorded.prs;
    if (!release) throw new Error("8 Dec has #529");
    const { causes: unread } = project(facts1208([{ ...release, createdAt: "not read" }]));
    expect(
      unread.rows.find(({ id }) => id === `release:${STACK_REPO}`)?.forks[0]?.objects[0],
    ).not.toHaveProperty("since");
  });
});

function stack(facts: Facts) {
  const fact = facts.github.data?.repos[STACK_REPO];
  if (!fact) throw new Error("16 Nov reads the stack");
  return fact;
}

describe("a program repository's list not read whole", () => {
  test("a capped pull list makes its rows lower bounds, and a kind it showed none of says not read", () => {
    const facts = facts1208();
    stack(facts).openPrs = 5;
    const rows = project(facts).causes.rows.filter(({ repository }) => repository === STACK_REPO);
    expect(rows.map(({ kind, count, forks }) => [kind, count, forks[0]?.notRead])).toEqual([
      ["release", 1, true],
      ["dependabot", 2, true],
      ["other", 0, true],
    ]);
  });

  test("an unread pull list draws not read for every PR kind, never zero, and keeps its issues", () => {
    const facts = facts1208();
    Object.assign(stack(facts), { prs: [], prsUnread: true, openPrs: undefined });
    stack(facts).issues = [issue(STACK_REPO, 7)];
    stack(facts).openIssues = 1;
    const rows = project(facts).causes.rows.filter(({ repository }) => repository === STACK_REPO);
    expect(rows.map(({ kind, count, forks }) => [kind, count, forks[0]?.notRead])).toEqual([
      ["release", 0, true],
      ["dependabot", 0, true],
      ["other", 0, true],
      ["issue", 1, undefined],
    ]);
  });
});

function issue(repo: string, number: number, labels = ["human-required"]): IssueFact {
  return {
    repo,
    number,
    url: pull(`${repo}/issues/${number}`),
    title: `Review ${repo} settings`,
    labels,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    comments: 0,
  };
}

describe("program repositories' human-required issues", () => {
  test.each([
    [TEMPLATE_REPO, "engineering"],
    [STACK_REPO, "environment"],
  ])("one on %s gives it an issue row homed on %s that no fork row counts", (repo, home) => {
    const facts = facts1208([]);
    const fact = facts.github.data?.repos[repo];
    if (!fact) throw new Error(`16 Nov reads ${repo}`);
    fact.issues = [issue(repo, 7), issue(repo, 8, ["question"])];
    fact.openIssues = 2;
    const { causes } = project(facts);
    expect(causes.rows.filter((row) => row.kind === "issue" && row.repository)).toEqual([
      expect.objectContaining({
        id: `issue:${repo}`,
        repository: repo,
        home,
        count: 1,
        detail: `Review ${repo} settings`,
        forks: [
          expect.objectContaining({
            group: "program",
            objects: [expect.objectContaining({ url: pull(`${repo}/issues/7`) })],
          }),
        ],
      }),
    ]);
    expect(
      causes.rows
        .filter((row) => !row.repository)
        .flatMap(objects)
        .filter((url) => url.includes(`${repo}/`)),
    ).toEqual([]);
    expect(
      causes.notRead.issue.some((name) => name.startsWith(`${fact.repo.split("/")[1]}:`)),
    ).toBe(false);
  });

  test.each([
    ["capped", { openIssues: 3 }, 1, true],
    ["not read", { issues: [], issuesUnread: true as const, openIssues: undefined }, 0, true],
  ])("a %s issue list gives a lower bound or not read, never zero", (_, read, count, notRead) => {
    const facts = facts1208([]);
    Object.assign(stack(facts), { issues: [issue(STACK_REPO, 7)], openIssues: 1 }, read);
    const row = project(facts).causes.rows.find(({ id }) => id === `issue:${STACK_REPO}`);
    expect(row).toMatchObject({ count, forks: [{ notRead }] });
  });
});
