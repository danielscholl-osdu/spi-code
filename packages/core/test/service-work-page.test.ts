// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import type { TodayLine } from "../src/brief/lines";
import type { ServiceView } from "../src/brief/service/contract";
import type {
  ClosedIssueFact,
  Facts,
  ForkRuns,
  GithubLists,
  IssueFact,
  PastPrFact,
  PrFact,
  RepoFact,
  RunFact,
} from "../src/facts";
import { emptyFacts } from "../src/facts";
import type { ServiceRun } from "../src/service-runs";
import type { SweepReads } from "../src/sweep/index";
import sweep1106 from "./fixtures/upstream-1106.json";
import { type PageSection, sectionLines, servicePages, tabLines } from "./service-page";
import { SWEEP_1116_NOW, sweep1116Context, sweep1116Facts } from "./sweep-1116";

const NOW = SWEEP_1116_NOW.toISOString();
const KEPT = "2026-11-17T00:52:00.000Z";
const complete = { kind: "complete" as const };
const DAY = 86_400_000;
const ago = (days: number) => new Date(SWEEP_1116_NOW.getTime() - days * DAY).toISOString();

interface Entry {
  facts: Facts;
  reads: SweepReads;
  fork: string;
  repo: string;
  url: string;
  github: RepoFact;
  runs: ForkRuns;
}
type Edit = (entry: Entry) => void;

function factsOf(sweep: "6 Nov" | "16 Nov"): Facts {
  const facts =
    sweep === "16 Nov"
      ? sweep1116Facts()
      : { ...emptyFacts(), ...(structuredClone(sweep1106) as unknown as Partial<Facts>) };
  if (facts.lifecycle.data) facts.lifecycle.data.reset = [];
  return facts;
}
const clockOf = (facts: Facts) => new Date(facts.sweep?.at ?? NOW);

function pages(sweep: "6 Nov" | "16 Nov", fork: string, edits: readonly Edit[]) {
  const facts = factsOf(sweep);
  const repo = sweep1116Context.fleet.forks.find(({ id }) => id === fork)?.repo ?? "";
  const github = facts.github.data?.repos[repo];
  const runs = facts.runs.data?.[repo];
  if (!github || !runs) throw new Error(`The sweep lacks ${fork}`);
  const entry = { facts, reads: {}, fork, repo, url: `https://github.com/${repo}`, github, runs };
  for (const edit of edits) edit(entry);
  const now = sweep === "16 Nov" ? SWEEP_1116_NOW : clockOf(facts);
  const context = { ...sweep1116Context, words: "app" as const, clock: { now: () => now } };
  return servicePages(facts, entry.reads, now, context);
}
function page(sweep: "6 Nov" | "16 Nov", fork: string, ...edits: Edit[]): ServiceView {
  const view = pages(sweep, fork, edits).views.get(fork);
  if (!view) throw new Error(`No page for ${fork}`);
  return view;
}

/** A quiet fork: nothing open, nothing finished, and every list read whole. */
const quiet: Edit = ({ github }) =>
  void Object.assign(github, {
    ...{ prs: [], issues: [], pastPrs: [], closedIssues: [] },
    ...{ openPrs: 0, openIssues: 0 },
  });
const pull = ({ repo, url }: Entry, number: number, edit: Partial<PrFact>): PrFact => ({
  ...{ repo, number, url: `${url}/pull/${number}`, title: `Change ${number}` },
  ...{ createdAt: "2026-11-15T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z" },
  ...{
    head: `change-${number}`,
    base: "main",
    headSha: "abc",
    draft: false,
    labels: [],
    checks: [],
  },
  ...edit,
});
const open =
  (number: number, edit: Partial<PrFact> = {}): Edit =>
  (entry) => {
    entry.github.prs.push(pull(entry, number, edit));
    entry.github.openPrs = entry.github.prs.length;
  };
const bump = (number: number): Edit =>
  open(number, {
    title: `build(deps): bump com.example:lib-${number} from 1.0.0 to 1.0.1`,
    author: "dependabot",
    authorApp: true,
    head: `dependabot/maven/lib-${number}`,
  });
const ask = ({ repo, url }: Entry, number: number, edit: Partial<IssueFact> = {}): IssueFact => ({
  ...{ repo, number, url: `${url}/issues/${number}`, title: `Report ${number}`, labels: [] },
  ...{ comments: 0, createdAt: "2026-11-15T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z" },
  ...edit,
});
const issue =
  (number: number, edit: Partial<IssueFact> = {}): Edit =>
  (entry) => {
    entry.github.issues.push(ask(entry, number, edit));
    entry.github.openIssues = entry.github.issues.length;
  };
const done =
  (number: number, edit: Partial<PastPrFact>): Edit =>
  ({ github, url }) => {
    const past = { number, title: `Change ${number}`, url: `${url}/pull/${number}` };
    const made = { head: `change-${number}`, base: "main", createdAt: "2026-11-01T00:00:00Z" };
    github.pastPrs = [...(github.pastPrs ?? []), { ...past, ...made, ...edit }];
  };
const merged = (number: number, at = ago(1), edit: Partial<PastPrFact> = {}): Edit =>
  done(number, { mergedAt: at, updatedAt: at, ...edit });
const closedPr = (number: number, at = ago(1), edit: Partial<PastPrFact> = {}): Edit =>
  done(number, { closedAt: at, updatedAt: at, ...edit });
const ended =
  (number: number, edit: Partial<ClosedIssueFact> = {}): Edit =>
  (entry) => {
    const { github } = entry;
    github.closedIssues = [...(github.closedIssues ?? []), { ...ask(entry, number), ...edit }];
  };
const closed = (number: number, at = ago(1)) => ended(number, { updatedAt: at, closedAt: at });
const times =
  (count: number, edit: (at: number) => Edit): Edit =>
  (entry) =>
    void Array.from({ length: count }, (_, at) => edit(at)(entry));
const of =
  (kind: "openPrs" | "openIssues", total: number): Edit =>
  ({ github }) =>
    void Object.assign(github, { [kind]: total });

type Lists = {
  [List in keyof GithubLists]?: { at?: string; wholeSince?: string | null } | "failed";
} & {
  kept?: true;
};
/** The fork's own lists, each read now unless it says otherwise; a failed one leaves the record kept from 00:52. */
const lists =
  (each: Lists): Edit =>
  ({ facts, github, repo, reads }) => {
    const list = <T>(name: keyof GithubLists, rows: T[], total = rows.length) => {
      const how = each[name];
      const failed = how === "failed" ? { retainedFrom: KEPT, failure: "HTTP 504" } : {};
      const { at = NOW, ...data } = typeof how === "object" ? how : {};
      const read = { source: "github-list", object: `${repo}@${name}`, completeness: complete };
      return { read: { ...read, observedAt: at, ...failed }, data: { rows, total, ...data } };
    };
    const made: GithubLists = {
      pullRequests: list("pullRequests", github.prs, github.openPrs),
      issues: list("issues", github.issues, github.openIssues),
      pastPrs: list("pastPrs", github.pastPrs ?? []),
      closedIssues: list("closedIssues", github.closedIssues ?? []),
    };
    if (facts.github.data) facts.github.data.lists = { [repo]: made };
    const kept = {
      observedAt: NOW,
      completeness: complete,
      retainedFrom: KEPT,
      failure: "HTTP 504",
    };
    const record =
      [each.pullRequests, each.issues, each.pastPrs].includes("failed") || "kept" in each;
    reads.github = record ? [{ source: repo, object: repo, ...kept }] : [];
  };
