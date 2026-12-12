// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { todayCounts } from "@spi-code/contracts";
import { describe, expect, test } from "vitest";
import { todayLines } from "../src/brief/lines";
import { todaySummary } from "../src/brief/today-summary";
import { STACK_REPO, TEMPLATE_REPO } from "../src/config";
import type { ReadRecord } from "../src/evidence/index";
import type { Facts, IssueFact, PrFact } from "../src/facts";
import { buildModel } from "../src/model/index";
import type { SweepReads } from "../src/sweep/index";
import {
  sweep1116Context as context,
  SWEEP_1116_NOW,
  sweep1116Facts,
  sweep1116Items,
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

function project(facts: Facts, reads?: SweepReads) {
  const model = buildModel(
    facts,
    SWEEP_1116_NOW,
    { dismissed: [], ...(reads ? { reads } : {}) },
    context,
  );
  const items = sweep1116Items(model);
  const lines = todayLines(model, items, now, context);
  const { causes, canWait } = todaySummary({
    model,
    facts,
    items,
    lines,
    since: undefined,
    now,
    context,
    ...(reads ? { reads } : {}),
  });
  return { causes, canWait, lines };
}

const objects = (row: { forks: { objects: { url: string }[] }[] }) =>
  row.forks.flatMap((fork) => fork.objects.map(({ url }) => url));
const lineUrls = (lines: ReturnType<typeof project>["lines"]) =>
  new Set(lines.flatMap((line) => line.members.flatMap((m) => [m.subject, m.primary?.url])));
const pull = (url: string) => `https://github.com/${url}`;
const holding = (lines: ReturnType<typeof project>["lines"], url: string) =>
  lines.find((line) => line.members.some((member) => member.primary?.url === url));
const release309 = () => {
  const release = recorded.prs.find(({ repo, number }) => repo === TEMPLATE_REPO && number === 309);
  if (!release) throw new Error("8 Dec has #309");
  return clone(release);
};
const templateCounts = (lines: ReturnType<typeof project>["lines"]) =>
  todayCounts({
    lines: lines.filter(
      (line) =>
        line.members.some(({ home }) => home === "engineering") &&
        line.members.every(({ home }) => home === "engineering"),
    ),
  });

test.each([
  ["release with a version", "release", "chore: release 2.1.0", "Release 2.1.0", "tag"],
  ["release without a version", "release", "chore: release", "Release PR", "tag"],
  ["Dependabot", "dependabot", "Bump the Java group", "Dependabot PR", "bot"],
  ["other", "human", "feat: carry a provider change", "Other PR", "pr"],
] as const)(
  "an osdu-spi %s To do row names the class, keeps the title as detail and draws its icon",
  (_case, className, title, what, icon) => {
    const pr = release309();
    pr.number = 310;
    pr.title = title;
    pr.url = `https://github.com/${TEMPLATE_REPO}/pull/${pr.number}`;
    pr.head =
      className === "release"
        ? "release-please--branches--main"
        : className === "dependabot"
          ? "dependabot/maven/java-1234"
          : "feature/provider-change";
    pr.author =
      className === "release"
        ? "app/osdu-spi-automation"
        : className === "dependabot"
          ? "app/dependabot"
          : "octocat";
    pr.labels = className === "release" ? ["autorelease: pending"] : [];
    pr.reviewDecision = "REVIEW_REQUIRED";
    const line = holding(project(facts1208([pr])).lines, pr.url);
    expect(line).toMatchObject({ what, detail: title, icon });
    expect(line?.headline).toBe(what);
  },
);

test.each([
  ["other", "feature/x", "octocat", "chore: release 3.0.0"],
  ["Dependabot", "dependabot/maven/java-1234", "app/dependabot", "Bump the Java group"],
] as const)(
  "an osdu-spi %s To do row with cut labels keeps today's title and station icon",
  (_class, head, author, title) => {
    const change = release309();
    Object.assign(change, {
      number: 310,
      url: `https://github.com/${TEMPLATE_REPO}/pull/310`,
      title,
      head,
      author,
      labels: [],
      labelsCut: true as const,
      reviewDecision: "REVIEW_REQUIRED",
    });
    const line = holding(project(facts1208([change])).lines, change.url);
    expect(line?.what).toBe(line?.headline);
    expect(line?.headline).toBe(
      `${head.startsWith("dependabot/") ? "Dependabot PR" : "PR"} #310 ${title}`,
    );
    expect(line?.icon).toBeUndefined();
    expect(line?.members[0]?.station).toBe("template");
  },
);

test("an osdu-spi release To do row proves its class from the head when labels were cut", () => {
  const release = release309();
  Object.assign(release, {
    number: 310,
    url: `https://github.com/${TEMPLATE_REPO}/pull/310`,
    title: "chore: release 3.0.0",
    head: "release-please--branches--main",
    author: "app/osdu-spi-automation",
    labels: [],
    labelsCut: true as const,
    reviewDecision: "REVIEW_REQUIRED",
  });
  const line = holding(project(facts1208([release])).lines, release.url);
  expect(line).toMatchObject({
    what: "Release 3.0.0",
    detail: "chore: release 3.0.0",
    icon: "tag",
    headline: "Release 3.0.0",
  });
});

describe("program repositories' own Backlog rows on 8 Dec", () => {
  test.each([
    [TEMPLATE_REPO, "release"],
    [TEMPLATE_REPO, "dependabot"],
    [TEMPLATE_REPO, "other"],
    [STACK_REPO, "release"],
    [STACK_REPO, "dependabot"],
    [STACK_REPO, "other"],
  ] as const)("keeps %s's %s PR in its class row, including drafts", (repo, kind) => {
    const base = release309();
    const pr = {
      ...base,
      repo,
      number: kind === "release" ? 901 : kind === "dependabot" ? 902 : 903,
      draft: kind === "other",
      title:
        kind === "release"
          ? "chore: release 2.1.0"
          : kind === "dependabot"
            ? "Bump a dependency"
            : "Draft: carry a change",
      head:
        kind === "release"
          ? "release-please--branches--main"
          : kind === "dependabot"
            ? "dependabot/maven/dependency-1234"
            : "feature/provider-change",
      author:
        kind === "release"
          ? "app/osdu-spi-automation"
          : kind === "dependabot"
            ? "app/dependabot"
            : "octocat",
      labels: kind === "release" ? ["autorelease: pending"] : [],
      url: `https://github.com/${repo}/pull/${kind === "release" ? 901 : kind === "dependabot" ? 902 : 903}`,
    };
    const row = project(facts1208([pr])).causes.rows.find(
      ({ repository, kind: rowKind }) => repository === repo && rowKind === kind,
    );
    expect(objects(row ?? { forks: [] })).toContain(pr.url);
  });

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

  describe("osdu-spi's release PR gate", () => {
    test("#309's review-required gate moves once from Backlog to To do on Template and Overview", () => {
      const before = project(facts1208([release309()]));
      const release = { ...release309(), reviewDecision: "REVIEW_REQUIRED" };
      const after = project(facts1208([release]));
      const line = holding(after.lines, release.url);
      expect(line?.section).toBe("waiting");
      expect(line?.members.filter(({ primary }) => primary?.url === release.url)).toHaveLength(1);
      expect(after.causes.rows.flatMap(objects)).not.toContain(release.url);
      expect(todayCounts({ lines: after.lines }).waiting).toBe(
        todayCounts({ lines: before.lines }).waiting + 1,
      );
      expect(templateCounts(after.lines).waiting).toBe(templateCounts(before.lines).waiting + 1);
    });

    test("the forks' release Backlog row does not move", () => {
      const before = project(facts1208());
      const release = release309();
      release.reviewDecision = "REVIEW_REQUIRED";
      const after = project(
        facts1208([...recorded.prs.filter(({ repo }) => repo !== TEMPLATE_REPO), release]),
      );
      const stackBefore = before.causes.rows.find(({ id }) => id === `release:${STACK_REPO}`);
      const stackAfter = after.causes.rows.find(({ id }) => id === `release:${STACK_REPO}`);
      expect(stackAfter).toEqual(stackBefore);
    });

    test("an own red check moves #309 to Blocked", () => {
      const release = release309();
      const check = release.checks[0];
      if (!check) throw new Error("#309 has checks");
      check.conclusion = "FAILURE";
      const facts = facts1208([release]);
      const data = facts.details.data;
      if (!data) throw new Error("The fixture reads check details");
      data[`${release.repo}#${check.id}`] = {
        id: check.id,
        name: check.name,
        status: "completed",
        conclusion: "failure",
        url: check.url ?? "https://github.com/Azure/osdu-spi/actions",
        steps: [],
        failedStep: "Build",
        reason: "unit test failed",
      };
      const { lines, causes } = project(facts);
      expect(holding(lines, release.url)?.section).toBe("blocked");
      expect(causes.rows.flatMap(objects)).not.toContain(release.url);
    });

    test.each([
      ["Dependabot", "dependabot/npm_and_yarn/example", "dependabot"],
      ["Other", "feat/workflow", "other"],
    ] as const)(
      "an unread %s gate stays on its Backlog row with a not-read mark",
      (_kind, head, door) => {
        const change = pr(TEMPLATE_REPO, door === "dependabot" ? 613 : 614, head);
        const { lines, causes } = project(facts1208([change]));
        expect(holding(lines, change.url)).toBeUndefined();
        expect(causes.rows.find(({ id }) => id === `${door}:${TEMPLATE_REPO}`)).toMatchObject({
          count: 1,
          forks: [{ notRead: true, objects: [{ url: change.url }] }],
        });
      },
    );

    test("an environment check follows its gate instead of becoming its own failure", () => {
      const release = release309();
      release.reviewDecision = "REVIEW_REQUIRED";
      const check = release.checks[0];
      if (!check) throw new Error("#309 has checks");
      Object.assign(check, {
        name: "Deploy and Test",
        workflow: "Validation",
        conclusion: "FAILURE",
      });
      const facts = facts1208([release]);
      const data = facts.details.data;
      if (!data) throw new Error("The fixture reads check details");
      data[`${release.repo}#${check.id}`] = {
        id: check.id,
        name: check.name,
        status: "completed",
        conclusion: "failure",
        url: check.url ?? "https://github.com/Azure/osdu-spi/actions",
        steps: [],
        failedStep: "Borrow",
        reason: "shared stack is not deployable",
      };
      const member = holding(project(facts).lines, release.url)?.members.find(
        ({ primary }) => primary?.url === release.url,
      );
      expect(member?.blockedBy).toMatch(/^stack:/);
    });

    test.each([
      [
        "review decision",
        (release: PrFact) => {
          delete release.reviewDecision;
          release.mergeState = "CLEAN";
          return release;
        },
      ],
      [
        "checks",
        (release: PrFact) => {
          release.reviewDecision = "REVIEW_REQUIRED";
          release.checks = [];
          return release;
        },
      ],
    ])("an unread %s leaves #309 uncounted with a not-read mark", (_kind, edit) => {
      const release = edit(release309());
      const { lines, causes } = project(facts1208([release]));
      expect(holding(lines, release.url)).toBeUndefined();
      const row = causes.rows.find(({ id }) => id === `release:${TEMPLATE_REPO}`);
      expect(row?.count).toBe(1);
      expect(row?.forks[0]?.notRead).toBe(true);
    });

    test("a partial #309 read keeps its one count with an at-least mark", () => {
      const release = {
        ...release309(),
        reviewDecision: "REVIEW_REQUIRED",
        checksCut: true as const,
      };
      const { lines, causes } = project(facts1208([release]));
      const line = holding(lines, release.url);
      expect(line?.section).toBe("waiting");
      expect(line?.status).toEqual([{ n: 1, word: "to do", atLeast: true }]);
      expect(causes.rows.flatMap(objects)).not.toContain(release.url);
    });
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

  test("a red release whose failed job was not read says cause not read beside its check on a program row, not on a fork's", () => {
    const facts = facts1208([...recorded.prs, redRelease()]);
    const fork = Object.values(facts.github.data?.repos ?? {})
      .flatMap((repo) => (repo.repo === STACK_REPO || repo.repo === TEMPLATE_REPO ? [] : repo.prs))
      .find(({ head, checks }) => head.startsWith("release-please--") && checks.length > 0);
    if (!fork) throw new Error("16 Nov has a fork release PR with checks");
    fork.checks = fork.checks.map((check, index) =>
      index === 0 ? { ...check, id: check.id + 1, conclusion: "FAILURE" } : check,
    );
    const { lines } = project(facts);
    const line = (id: string) => lines.find(({ members }) => members.some((m) => m.id === id));
    expect(line(`release-red:${STACK_REPO}#530`)).toMatchObject({
      headline: expect.stringContaining(`fails ${recorded.prs[0]?.checks[0]?.name}`),
      detail: "cause not read",
    });
    const forkLine = line(`release-red:${fork.repo}#${fork.number}`);
    expect(forkLine?.members[0]?.evidence?.notRead).toEqual([`${fork.checks[0]?.name} job`]);
    expect(forkLine).not.toHaveProperty("detail");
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

const KEPT_AT = "2026-12-08T18:00:00.000Z";
const listRead = (
  repo: string,
  list: "pullRequests" | "issues" | "pastPrs",
  failure?: string,
  retainedFrom?: string,
): ReadRecord => ({
  source: "github-list",
  object: `${repo}@${list}`,
  observedAt: recorded.asOf,
  completeness: { kind: "complete" },
  ...(failure ? { failure } : {}),
  ...(retainedFrom ? { retainedFrom } : {}),
});
function readsOf(
  facts: Facts,
  repo: string,
  lists: Partial<Record<"pullRequests" | "issues" | "pastPrs", ReadRecord>>,
) {
  const data = facts.github.data;
  if (!data) throw new Error("16 Nov reads GitHub");
  data.programReads = { ...data.programReads, [repo]: lists };
  return facts;
}
const redRelease = (): PrFact => {
  const [release] = recorded.prs;
  if (!release) throw new Error("8 Dec has #529");
  return {
    ...clone(release),
    number: 530,
    url: pull(`${STACK_REPO}/pull/530`),
    checks: release.checks.map((check, index) =>
      index === 0 ? { ...check, id: check.id + 1, conclusion: "FAILURE" } : check,
    ),
  };
};
const pr = (repo: string, number: number, head: string, extra: Partial<PrFact> = {}): PrFact => ({
  ...clone(recorded.prs[1] as PrFact),
  repo,
  number,
  url: pull(`${repo}/pull/${number}`),
  title: `chore: ${head}`,
  head,
  author: "octo",
  labels: [],
  ...extra,
});
const counts = (canWait: ReturnType<typeof project>["canWait"], kind: string) =>
  canWait.flatMap(({ counts }) => counts).find((count) => count.kind === kind);

describe("a program repository's PR list kept from an earlier read", () => {
  test("draws what it held as last known with its time, counts nothing now and holds no To do item", () => {
    const red = redRelease();
    const fresh = project(facts1208([...recorded.prs, red]));
    expect(lineUrls(fresh.lines).has(red.url)).toBe(true);
    const facts = readsOf(facts1208([...recorded.prs, red]), STACK_REPO, {
      pullRequests: listRead(STACK_REPO, "pullRequests", "timeout", KEPT_AT),
      issues: listRead(STACK_REPO, "issues"),
    });
    const { causes, canWait, lines } = project(facts);
    expect(lineUrls(lines).has(red.url)).toBe(false);
    const release = causes.rows.find(({ id }) => id === `release:${STACK_REPO}`);
    expect(release).toMatchObject({ count: 0, retainedFrom: KEPT_AT, forks: [{ notRead: true }] });
    expect(release && objects(release)).toEqual([recorded.prs[0]?.url, red.url]);
    expect(release?.forks[0]?.objects.every(({ since }) => since === undefined)).toBe(true);
    expect(causes.rows.find(({ id }) => id === `dependabot:${STACK_REPO}`)).toMatchObject({
      count: 0,
      retainedFrom: KEPT_AT,
    });
    const open = counts(canWait, "open")?.urls ?? [];
    expect(open.some((url) => url.includes(STACK_REPO))).toBe(false);
    expect(counts(canWait, "dependabot")?.urls.some((url) => url.includes(STACK_REPO))).toBe(false);
  });

  test("a failed list with nothing kept says not read, and the issue list read beside it stays exact", () => {
    const facts = readsOf(facts1208(), STACK_REPO, {
      pullRequests: listRead(STACK_REPO, "pullRequests", "timeout"),
      issues: listRead(STACK_REPO, "issues"),
    });
    stack(facts).issues = [issue(STACK_REPO, 7)];
    stack(facts).openIssues = 1;
    const rows = project(facts).causes.rows.filter(({ repository }) => repository === STACK_REPO);
    expect(
      rows.map(({ kind, count, forks }) => [
        kind,
        count,
        forks[0]?.notRead,
        forks[0]?.objects.length,
      ]),
    ).toEqual([
      ["release", 0, true, 0],
      ["dependabot", 0, true, 0],
      ["other", 0, true, 0],
      ["issue", 1, undefined, 1],
    ]);
  });
});

describe("a program repository's labels and checks not read whole", () => {
  test("an issue whose labels were cut is not counted either way: the issue row is a lower bound or not read", () => {
    const facts = facts1208([]);
    stack(facts).issues = [{ ...issue(STACK_REPO, 8, ["question"]), labelsCut: true }];
    stack(facts).openIssues = 1;
    expect(project(facts).causes.rows.find(({ id }) => id === `issue:${STACK_REPO}`)).toMatchObject(
      {
        count: 0,
        forks: [{ notRead: true, objects: [] }],
      },
    );
    stack(facts).issues.push(issue(STACK_REPO, 7));
    stack(facts).openIssues = 2;
    expect(project(facts).causes.rows.find(({ id }) => id === `issue:${STACK_REPO}`)).toMatchObject(
      {
        count: 1,
        forks: [{ notRead: true, objects: [{ url: pull(`${STACK_REPO}/issues/7`) }] }],
      },
    );
  });

  test("a PR whose labels were cut and whose branch proves no kind is in no row, and every PR row is a lower bound", () => {
    const cut = pr(STACK_REPO, 600, "feat/x", { labelsCut: true });
    const rows = project(facts1208([...recorded.prs, cut])).causes.rows.filter(
      ({ repository }) => repository === STACK_REPO,
    );
    expect(rows.flatMap(objects)).not.toContain(cut.url);
    expect(rows.map(({ kind, count, forks }) => [kind, count, forks[0]?.notRead])).toEqual([
      ["release", 1, true],
      ["dependabot", 2, true],
      ["other", 0, true],
    ]);
  });

  test("a release PR whose checks were cut is never counted ready", () => {
    const [release] = recorded.prs;
    if (!release) throw new Error("8 Dec has #529");
    const approved = { ...clone(release), reviewDecision: "APPROVED" };
    const ready = (prs: PrFact[]) =>
      counts(project(facts1208(prs)).canWait, "ready")?.urls.filter((url) =>
        url.includes(STACK_REPO),
      );
    expect(ready([approved])).toEqual([release.url]);
    expect(ready([{ ...approved, checksCut: true }])).toEqual([]);
  });
});

describe("a program repository's PRs no action holds", () => {
  test("a template-sync PR on the stack and a draft one on osdu-spi land in Backlog; a red osdu-spi change stays on its line", () => {
    const sync = pr(STACK_REPO, 610, "template-sync/abc");
    const draft = pr(TEMPLATE_REPO, 611, "template-sync/def", { draft: true });
    const base = pr(TEMPLATE_REPO, 612, "feat/workflow");
    const change = {
      ...base,
      checks: base.checks.map((check, index) =>
        index === 0 ? { ...check, conclusion: "FAILURE" } : check,
      ),
    };
    const { causes, lines } = project(facts1208([...recorded.prs, sync, draft, change]));
    const other = (repo: string) =>
      causes.rows.filter(({ id }) => id === `other:${repo}`).flatMap(objects);
    expect(other(STACK_REPO)).toEqual([sync.url]);
    expect(other(TEMPLATE_REPO)).toEqual([draft.url]);
    expect(causes.rows.flatMap(objects)).not.toContain(change.url);
    expect(lineUrls(lines).has(change.url)).toBe(true);
  });
});

describe("a program repository's finished PRs", () => {
  function withPast(pastPrs?: ReadRecord) {
    const facts = facts1208();
    const template = facts.github.data?.repos[TEMPLATE_REPO];
    if (!template) throw new Error("16 Nov reads osdu-spi");
    const past = (number: number, at: Partial<Record<"mergedAt" | "closedAt", string>>) => ({
      number,
      title: `#${number}`,
      url: pull(`${TEMPLATE_REPO}/pull/${number}`),
      head: "feat/x",
      base: "main",
      createdAt: "2026-12-01T00:00:00Z",
      ...at,
    });
    template.pastPrs = [
      past(301, { mergedAt: "2026-12-02T00:00:00Z" }),
      past(302, { closedAt: "2026-12-03T00:00:00Z" }),
    ];
    return pastPrs ? readsOf(facts, TEMPLATE_REPO, { pastPrs }) : facts;
  }

  test("osdu-spi's merged and closed PRs from a fresh past-PR read are listed as finished; an open one and the stack's are not", () => {
    expect(project(withPast(listRead(TEMPLATE_REPO, "pastPrs"))).causes.finished).toEqual([
      pull(`${TEMPLATE_REPO}/pull/301`),
      pull(`${TEMPLATE_REPO}/pull/302`),
    ]);
  });

  test.each([
    [
      "kept from an earlier read",
      () => withPast(listRead(TEMPLATE_REPO, "pastPrs", "timeout", KEPT_AT)),
    ],
    ["failed with nothing kept", () => withPast(listRead(TEMPLATE_REPO, "pastPrs", "timeout"))],
    ["with no read of its own", () => withPast()],
    [
      "kept when the GitHub area failed",
      () => {
        const facts = withPast(listRead(TEMPLATE_REPO, "pastPrs"));
        facts.github.error = "gh unavailable";
        return facts;
      },
    ],
  ])("a past-PR read %s finishes nothing", (_, facts) => {
    expect(project(facts()).causes.finished).toBeUndefined();
  });
});