const OPEN = ["Blocked", "To do", "Automation", "Backlog"];
const DONE = ["Activity"];

const SYNC = { head: "sync/upstream-1", base: "fork_upstream", title: "Sync upstream" };
const tracker = {
  title: "Upstream Sync Ready for Review",
  labels: ["upstream-sync", "human-required"],
};
const TRACKED = { ...tracker, createdAt: "2026-11-15T00:00:10Z" };
const behind: Edit = open(5, { mergeState: "BEHIND", reviewDecision: "REVIEW_REQUIRED" });
const red = {
  id: 1,
  name: "Build",
  workflow: "Validation",
  status: "COMPLETED",
  conclusion: "FAILURE",
};

type Case = [what: string, edits: Edit[], expected: string[]];
const check = (sections: string[]) => (_: string, edits: Edit[], expected: string[]) => {
  const got = tabLines(page("16 Nov", "file", quiet, ...edits), ...sections);
  expect(got).toEqual(expected);
};

describe("each open request is counted once, where its member or nothing puts it", () => {
  test.each<[string, "6 Nov" | "16 Nov", string, string[]]>([
    [
      "search: its member's pair, and the tracker no sync PR carries",
      "16 Nov",
      "search",
      [
        "0 blocked, 2 to do, 8 open",
        "To do",
        "  gate2:search | carries sync #72 · branch is behind main | 1 to approve",
        "  gate1:search | brings os-core-common 10.0.1 | 1 to review",
        "Backlog",
        "  pulls:29 | Review required | 1 open",
        "  pulls:69 | Review required | 1 open",
        "  pulls:68 | Review required | 1 open",
        "  pulls:71 | Review required · Deploy and Test | 1 open, 1 failing",
        "  issues:65 | human-required | 1 open",
        "  issues:73 | upstream-sync, validated | 1 open",
      ],
    ],
    [
      "legal: an approved PR whose checks fail has its member's word",
      "16 Nov",
      "legal",
      [
        "0 blocked, 1 to do, 3 open",
        "To do",
        "  gate2:legal | Deploy and Test | 1 failing",
        "Backlog",
        "  pulls:85 | Update branch | 1 open",
        "  issues:89 | upstream-sync, validated | 1 open",
      ],
    ],
    [
      "storage in the template fan-out",
      "6 Nov",
      "storage",
      [
        "0 blocked, 1+ to do, 3 open",
        "To do",
        "  gate1:storage | brings os-core-common 8.5.0 | 1 to review",
        "  rollout:storage | 0+ not read",
        "Backlog",
        "  pulls:57 | Review required | 1 open",
      ],
    ],
    [
      "indexer in the template fan-out",
      "6 Nov",
      "indexer",
      [
        "0 blocked, 1+ to do, 3 open",
        "To do",
        "  gate1:indexer | brings os-core-common 8.5.0 | 1 to review",
        "  rollout:indexer | 0+ not read",
        "Backlog",
        "  pulls:33 | Review required | 1 open",
      ],
    ],
    [
      "a fork with the template alone",
      "6 Nov",
      "unit",
      [
        "0 blocked, 0+ to do, 2 open",
        "To do",
        "  rollout:unit | 0+ not read",
        "Backlog",
        "  pulls:21 | Review required | 1 open",
      ],
    ],
  ])("%s", (_, sweep, fork, expected) => {
    const got = tabLines(page(sweep, fork), ...OPEN);
    expect(got).toEqual(expected);
  });

  test("unread-review template PRs remain named without becoming actions on the forks", () => {
    const found = [...pages("6 Nov", "unit", []).views].map(([fork, { work }]) => [
      fork,
      work?.sections.flatMap(({ rows }) => rows).find(({ id }) => id === `rollout:${fork}`)
        ?.status[0]?.count.n,
    ]);
    expect(found).toHaveLength(13);
    expect(found.every(([, count]) => count === 0)).toBe(true);
  });

  test.each<Case>([
    ["nothing open", [], ["0 blocked, 0 to do, 0 open"]],
    [
      "a draft nobody's member holds",
      [open(5, { draft: true })],
      ["0 blocked, 0 to do, 1 open", "Backlog", "  pulls:5 | Draft | 1 open"],
    ],
    [
      "the facts' words, and no words without facts",
      [behind, open(6)],
      [
        "0 blocked, 0 to do, 2 open",
        "Backlog",
        "  pulls:6 | 1 open",
        "  pulls:5 | Update branch | 1 open",
      ],
    ],
    [
      "one failing, whatever else it waits on",
      [
        open(5, {
          checks: [red, { ...red, id: 2, name: "Test" }],
          reviewDecision: "REVIEW_REQUIRED",
        }),
      ],
      [
        "0 blocked, 0 to do, 1 open",
        "Backlog",
        "  pulls:5 | Review required · Build, Test | 1 open, 1 failing",
      ],
    ],
    [
      "checks pending or passing say nothing",
      [
        open(5, { checks: [{ ...red, conclusion: "SUCCESS" }] }),
        open(6, { checks: [{ ...red, status: "IN_PROGRESS" }] }),
      ],
      ["0 blocked, 0 to do, 2 open", "Backlog", "  pulls:6 | 1 open", "  pulls:5 | 1 open"],
    ],
    [
      "a sync PR in flight and no member",
      [open(5, { ...SYNC, checks: [{ ...red, status: "IN_PROGRESS" }] })],
      ["0 blocked, 0 to do, 1 open", "Automation", "  gate1:file | Build | 1 running"],
    ],
    [
      "a tracker rides its PR",
      [open(5, SYNC), issue(6, TRACKED)],
      ["0 blocked, 1 to do, 1 open", "To do", "  gate1:file | 1 to review"],
    ],
    [
      "a tracker rides its merged PR in the window",
      [merged(5, ago(1), { ...SYNC, createdAt: "2026-11-15T00:00:00Z" }), issue(6, TRACKED)],
      ["0 blocked, 0 to do, 0 open"],
    ],
    [
      "a tracker whose PR left the window",
      [
        merged(5, ago(15), { ...SYNC, createdAt: "2026-10-30T00:00:00Z" }),
        issue(6, { ...tracker, createdAt: "2026-10-31T00:00:00Z" }),
      ],
      [
        "0 blocked, 0 to do, 1 open",
        "Backlog",
        "  issues:6 | upstream-sync, human-required | 1 open",
      ],
    ],
    [
      "a tracker two sync PRs might carry",
      [open(5, SYNC), open(7, SYNC), issue(6, TRACKED)],
      [
        "0 blocked, 1 to do, 3 open",
        "To do",
        "  gate1:file | 1 to review",
        "Backlog",
        "  pulls:7 | 1 open",
        "  issues:6 | upstream-sync, human-required | 1 open",
      ],
    ],
    [
      "a tracker whose pull requests were not read",
      [open(5, SYNC), issue(6, TRACKED), lists({ pullRequests: "failed" })],
      [
        "0+ blocked, 0+ to do, 0+ open",
        "To do",
        "  Pull requests not read 00:52",
        "  ~gate1:file | 1 to review",
        "Backlog △ file's pull requests",
        "  issues:6 | upstream-sync, human-required | 1 open",
      ],
    ],
    [
      "a tracker beside issues read in part",
      [open(5, SYNC), issue(6, TRACKED), of("openIssues", 140)],
      [
        "0+ blocked, 1+ to do, 1+ open",
        "To do",
        "  gate1:file | 1 to review",
        "Backlog △ every one of file's issues",
        "  issues:6 | upstream-sync, human-required | 1 open",
      ],
    ],
    [
      "a tracker that lost its labels while merged pull requests failed",
      [
        open(5, SYNC),
        issue(6, TRACKED),
        lists({ pastPrs: "failed" }),
        ({ facts, repo }) => {
          const [own] = facts.github.data?.lists?.[repo]?.issues.data?.rows ?? [];
          const { data } = facts.github.data?.lists?.[repo]?.issues ?? {};
          if (own && data) data.rows = [{ ...own, labels: [] }];
        },
      ],
      [
        "0+ blocked, 1+ to do, 2 open",
        "To do",
        "  gate1:file | 1 to review",
        "Backlog",
        "  issues:6 | 1 open",
      ],
    ],
    [
      "a tracker whose pull request is no longer a sync PR by its newest copy",
      [
        open(5, SYNC),
        issue(6, TRACKED),
        lists({ kept: true }),
        ({ facts, repo }) => {
          const { data } = facts.github.data?.lists?.[repo]?.pullRequests ?? {};
          if (data) data.rows = data.rows.map((pr) => ({ ...pr, base: "main" }));
        },
      ],
      [
        "0+ blocked, 1+ to do, 2 open",
        "To do",
        "  gate1:file | 1 to review",
        "Backlog",
        "  issues:6 | upstream-sync, human-required | 1 open",
      ],
    ],
    [
      "a tracker older than a full past page reaches",
      [
        open(5, { ...SYNC, createdAt: "2026-11-15T00:00:00Z" }),
        issue(6, TRACKED),
        times(100, (n) => closedPr(1000 + n, ago(n / 1000))),
      ],
      [
        "0 blocked, 1 to do, 1+ open",
        "To do",
        "  gate1:file | 1 to review",
        "Backlog",
        "  issues:6 | upstream-sync, human-required | 1 open",
      ],
    ],
    [
      "a tracker a full past page reaches back past",
      [
        open(5, { ...SYNC, createdAt: "2026-11-15T00:00:00Z" }),
        issue(6, TRACKED),
        times(100, (n) => closedPr(1000 + n, ago(n / 10))),
      ],
      ["0 blocked, 1 to do, 1 open", "To do", "  gate1:file | 1 to review"],
    ],
    [
      "a tracker whose merged pull requests were not read",
      [issue(6, TRACKED), lists({ pastPrs: "failed" })],
      [
        "0+ blocked, 0+ to do, 0+ open",
        "Backlog",
        "  issues:6 | upstream-sync, human-required | 1 open",
      ],
    ],
    [
      "pull requests read in part",
      [open(5), of("openPrs", 140)],
      [
        "0+ blocked, 0+ to do, 1+ open",
        "Backlog △ every one of file's pull requests",
        "  pulls:5 | 1 open",
      ],
    ],
    [
      "issues read in part",
      [issue(6), of("openIssues", 140)],
      [
        "0+ blocked, 0+ to do, 1+ open",
        "Backlog △ every one of file's issues",
        "  issues:6 | 1 open",
      ],
    ],
    [
      "issues read in part beside an action",
      [open(5, SYNC), of("openIssues", 140)],
      [
        "0+ blocked, 1+ to do, 1+ open",
        "To do",
        "  gate1:file | 1 to review",
        "Backlog △ every one of file's issues",
      ],
    ],
  ])("%s", check(OPEN));
});

describe("the newest proof of a request wins", () => {
  test.each<Case>([
    [
      "a merge over the open copy kept from before",
      [open(5), open(7), merged(5), lists({ pullRequests: "failed" })],
      [
        "0+ blocked, 0+ to do, 0+ open",
        "Backlog",
        "  Pull requests not read 00:52",
        "  ~pulls:7 | 1 open",
        "Activity 14d",
        "  pulls:5 | 1 merged",
      ],
    ],
    [
      "a merge over an action's open copy",
      [open(5, SYNC), merged(5, ago(0.01), SYNC), lists({ kept: true })],
      ["0+ blocked, 0+ to do, 0 open", "Activity 14d", "  pulls:5 | 1 merged"],
    ],
    [
      "a close over the open copy kept from before",
      [
        open(5),
        closedPr(5, ago(0.01)),
        issue(6),
        closed(6, ago(0.01)),
        lists({ pullRequests: "failed", issues: "failed" }),
      ],
      [
        "0+ blocked, 0+ to do, 0+ open",
        "Backlog △ file's pull requests and file's issues",
        "Activity 14d",
        "  issues:6 | 1 closed",
        "  pulls:5 | 1 closed",
      ],
    ],
    [
      "an open copy read after the close was",
      [
        open(5),
        closedPr(5),
        issue(6),
        closed(6),
        lists({ pastPrs: "failed", closedIssues: "failed" }),
      ],
      [
        "0+ blocked, 0+ to do, 2 open",
        "Backlog",
        "  pulls:5 | 1 open",
        "  issues:6 | 1 open",
        "Activity △ file's merged pull requests and closed issues",
      ],
    ],
    [
      "a close that is not the newer copy",
      [
        open(5, { updatedAt: ago(0.5) }),
        closedPr(5, ago(1)),
        lists({ pullRequests: "failed", pastPrs: { at: KEPT } }),
      ],
      [
        "0+ blocked, 0+ to do, 0+ open",
        "Backlog",
        "  Pull requests not read 00:52",
        "  ~pulls:5 | 1 open",
      ],
    ],
    [
      "one open copy closed and reopened since the close was read",
      [open(5), closedPr(5), lists({ pastPrs: { at: KEPT } })],
      ["0+ blocked, 0+ to do, 1 open", "Backlog", "  pulls:5 | 1 open"],
    ],
    [
      "a page that leaves it out says nothing",
      [open(5), merged(4), lists({ pullRequests: "failed" })],
      [
        "0+ blocked, 0+ to do, 0+ open",
        "Backlog",
        "  Pull requests not read 00:52",
        "  ~pulls:5 | 1 open",
        "Activity 14d",
        "  pulls:4 | 1 merged",
      ],
    ],
  ])("%s", check([...OPEN, ...DONE]));
});

describe("what was not read is held out of every total", () => {
  const all = [open(5), issue(6), merged(3, ago(2)), closed(4, ago(3))];
  test.each<Case>([
    [
      "pull requests",
      [...all, lists({ pullRequests: "failed" })],
      [
        "0+ blocked, 0+ to do, 1+ open",
        "Backlog",
        "  issues:6 | 1 open",
        "  Pull requests not read 00:52",
        "  ~pulls:5 | 1 open",
        "Activity 14d",
        "  pulls:3 | 1 merged",
        "  issues:4 | 1 closed",
      ],
    ],
    [
      "issues",
      [...all, lists({ issues: "failed" })],
      [
        "0+ blocked, 0+ to do, 1+ open",
        "Backlog",
        "  pulls:5 | 1 open",
        "  Issues not read 00:52",
        "  ~issues:6 | 1 open",
        "Activity 14d",
        "  pulls:3 | 1 merged",
        "  issues:4 | 1 closed",
      ],
    ],
    [
      "merged pull requests",
      [...all, lists({ pastPrs: "failed" })],
      [
        "0+ blocked, 0+ to do, 2 open",
        "Backlog",
        "  pulls:5 | 1 open",
        "  issues:6 | 1 open",
        "Activity △ file's merged pull requests",
        "  issues:4 | 1 closed",
        "  Merged pull requests not read 00:52",
        "  ~pulls:3 | 1 merged",
      ],
    ],
    [
      "closed issues",
      [...all, lists({ closedIssues: "failed" })],
      [
        "0+ blocked, 0+ to do, 2 open",
        "Backlog",
        "  pulls:5 | 1 open",
        "  issues:6 | 1 open",
        "Activity △ file's closed issues",
        "  pulls:3 | 1 merged",
        "  Closed issues not read 00:52",
        "  ~issues:4 | 1 closed",
      ],
    ],
    [
      "both open lists",
      [...all, lists({ pullRequests: "failed", issues: "failed" })],
      [
        "0+ blocked, 0+ to do, 0+ open",
        "Backlog",
        "  Pull requests not read 00:52",
        "  ~pulls:5 | 1 open",
        "  Issues not read 00:52",
        "  ~issues:6 | 1 open",
        "Activity 14d",
        "  pulls:3 | 1 merged",
        "  issues:4 | 1 closed",
      ],
    ],
    [
      "merged pull requests and pull requests",
      [...all, lists({ pastPrs: "failed", pullRequests: "failed" })],
      [
        "0+ blocked, 0+ to do, 1+ open",
        "Backlog",
        "  issues:6 | 1 open",
        "  Pull requests not read 00:52",
        "  ~pulls:5 | 1 open",
        "Activity △ file's merged pull requests",
        "  issues:4 | 1 closed",
        "  Merged pull requests not read 00:52",
        "  ~pulls:3 | 1 merged",
      ],
    ],
    [
      "issues and closed issues",
      [...all, lists({ issues: "failed", closedIssues: "failed" })],
      [
        "0+ blocked, 0+ to do, 1+ open",
        "Backlog",
        "  pulls:5 | 1 open",
        "  Issues not read 00:52",
        "  ~issues:6 | 1 open",
        "Activity △ file's closed issues",
        "  pulls:3 | 1 merged",
        "  Closed issues not read 00:52",
        "  ~issues:4 | 1 closed",
      ],
    ],
    [
      "both of Activity's lists",
      [...all, lists({ pastPrs: "failed", closedIssues: "failed" })],
      [
        "0+ blocked, 0+ to do, 2 open",
        "Backlog",
        "  pulls:5 | 1 open",
        "  issues:6 | 1 open",
        "Activity △ file's merged pull requests and closed issues",
        "  Merged pull requests not read 00:52",
        "  ~pulls:3 | 1 merged",
        "  Closed issues not read 00:52",
        "  ~issues:4 | 1 closed",
      ],
    ],
    [
      "one open list and one of Activity's",
      [...all, lists({ pullRequests: "failed", closedIssues: "failed" })],
      [
        "0+ blocked, 0+ to do, 1+ open",
        "Backlog",
        "  issues:6 | 1 open",
        "  Pull requests not read 00:52",
        "  ~pulls:5 | 1 open",
        "Activity △ file's closed issues",
        "  pulls:3 | 1 merged",
        "  Closed issues not read 00:52",
        "  ~issues:4 | 1 closed",
      ],
    ],
    [
      "all four",
      [
        ...all,
        lists({
          pullRequests: "failed",
          issues: "failed",
          pastPrs: "failed",
          closedIssues: "failed",
        }),
      ],
      [
        "0+ blocked, 0+ to do, 0+ open",
        "Backlog",
        "  Pull requests not read 00:52",
        "  ~pulls:5 | 1 open",
        "  Issues not read 00:52",
        "  ~issues:6 | 1 open",
        "Activity △ file's merged pull requests and closed issues",
        "  Merged pull requests not read 00:52",
        "  ~pulls:3 | 1 merged",
        "  Closed issues not read 00:52",
        "  ~issues:4 | 1 closed",
      ],
    ],
    [
      "issues, beside pull requests proved empty",
      [lists({ issues: "failed" })],
      ["0+ blocked, 0+ to do, 0+ open", "Backlog △ file's issues"],
    ],
    [
      "pull requests, beside issues proved empty",
      [lists({ pullRequests: "failed" })],
      ["0+ blocked, 0+ to do, 0+ open", "Backlog △ file's pull requests"],
    ],
    [
      "merged pull requests, beside closed issues proved empty",
      [lists({ pastPrs: "failed" })],
      ["0+ blocked, 0+ to do, 0 open", "Activity △ file's merged pull requests"],
    ],
    [
      "an action's own list",
      [open(5, SYNC), open(7), lists({ pullRequests: "failed" })],
      [
        "0+ blocked, 0+ to do, 0+ open",
        "To do",
        "  Pull requests not read 00:52",
        "  ~gate1:file | 1 to review",
        "Backlog",
        "  Pull requests not read 00:52",
        "  ~pulls:7 | 1 open",
      ],
    ],
    [
      "approvals hide a To do row and no Blocked one",
      [open(5), ({ facts }) => void Object.assign(facts.approvals, { error: "HTTP 504" })],
      ["0 blocked, 0+ to do, 1 open", "Backlog", "  pulls:5 | 1 open"],
    ],
    [
      "checks hide both",
      [open(5), ({ facts }) => void Object.assign(facts.details, { error: "HTTP 504" })],
      ["0+ blocked, 0+ to do, 1 open", "Backlog", "  pulls:5 | 1 open"],
    ],
    [
      "security hides neither",
      [open(5), ({ facts }) => void Object.assign(facts.security, { error: "HTTP 504" })],
      ["0 blocked, 0 to do, 1 open", "Backlog", "  pulls:5 | 1 open"],
    ],
  ])("%s", check([...OPEN, ...DONE]));
});

describe("Activity counts what is proved to have finished in fourteen days", () => {
  test.each<Case>([
    [
      "nothing in the window",
      [merged(3, ago(15)), closed(4, ago(15))],
      ["0 blocked, 0 to do, 0 open"],
    ],
    [
      "a merge and a close at the window's edge",
      [merged(3, ago(14)), closed(4, ago(14))],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity 14d",
        "  issues:4 | 1 closed",
        "  pulls:3 | 1 merged",
      ],
    ],
    [
      "one merge and one closed issue",
      [merged(3), closed(4, ago(2))],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity 14d",
        "  pulls:3 | 1 merged",
        "  issues:4 | 1 closed",
      ],
    ],
    [
      "a part that merged and closed",
      [merged(3), closedPr(4, ago(2)), closedPr(5, ago(3))],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity 14d",
        "  activity:other | 1 merged, 2 closed",
        "    Merged: 3",
        "    Closed: 4 5",
      ],
    ],
    [
      "one PR that says both",
      [done(3, { mergedAt: ago(1), closedAt: ago(1), updatedAt: ago(1) })],
      ["0 blocked, 0 to do, 0 open", "Activity 14d", "  pulls:3 | 1 merged"],
    ],
    [
      "one PR listed as closed, then as merged",
      [closedPr(3), merged(3)],
      ["0 blocked, 0 to do, 0 open", "Activity 14d", "  pulls:3 | 1 merged"],
    ],
    [
      "a finish not read",
      [merged(3), done(4, { updatedAt: ago(1) }), ended(5), closed(6)],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity 14d △ file's merged pull request times and closed issue times",
        "  activity:issue | 1+ closed",
        "    6",
        "  activity:other | 1+ merged",
        "    3",
      ],
    ],
    [
      "a merge, a close and a close with no finish",
      [merged(3), closedPr(4, ago(2)), done(5, { closedAt: "not read", updatedAt: ago(1) })],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity 14d △ file's merged pull request times",
        "  activity:other | 1 merged, 1+ closed",
        "    Merged: 3",
        "    Closed: 4",
      ],
    ],
    [
      "a merge beside a close with no finish",
      [merged(3), done(5, { closedAt: "not read", updatedAt: ago(1) })],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity 14d △ file's merged pull request times",
        "  pulls:3 | 1 merged",
      ],
    ],
    [
      "a merge, a close and one whose outcome was not read",
      [merged(3), closedPr(4, ago(2)), done(5, { updatedAt: ago(1) })],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity 14d △ file's merged pull request times",
        "  activity:other | 1+ merged, 1+ closed",
        "    Merged: 3",
        "    Closed: 4",
      ],
    ],
    [
      "a full page that proves twenty seconds",
      [times(100, (n) => closedPr(1000 + n, ago(20 / 86_400)))],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity △ file's older merged pull requests",
        "  activity:other | 100+ closed",
        "    100 rows",
      ],
    ],
    [
      "a class of its own beside the rest",
      [
        merged(3, ago(1), SYNC),
        merged(4, ago(2), {
          title: "chore: release 1.2.3",
          head: "release-please--branches--main",
        }),
        merged(5, ago(3)),
      ],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity 14d",
        "  pulls:3 | 1 merged",
        "  pulls:4 | 1 merged",
        "  pulls:5 | 1 merged",
      ],
    ],
    [
      "a full page that reaches past the window",
      [times(100, (n) => closedPr(1000 + n, ago(n / 4)))],
      ["0 blocked, 0 to do, 0 open", "Activity 14d", "  activity:other | 57 closed", "    57 rows"],
    ],
    [
      "a full page that stops inside it",
      [times(100, (n) => closedPr(1000 + n, ago(n / 10)))],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity 9d △ file's older merged pull requests",
        "  activity:other | 100+ closed",
        "    100 rows",
      ],
    ],
    [
      "a full page whose oldest ties with the window's edge",
      [times(100, (n) => closedPr(1000 + n, n > 97 ? ago(14) : ago(1)))],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity 13d △ file's older merged pull requests",
        "  activity:other | 100+ closed",
        "    100 rows",
      ],
    ],
    [
      "a full page with no bound",
      [times(100, (n) => done(1000 + n, { closedAt: ago(1) }))],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity △ file's older merged pull requests",
        "  activity:other | 100+ closed",
        "    100 rows",
      ],
    ],
    [
      "twenty closed issues inside it",
      [times(20, (n) => closed(100 + n, ago(n / 4)))],
      [
        "0 blocked, 0 to do, 0 open",
        "Activity 4d △ file's older closed issues",
        "  activity:issue | 20+ closed",
        "    20 rows",
      ],
    ],
    [
      "twenty closed issues past it",
      [times(20, (n) => closed(100 + n, ago(n)))],
      ["0 blocked, 0 to do, 0 open", "Activity 14d", "  activity:issue | 15 closed", "    15 rows"],
    ],
    [
      "a list that proves its own bound",
      [times(100, (n) => closedPr(1000 + n, ago(1))), lists({ pastPrs: { wholeSince: ago(20) } })],
      [
        "0+ blocked, 0+ to do, 0 open",
        "Activity 14d",
        "  activity:other | 100 closed",
        "    100 rows",
      ],
    ],
    [
      "a list that proves none",
      [
        times(100, (n) => closedPr(1000 + n, ago(1))),
        lists({ pastPrs: { wholeSince: undefined } }),
      ],
      [
        "0+ blocked, 0+ to do, 0 open",
        "Activity 23h △ file's older merged pull requests",
        "  activity:other | 100+ closed",
        "    100 rows",
      ],
    ],
  ])("%s", check(DONE));
});

/** The 16 Nov runs that finished in the last day are left out, so that the rows are the case's own. */
const noRuns: Edit = ({ runs }) =>
  void Object.assign(runs, { sync: [], cascade: [], template: [], main: [] });
const finished =
  (list: "sync" | "cascade" | "template" | "main", id: number, edit: Partial<RunFact> = {}): Edit =>
  ({ runs, url }) => {
    const names = {
      sync: "Sync Upstream",
      cascade: "Cascade Integration",
      template: "Sync Template",
      main: "Validation",
    };
    const at = edit.updatedAt ?? ago(0.1);
    runs[list].push({
      ...{ id, name: names[list], path: `.github/workflows/${list}.yml`, event: "schedule" },
      ...{ status: "completed", conclusion: "success", createdAt: at, updatedAt: at },
      ...{
        branch: "main",
        sha: "abc",
        title: names[list],
        url: `${url}/actions/runs/${id}`,
        attempt: 1,
      },
      ...edit,
    });
  };
/** The fork's run history holds one more attempt than its recent lists do. */
const attempted =
  (file: string, id: number, edit: Partial<ServiceRun> = {}, failure?: string): Edit =>
  ({ facts, repo, url }) => {
    const prior = facts.serviceRuns?.[repo]?.history?.runs ?? [];
    const run = {
      ...{ id, workflowId: 1, name: "Sync Upstream", path: `.github/workflows/${file}` },
      ...{ branch: "main", event: "schedule", attempt: 1, status: "completed" },
      ...{ conclusion: "failure", createdAt: ago(0.2), updatedAt: ago(0.2) },
      ...{ url: `${url}/actions/runs/${id}`, ...edit },
    };
    const read = { source: "runs", object: "recent", observedAt: NOW, completeness: complete };
    const failed = failure ? { failure, retainedFrom: KEPT } : {};
    const history = { cut: false, runs: [...prior, run], failures: [], workflows: [] };
    const state = { id: 1, name: run.name, path: run.path, state: "active", lastReadAt: KEPT };
    facts.serviceRuns = {
      [repo]: {
        history: { ...history, workflows: [state] },
        jobs: [],
        read: { ...read, ...failed },
      },
    };
  };
const cutRuns =
  (file: string): Edit =>
  ({ reads, repo, runs }) => {
    const reason = `repos/${repo}/actions/workflows/${file}/runs?per_page=5: run read cut`;
    const completeness = { kind: "cut" as const, read: 4, total: 5, reason };
    reads.runs = [{ source: repo, object: "fork-runs", observedAt: NOW, completeness }];
    if (file === "cascade.yml") runs.cascadeReadAt = null;
  };
/** A sync run that ended before these reads brought nothing; one that ended after them proves nothing. */
const broughtNothingBy =
  (at: string): Edit =>
  ({ facts, reads, repo, fork, runs }) => {
    const upstream = sweep1116Context.fleet.forks.find(({ id }) => id === fork)?.upstream ?? "";
    const entry = facts.upstream.data?.[upstream];
    if (entry) entry.lag = 0;
    const read = { observedAt: at, completeness: complete };
    reads.github = [{ ...read, source: repo, object: repo }];
    reads.upstream = [{ ...read, source: upstream, object: upstream }];
    reads.runs = [
      { ...read, source: "Azure/another", object: "fork-runs" },
      { ...read, source: repo, object: "fork-runs", observedAt: NOW },
    ];
    runs.history = {
      sync: { from: ago(9), complete: false },
      template: { from: ago(9), complete: false },
    };
  };
const error =
  (area: "security" | "runs"): Edit =>
  ({ facts }) =>
    void Object.assign(facts[area], { error: "HTTP 504" });
const high =
  (number: number, pkg: string, count = 1): Edit =>
  ({ facts, repo, url }) => {
    const alerts = facts.security.data?.[repo];
    for (let at = 0; at < count; at++)
      alerts?.dependabot?.push({
        ...{
          number: number + at,
          severity: "high",
          package: pkg,
          ecosystem: "maven",
          manifest: "pom.xml",
        },
        ...{ scope: "runtime", advisory: `GHSA-0000-0000-000${number + at}`, summary: "A flaw" },
        ...{ url: `${url}/security/dependabot/${number + at}`, createdAt: "2026-10-01T00:00:00Z" },
      } as never);
  };
const noAlerts: Edit = ({ facts, repo }) => {
  const alerts = facts.security.data?.[repo];
  if (alerts) Object.assign(alerts, { dependabot: [], code: [] });
};
const overview = (label: string) => (_: string, edits: Edit[], expected: string[]) => {
  const view = page("16 Nov", "file", quiet, noAlerts, noRuns, ...edits);
  const got = (view.overview.after ?? [])
    .filter((found) => found.label === label)
    .flatMap(sectionLines);
  expect(got).toEqual(expected);
};

describe("Overview's Backlog holds what Today's does", () => {
  test.each<Case>([
    ["no objects", [], []],
    [
      "two bumps as one row, and one that fails",
      [
        bump(5),
        bump(6),
        (entry) => void Object.assign(entry.github.prs[0] ?? {}, { checks: [red] }),
        open(7),
        issue(8),
      ],
      ["Backlog", "  backlog:dependabot | 2 open, 1 failing", "    6 5", "  pulls:7 | 1 open"],
    ],
    [
      "two Other PRs as one row beside the bumps",
      [bump(5), bump(6), open(7), open(9, { title: "chore: audit manifests" })],
      [
        "Backlog",
        "  backlog:dependabot | 2 open",
        "    6 5",
        "  backlog:other | 2 open",
        "    9 7",
      ],
    ],
    [
      "a release among them",
      [open(5, { title: "chore: release 1.2.3", head: "release-please--branches--main" }), bump(6)],
      ["Backlog", "  pulls:5 | 1 open", "  pulls:6 | 1 open"],
    ],
    [
      "each alert group in one row",
      [high(1, "com.example:a", 2), high(5, "com.example:b")],
      ["Backlog", "  backlog:alerts | 3 open"],
    ],
    [
      "alerts whose code scanning was not read",
      [
        high(1, "com.example:a"),
        ({ facts, repo }) => void delete facts.security.data?.[repo]?.code,
      ],
      ["Backlog", "  backlog:alerts | 1+ open | △ file's code scanning"],
    ],
    [
      "alerts kept from before",
      [high(1, "com.example:a"), error("security")],
      ["Backlog", "  Security not read 00:39", "  ~backlog:alerts | 1 open"],
    ],
    ["no alert, and security not read", [error("security")], ["Backlog △ file's security"]],
    [
      "pull requests not read",
      [bump(5), bump(6), issue(8), lists({ pullRequests: "failed" })],
      [
        "Backlog",
        "  Pull requests not read 00:52",
        "  ~backlog:dependabot:held | 2 open",
        "    6 5",
      ],
    ],
  ])("%s ", overview("Backlog"));

  test("a folded Backlog row reads its oldest request's age", () => {
    const view = page(
      "16 Nov",
      "file",
      quiet,
      noAlerts,
      noRuns,
      open(7, { createdAt: "2026-11-02T00:00:00Z" }),
      open(9, { title: "chore: audit manifests", createdAt: "2026-11-12T00:00:00Z" }),
      bump(5),
      bump(6),
      (entry) =>
        void Object.assign(entry.github.prs[2] ?? {}, { createdAt: "2026-11-03T00:00:00Z" }),
    );
    const rows = (view.overview.after ?? []).flatMap(({ rows }) => rows);
    expect(rows.find(({ id }) => id === "backlog:other")?.at).toBe("2026-11-02T00:00:00Z");
    expect(rows.find(({ id }) => id === "backlog:dependabot")?.at).toBe("2026-11-03T00:00:00Z");
  });

  test("a folded bump says its package and target, as Today's cards do", () => {
    const view = page("16 Nov", "file", quiet, noAlerts, noRuns, bump(5), bump(6), open(7));
    const rows = (view.overview.after ?? []).flatMap(({ rows }) => rows);
    const fold = rows.find(({ id }) => id === "backlog:dependabot")?.fold ?? [];
    expect(fold.flatMap(({ rows }) => rows.map(({ what }) => what)).sort()).toEqual([
      "lib-5 → 1.0.1",
      "lib-6 → 1.0.1",
    ]);
    expect(rows.find(({ id }) => id === "pulls:7")?.what).not.toContain("→");
  });

  const objects = ({ rows, held = [] }: PageSection) =>
    [...rows, ...held.flatMap((band) => band.rows)]
      .flatMap((row) => row.fold?.flatMap(({ rows }) => rows) ?? [row])
      .flatMap(({ ids = [] }) => ids)
      .filter((id) => !id.startsWith("can:"))
      .sort();
  const compare = (sweep: "6 Nov" | "16 Nov", edits: Edit[] = [], at = "search") => {
    const { views, causes } = pages(sweep, at, edits);
    return [...views].map(([fork, view]) => ({
      fork,
      today: causes.rows
        .flatMap(({ forks }) => forks.filter((entry) => entry.fork === fork))
        .flatMap((entry) => entry.objects.map(({ id }) => id))
        .sort(),
      page: (view.overview.after ?? []).filter(({ id }) => id === "can-wait").flatMap(objects),
    }));
  };
  test.each([
    ["6 Nov", 13],
    ["16 Nov", 82],
  ] as const)("on %s, for every fork", (sweep, total) => {
    const forks = compare(sweep);
    expect(forks).toHaveLength(13);
    for (const { fork, today, page: own } of forks)
      expect([fork, ...own]).toEqual([fork, ...today]);
    expect(forks.flatMap(({ page: own }) => own)).toHaveLength(total);
  });
  test("except search's #29, which its own list read merged since", () => {
    const forks = compare("16 Nov", [
      merged(29, ago(0.01), { title: "chore: release 1.4.1" }),
      lists({ kept: true }),
    ]);
    const differ = forks.flatMap(({ fork, today, page: own }) =>
      today.filter((id) => !own.includes(id)).map((id) => [fork, id]),
    );
    expect(differ).toEqual([["search", "https://github.com/Azure/osdu-spi-search/pull/29"]]);
    expect(forks.every(({ today, page: own }) => own.every((id) => today.includes(id)))).toBe(true);
  });
});

describe("Overview's Activity is what finished in a day", () => {
  test.each<Case>([
    ["nothing", [], []],
    [
      "merges inside it, and one a day and a minute ago",
      [
        merged(3, ago(0.5)),
        merged(4, ago(1.001)),
        closedPr(5, ago(0.6), { head: "sync/upstream-1", base: "fork_upstream" }),
        closed(6, ago(0.5)),
      ],
      ["Activity 24h", "  pulls:3 | 1 merged", "  pulls:5 | 1 closed"],
    ],
    [
      "each workflow once",
      [
        finished("sync", 10),
        finished("cascade", 11),
        finished("template", 12),
        finished("sync", 10),
      ],
      ["Activity 24h", "  run:10#1 | 1 passed", "  run:11#1 | 1 passed", "  run:12#1 | 1 passed"],
    ],
    [
      "each attempt",
      [finished("sync", 10, { conclusion: "failure" }), finished("sync", 10, { attempt: 2 })],
      ["Activity 24h", "  run:10#1 | 1 failed", "  run:10#2 | 1 passed"],
    ],
    [
      "an attempt only the run history holds, beside the recent list's own",
      [
        attempted("sync.yml@refs/heads/main", 10),
        attempted("sync.yml", 10, { attempt: 2, conclusion: "success", updatedAt: ago(0.1) }),
        attempted("codeql.yml", 11),
        attempted("validate.yml", 12, { event: "schedule" }),
        attempted("sync.yml", 13, { updatedAt: ago(1.001) }),
        attempted("sync.yml", 14, { status: "in_progress" }),
        finished("sync", 10, { attempt: 2 }),
      ],
      ["Activity 24h", "  run:10#2 | 1 passed", "  run:10#1 | 1 failed"],
    ],
    [
      "an attempt of a run history kept from before",
      [attempted("sync.yml", 10, {}, "HTTP 504"), finished("sync", 10, { attempt: 2 })],
      [
        "Activity △ file's runs",
        "  run:10#2 | 1 passed",
        "  Runs not read 00:52",
        "  ~run:10#1 | 1 failed",
      ],
    ],
    [
      "no run read, recent or kept",
      [
        attempted("sync.yml", 10, {}, "HTTP 504"),
        finished("sync", 10, { attempt: 2 }),
        error("runs"),
      ],
      [
        "Activity △ file's runs",
        "  Runs not read 00:52",
        "  ~run:10#2 | 1 passed",
        "  ~run:10#1 | 1 failed",
      ],
    ],
    [
      "four cascades of a list recorded as cut, the oldest inside it",
      [
        cutRuns("cascade.yml"),
        ...[1, 2, 3, 4].map((id) => finished("cascade", id, { updatedAt: ago(id / 10) })),
      ],
      [
        "Activity 9h △ file's older runs",
        "  run:1#1 | 1 passed",
        "  run:2#1 | 1 passed",
        "  run:3#1 | 1 passed",
        "  run:4#1 | 1 passed",
      ],
    ],
    [
      "cascades kept from a cut read whose record went with it",
      [
        ({ runs }) => void Object.assign(runs, { cascadeReadAt: null }),
        finished("cascade", 1, { updatedAt: ago(0.2) }),
      ],
      ["Activity 4h △ file's older runs", "  run:1#1 | 1 passed"],
    ],
    [
      "a main list recorded as cut",
      [
        cutRuns("validate.yml"),
        finished("main", 1, { conclusion: "failure", updatedAt: ago(0.2) }),
      ],
      ["Activity 4h △ file's older runs", "  run:1#1 | 1 failed"],
    ],
    [
      "a list recorded as cut that holds none",
      [cutRuns("template.yml"), finished("sync", 1)],
      ["Activity △ file's older runs", "  run:1#1 | 1 passed"],
    ],
    [
      "a run proved to bring nothing, and one newer than the reads that prove it",
      [
        broughtNothingBy(ago(0.1)),
        finished("sync", 10, { updatedAt: ago(0.2) }),
        finished("sync", 11, { updatedAt: ago(0.05) }),
      ],
      ["Activity 24h", "  run:11#1 | 1 passed", "  run:10#1 | 1 nothing new"],
    ],
    [
      "a failed sync, one that waits, one cancelled",
      [
        finished("sync", 10, { conclusion: "failure" }),
        finished("cascade", 11, { conclusion: "action_required" }),
        finished("template", 12, { conclusion: "cancelled" }),
      ],
      [
        "Activity 24h",
        "  run:10#1 | 1 failed",
        "  run:11#1 | 1 waiting for approval",
        "  run:12#1 | 1 effect unknown",
      ],
    ],
    [
      "main failed, and main passed",
      [finished("main", 10, { conclusion: "failure" }), finished("main", 11)],
      ["Activity 24h", "  run:10#1 | 1 failed"],
    ],
    ["nothing still running", [finished("sync", 10, { status: "in_progress" })], []],
    [
      "runs a minute past it and a minute to come",
      [
        finished("sync", 10, { updatedAt: ago(1.001) }),
        finished("sync", 11, { updatedAt: ago(-0.001) }),
      ],
      [],
    ],
    [
      "runs not read",
      [merged(3, ago(0.5)), finished("sync", 10), error("runs")],
      [
        "Activity △ file's runs",
        "  pulls:3 | 1 merged",
        "  Runs not read 01:06",
        "  ~run:10#1 | 1 passed",
      ],
    ],
    [
      "merges not read",
      [merged(3, ago(0.5)), finished("sync", 10), lists({ pastPrs: "failed" })],
      [
        "Activity △ file's merged pull requests",
        "  run:10#1 | 1 passed",
        "  Merged pull requests not read 00:52",
        "  ~pulls:3 | 1 merged",
      ],
    ],
    [
      "five cascades, the oldest inside it",
      [1, 2, 3, 4, 5].map((id) => finished("cascade", id, { updatedAt: ago(id / 10) })),
      [
        "Activity 11h △ file's older runs",
        "  run:1#1 | 1 passed",
        "  run:2#1 | 1 passed",
        "  run:3#1 | 1 passed",
        "  run:4#1 | 1 passed",
        "  run:5#1 | 1 passed",
      ],
    ],
  ])("%s", overview("Activity"));
});

test("the sidebar's mark is Today's while the page reads one of its requests closed since", () => {
  const edits = [
    quiet,
    noAlerts,
    open(5, SYNC),
    closedPr(5, ago(0.01), SYNC),
    lists({ kept: true }),
  ];
  const { homes, views } = pages("16 Nov", "file", edits);
  const { mark, forks } = homes.get("file") ?? {};
  expect({ mark, forks }).toEqual({
    mark: { kind: "count", count: 1, tone: "warning" },
    forks: undefined,
  });
  expect(views.get("file")?.chips.todo.n).toBe(0);
});

test("a request two members name is the first one's", () => {
  const repeated = (lines: TodayLine[]) =>
    lines.flatMap((line) => {
      const member = line.members.find(({ id }) => id === "gate1:search");
      return member
        ? [line, { ...line, members: [{ ...member, id: "gate1:search:again" }] }]
        : [line];
    });
  const facts = factsOf("16 Nov");
  const { views } = servicePages(facts, {}, SWEEP_1116_NOW, sweep1116Context, undefined, repeated);
  const view = views.get("search");
  expect(view && tabLines(view, ...OPEN)).toEqual([
    "0 blocked, 2 to do, 8 open",
    "To do",
    "  gate2:search | carries sync #72 · branch is behind main | 1 to approve",
    "  gate1:search | brings os-core-common 10.0.1 | 1 to review",
    "Backlog",
    "  pulls:29 | Review required | 1 open",
    "  pulls:69 | Review required | 1 open",
    "  pulls:68 | Review required | 1 open",
    "  pulls:71 | Review required · Deploy and Test | 1 open, 1 failing",
    "  issues:65 | human-required | 1 open",
    "  issues:73 | upstream-sync, validated | 1 open",
  ]);
});

test("a request's old links find its row", () => {
  const view = page("16 Nov", "search");
  const ids = (sections: readonly PageSection[] = []) =>
    new Map(sections.flatMap(({ rows }) => rows).map(({ id, ids: also = [] }) => [id, also]));
  const pull = "https://github.com/Azure/osdu-spi-search/pull/29";
  const pair = "https://github.com/Azure/osdu-spi-search/issues/78";
  expect(ids(view.work?.sections).get("pulls:29")).toEqual([pull, `can:releases:${pull}`]);
  expect(ids(view.overview.after).get("pulls:29")).toEqual([pull, `can:releases:${pull}`]);
  expect(ids(view.work?.sections).get("gate1:search")?.slice(-5)).toEqual([
    "pulls:77",
    "https://github.com/Azure/osdu-spi-search/pull/77",
    "issues:78",
    pair,
    `can:repositories:${pair}`,
  ]);
  expect(view.cells.find(({ id }) => id === "release")).toMatchObject({
    target: { kind: "row", id: `can:releases:${pull}` },
  });
});

test("a tracker's own address opens the merged PR that carries it, folded or not", () => {
  const past = { ...SYNC, createdAt: "2026-11-15T00:00:00Z" };
  const rows = (...edits: Edit[]) =>
    page(
      "16 Nov",
      "file",
      quiet,
      merged(5, ago(1), past),
      issue(6, TRACKED),
      ...edits,
    ).work?.sections.flatMap((found) => found.rows) ?? [];
  expect(rows()[0]?.ids).toContain("issues:6");
  expect(rows(merged(4, ago(5), SYNC))[0]?.fold?.[0]?.rows[0]?.ids).toContain("issues:6");
});

test("a half day short of a week is that many days back, in any zone", () => {
  const view = page(
    "16 Nov",
    "file",
    quiet,
    times(100, (at) => closedPr(1000 + at, ago(at / 15))),
  );
  expect(view.work?.sections.at(-1)?.window).toBe("6d");
});

test("file's own fortnight", () => {
  const view = page(
    "16 Nov",
    "file",
    ({ github }) => void Object.assign(github, { closedIssues: [] }),
  );
  expect(tabLines(view, ...DONE)).toEqual([
    "0 blocked, 0 to do, 1 open",
    "Activity 14d",
    "  activity:cascade | 4 merged",
    "    114 100 90 86",
    "  activity:sync | 3 merged",
    "    107 96 88",
    "  activity:template | 6 merged",
    "    112 105 93 92 91 87",
    "  activity:other | 4 merged",
    "    109 106 95 94",
    "  activity:dependabot | 1 merged, 3 closed",
    "    Merged: 104",
    "    Closed: 110 103 102",
    "  pulls:55 | 1 merged",
  ]);
});
