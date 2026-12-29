// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow, ServiceView } from "@spi-code/contracts";
import { describe, expect, test } from "vitest";
import type { TodayLine } from "../src/brief/lines";
import type {
  ClosedIssueFact,
  DependencyAlertFact,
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
import type { SweepReads } from "../src/sweep/index";
import sweep1106 from "./fixtures/upstream-1106.json";
import { withAlertSources } from "./harness";
import { figures } from "./service-figures";
import { type PageSection, sectionLines, servicePages, tabLines, wordLines } from "./service-page";
import { SWEEP_1116_NOW, sweep1116Context, sweep1116Facts } from "./sweep-1116";

const STARTED = "2026-11-17T00:28:00.000Z";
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
  if (!facts.securitySources) withAlertSources(facts);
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
        "  pulls:29 | 1 open",
        "  pulls:69 | 1 open",
        "  pulls:68 | 1 open",
        "  pulls:71 | Deploy and Test | 1 open, 1 failing",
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
        "  pulls:85 | 1 open",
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
        "  gate1:storage | 1 to review",
        "  rollout:storage | 0+ not read",
        "Backlog",
        "  pulls:57 | 1 open",
      ],
    ],
    [
      "indexer in the template fan-out",
      "6 Nov",
      "indexer",
      [
        "0 blocked, 1+ to do, 3 open",
        "To do",
        "  gate1:indexer | 1 to review",
        "  rollout:indexer | 0+ not read",
        "Backlog",
        "  pulls:33 | 1 open",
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
        "  pulls:21 | 1 open",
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
      ["0 blocked, 0 to do, 1 open", "Backlog", "  pulls:5 | 1 open"],
    ],
    [
      "the facts' words, and no words without facts",
      [behind, open(6)],
      ["0 blocked, 0 to do, 2 open", "Backlog", "  pulls:6 | 1 open", "  pulls:5 | 1 open"],
    ],
    [
      "one failing, whatever else it waits on",
      [
        open(5, {
          checks: [red, { ...red, id: 2, name: "Test" }],
          reviewDecision: "REVIEW_REQUIRED",
        }),
      ],
      ["0 blocked, 0 to do, 1 open", "Backlog", "  pulls:5 | Build, Test | 1 open, 1 failing"],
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

const validation = (edit: object = {}): PrFact["checks"][number] => ({
  ...{ id: 1, name: "Build", workflow: "Validation", status: "COMPLETED", conclusion: "SUCCESS" },
  ...edit,
});
const pending = validation({ status: "IN_PROGRESS", conclusion: undefined, startedAt: STARTED });
const REVIEW = { reviewDecision: "REVIEW_REQUIRED" };
const APPROVED = { reviewDecision: "APPROVED", mergeState: "CLEAN" };
const checking = { ...APPROVED, checks: [pending] };
const ready = { ...APPROVED, checks: [validation()] };
const release = { title: "chore: release 1.2.3", head: "release-please--branches--main" };
const amend =
  (number: number, edit: Partial<PrFact>): Edit =>
  ({ github }) =>
    void Object.assign(github.prs.find((pr) => pr.number === number) ?? {}, edit);
const kept = lists({ pullRequests: "failed", issues: "failed" });
const RUNS = `◐ Checks running (work) | Validation | ${STARTED}`;

describe("Status says one thing on PRs and issues", () => {
  const work = (...edits: Edit[]) =>
    wordLines(page("16 Nov", "file", quiet, ...edits).work?.sections);
  test.each<Case>([
    ["a lone PR its gate", [open(5, REVIEW)], ["Backlog", "  pulls:5 | Needs review"]],
    [
      "a PR with no gate, and an issue",
      [open(5), issue(6, { labels: ["bug"] })],
      ["Backlog", "  pulls:5 | Open", "  issues:6 | Open | bug"],
    ],
    [
      "a failing PR its checks and no gate",
      [open(5, { ...REVIEW, checks: [red] })],
      ["Backlog", "  pulls:5 | ✕ Failing | Build"],
    ],
    [
      "a cut check list its triangle",
      [open(5, { ...ready, checksCut: true })],
      ["Backlog", "  pulls:5 | Approved | checks not all read | △ PR #5's checks"],
    ],
    [
      "checks running, in Automation once",
      [open(5, checking), open(7, REVIEW)],
      ["Automation", `  pulls:5 | ${RUNS}`, "Backlog", "  pulls:7 | Needs review"],
    ],
    [
      "checks running after the sync that runs",
      [open(5, { ...SYNC, checks: [pending] }), open(7, checking)],
      ["Automation", "  gate1:file | ◐ Running (work) | Build", `  pulls:7 | ${RUNS}`],
    ],
    [
      "a second sync PR, which no Today row holds",
      [open(5, SYNC), open(7, { ...SYNC, ...checking })],
      ["To do", "  gate1:file | Review (line)", "Automation", `  pulls:7 | ${RUNS}`],
    ],
    [
      "a row of To do its own word, whatever its checks do",
      [open(5, { ...SYNC, ...ready })],
      ["To do", "  gate1:file | Review (line)"],
    ],
    [
      "rows kept from an older read in grey, one approved no more than that",
      [open(5, checking), open(7, ready), open(9, REVIEW), open(11, SYNC), issue(6), kept],
      [
        "To do",
        "  ~gate1:file | Review",
        "Backlog",
        "  ~pulls:9 | Needs review",
        "  ~pulls:7 | Approved",
        "  ~pulls:5 | Approved",
        "  ~issues:6 | Open",
      ],
    ],
    [
      "a merge and a close, and a fold its numbers",
      [
        merged(3),
        closed(4, ago(2)),
        closedPr(7, ago(3), { head: "dependabot/a", author: "dependabot" }),
        closedPr(8, ago(4), { head: "dependabot/b", author: "dependabot" }),
      ],
      [
        "Activity",
        "  pulls:3 | Merged (ok)",
        "  issues:4 | Closed",
        "  activity:dependabot | 2 closed",
        "    pulls:7 | 1 closed",
        "    pulls:8 | 1 closed",
      ],
    ],
    [
      "a merge kept from an older read, in grey",
      [merged(3), lists({ pastPrs: "failed" })],
      ["Activity", "  ~pulls:3 | Merged"],
    ],
  ])("%s", (_, edits, expected) => {
    expect(work(...edits)).toEqual(expected);
  });

  test("a count not read whole stays a number", () => {
    const { work } = page("6 Nov", "unit");
    expect(wordLines(work?.sections)).toContain("  rollout:unit | 0+ not read");
  });
});

describe("Overview moves a PR whose checks run to Automation", () => {
  const home = (...edits: Edit[]) =>
    page("16 Nov", "file", quiet, noAlerts, noRuns, ...edits).overview;
  const lines = (...edits: Edit[]) => {
    const { sections, after = [] } = home(...edits);
    return wordLines([...sections, ...after]).map((line) =>
      line.replace(/^( +automation:\w+):.*?Z/, "$1"),
    );
  };
  const scheduled = [
    "  automation:template | 0+ to dispatch | △ file's template",
    "  automation:sync | 0+ behind | △ file's upstream",
  ];

  test("after what runs and before what is scheduled", () => {
    expect(
      lines(open(5, { ...SYNC, checks: [pending] }), open(7, checking), open(9, REVIEW)),
    ).toEqual([
      "Automation",
      "  gate1:file | ◐ Running (work) | Build",
      `  pulls:7 | ${RUNS}`,
      ...scheduled,
      "Backlog",
      "  pulls:9 | Needs review",
    ]);
  });

  test("out of its fold, with what it leaves behind on its own", () => {
    expect(lines(bump(5), bump(6), amend(6, checking), amend(5, REVIEW))).toEqual([
      "Automation",
      `  pulls:6 | ${RUNS}`,
      ...scheduled,
      "Backlog",
      "  pulls:5 | Needs review",
    ]);
  });

  test("a fold keeps its numbers, and each member says its gate", () => {
    expect(
      lines(
        bump(5),
        bump(6),
        bump(7),
        amend(5, { ...REVIEW, checks: [red] }),
        amend(6, REVIEW),
        amend(7, ready),
      ).slice(3),
    ).toEqual([
      "Backlog",
      "  backlog:dependabot | 3 open, 1 failing",
      "    pulls:7 | Ready to merge",
      "    pulls:6 | Needs review",
      "    pulls:5 | ✕ Failing | Build",
    ]);
  });

  test("a release keeps its version, its links and no tone of its own", () => {
    const row = home(open(5, { ...release, ...checking })).sections[0]?.rows[0];
    const url = "https://github.com/Azure/osdu-spi-file/pull/5";
    expect(row).toMatchObject({
      id: "pulls:5",
      what: "v1.2.3",
      ids: [url, `can:releases:${url}`],
      link: { url },
    });
    expect(row).not.toHaveProperty("tone");
    expect(row?.status).toEqual([{ count: { n: 1, atLeast: false }, word: "open" }]);
  });

  test("never one kept from an older read", () => {
    expect(lines(open(5, checking), lists({ pullRequests: "failed" })).slice(-2)).toEqual([
      "Backlog",
      "  ~pulls:5 | Approved",
    ]);
  });
});

describe("the calm line says what Backlog holds", () => {
  const calm = (...edits: Edit[]) => {
    const { calm, backlog } = page("16 Nov", "file", quiet, noAlerts, noRuns, ...edits).overview;
    return [calm, backlog];
  };
  const reviewer = { ...REVIEW, reviewers: { requested: [], latest: [], cut: false } };
  test.each<[string, Edit[], string | undefined]>([
    ["nothing open", [], undefined],
    ["one failing", [open(5, { ...REVIEW, checks: [red] })], "1 failing"],
    ["one ready", [open(5, ready)], "1 ready to merge"],
    ["to review, with a reviewer and without", [open(5, REVIEW), open(6, reviewer)], "2 to review"],
    ["one to update", [open(5, { mergeState: "BEHIND" })], "1 to update"],
    [
      "all of them, a fold's members one each",
      [
        ...[
          bump(5),
          bump(6),
          bump(7),
          amend(5, REVIEW),
          amend(6, REVIEW),
          amend(7, { checks: [red] }),
        ],
        ...[open(8, ready), open(9, { mergeState: "BEHIND" })],
      ],
      "1 failing, 1 ready to merge, 2 to review, 1 to update",
    ],
    [
      "none of the other gates, an issue, a high or one whose checks run",
      [
        ...[
          open(5, { draft: true }),
          open(6, { mergeState: "DIRTY" }),
          open(7, { reviewDecision: "CHANGES_REQUESTED" }),
        ],
        ...[
          open(8, { ...APPROVED, mergeState: "BLOCKED" }),
          open(9),
          open(10, checking),
          issue(11),
          high(1, "com.example:a"),
        ],
      ],
      undefined,
    ],
  ])("%s", (_, edits, expected) => {
    expect(calm(...edits)).toEqual(["clear", expected]);
  });

  test("a partial read and a row to act on have none", () => {
    expect(calm(open(5, REVIEW), lists({ pullRequests: "failed" }))).toEqual([
      "partial",
      undefined,
    ]);
    expect(calm(open(5, REVIEW), open(7, SYNC))).toEqual([undefined, undefined]);
  });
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
    [
      "a list that proves none, one of its rows undated",
      [
        times(99, (n) => closedPr(1000 + n, ago(1))),
        done(1099, { closedAt: ago(1) }),
        lists({ pastPrs: { wholeSince: undefined } }),
      ],
      [
        "0+ blocked, 0+ to do, 0 open",
        "Activity △ file's older merged pull requests",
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
/** The fork's alert lists with these reads, over the rows its facts hold. */
const alertsRead =
  (reads: Partial<Record<"dependabot" | "code", "cut" | "kept" | "lost" | "hidden">>): Edit =>
  ({ facts, repo }) => {
    const own = withAlertSources(facts).securitySources?.[repo];
    if (!own) throw new Error("No alert lists");
    for (const [name, how] of Object.entries(reads) as [keyof typeof reads, string][]) {
      const list = own[name];
      const failure = "HTTP 504";
      if (how === "cut") Object.assign(list.read, { completeness: CUT });
      else if (how === "hidden") list.hidden = true;
      else Object.assign(list.read, { failure, ...(how === "kept" ? { retainedFrom: KEPT } : {}) });
      if (how === "lost") delete list.rows;
    }
  };
const CUT = { kind: "cut", reason: "malformed alerts", read: 1, total: 2 } as const;
const error =
  (area: "runs"): Edit =>
  ({ facts }) =>
    void Object.assign(facts[area], { error: "HTTP 504" });
const high =
  (number: number, pkg: string, count = 1, edit: Partial<DependencyAlertFact> = {}): Edit =>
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
        ...edit,
      } as never);
  };
const critical = (number: number, pkg: string, edit: Partial<DependencyAlertFact> = {}): Edit =>
  high(number, pkg, 1, { severity: "critical", ...edit });
const SPI = { manifest: "provider/file-azure/pom.xml" };
const scanned =
  (number: number): Edit =>
  ({ facts, repo, url }) =>
    void facts.security.data?.[repo]?.code?.push({
      ...{ number, severity: "high", rule: "java/sqli", description: "SQL injection" },
      ...{ tool: "CodeQL", path: "provider/file-azure/src/main/java/A.java" },
      ...{ url: `${url}/security/code-scanning/${number}`, createdAt: "2026-10-01T00:00:00Z" },
    } as never);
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
      "Dependabot alerts kept from before",
      [high(1, "com.example:a"), alertsRead({ dependabot: "kept" })],
      ["Backlog", "  Dependabot alerts not read 00:52", "  ~backlog:alerts:dependabot | 1 open"],
    ],
    [
      "a fresh Dependabot alert beside code scanning kept from before",
      [high(1, "com.example:a"), scanned(2), alertsRead({ code: "kept" })],
      [
        "Backlog",
        "  backlog:alerts | 1+ open | △ file's code scanning",
        "  Code scanning alerts not read 00:52",
        "  ~backlog:alerts:code | 1 open",
      ],
    ],
    [
      "a fresh code scanning alert beside Dependabot kept from before",
      [high(1, "com.example:a"), scanned(2), alertsRead({ dependabot: "kept" })],
      [
        "Backlog",
        "  backlog:alerts | 1+ open | △ file's vulnerabilities",
        "  Dependabot alerts not read 00:52",
        "  ~backlog:alerts:dependabot | 1 open",
      ],
    ],
    [
      "alerts read in part",
      [high(1, "com.example:a"), alertsRead({ dependabot: "cut" })],
      ["Backlog", "  backlog:alerts | 1+ open | △ file's vulnerabilities"],
    ],
    [
      "Dependabot alerts kept, code scanning lost",
      [high(1, "com.example:a"), alertsRead({ dependabot: "kept", code: "lost" })],
      [
        "Backlog △ file's code scanning",
        "  Dependabot alerts not read 00:52",
        "  ~backlog:alerts:dependabot | 1 open",
      ],
    ],
    [
      "a critical in upstream code above a high",
      [high(1, "com.example:a"), critical(2, "com.example:b")],
      ["Backlog", "  backlog:critical | upstream's to fix | 1 open", "  backlog:alerts | 1 open"],
    ],
    [
      "one group of both severities, and a second critical",
      [critical(1, "com.example:a"), high(2, "com.example:a", 2), critical(4, "com.example:b")],
      ["Backlog", "  backlog:critical | upstream's to fix | 2 open", "  backlog:alerts | 2 open"],
    ],
    [
      "a critical and code scanning not read",
      [critical(1, "com.example:a"), alertsRead({ code: "lost" })],
      ["Backlog", "  backlog:critical | upstream's to fix | 1+ open | △ file's code scanning"],
    ],
    [
      "both rows and code scanning not read",
      [critical(1, "com.example:a"), high(2, "com.example:b"), alertsRead({ code: "lost" })],
      [
        "Backlog",
        "  backlog:critical | upstream's to fix | 1+ open | △ file's code scanning",
        "  backlog:alerts | 1+ open | △ file's code scanning",
      ],
    ],
    [
      "both severities kept from before",
      [critical(1, "com.example:a"), high(2, "com.example:a"), alertsRead({ dependabot: "kept" })],
      [
        "Backlog",
        "  Dependabot alerts not read 00:52",
        "  ~backlog:critical:dependabot | upstream's to fix | 1 open",
        "  ~backlog:alerts:dependabot | 1 open",
      ],
    ],
    ["a critical in SPI code, which is a To do row", [critical(1, "com.example:a", SPI)], []],
    [
      "SPI code's group of both severities, whole in High alerts",
      [critical(1, "com.example:a", SPI), high(2, "com.example:a", 1, SPI)],
      ["Backlog", "  backlog:alerts | 2 open"],
    ],
    [
      "no alert, and neither list read",
      [alertsRead({ dependabot: "lost", code: "kept" })],
      ["Backlog △ file's vulnerabilities and code scanning"],
    ],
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

  const alertRow = (part: "critical" | "alerts", ...edits: Edit[]) =>
    page("16 Nov", "file", quiet, noAlerts, noRuns, ...edits)
      .overview.after?.flatMap(({ rows }) => rows)
      .find(({ id }) => id === `backlog:${part}`);

  test("a lone critical says its own fix, whatever the highs of its group have", () => {
    const fixed = critical(1, "com.example:lib-a", { fixed: "2.4.1" });
    const row = alertRow("critical", fixed, high(2, "com.example:lib-a"));
    expect(row).toMatchObject({ part: "Critical alert", what: "lib-a → 2.4.1", opens: "security" });
    expect(row?.states).toEqual([{ text: "Open", tone: "quiet" }]);
    expect(row?.link ?? row?.hover).toBeUndefined();
    expect(alertRow("critical", critical(1, "com.example:lib-a"))?.what).toBe("lib-a");
    const more = [critical(2, "com.example:lib-a", { fixed: "2.5.0" }), critical(3, "x:lib-b")];
    expect(alertRow("critical", fixed, ...more)).toMatchObject({
      part: "Critical alerts",
      what: "lib-a ×2, lib-b",
    });
  });

  test("each row's age is its own severity's oldest, and none when one has no date", () => {
    const old = { createdAt: "2026-08-01T00:00:00Z" };
    const fresh = { createdAt: "2026-11-10T00:00:00Z" };
    const ages = (...edits: Edit[]) => [
      alertRow("critical", ...edits)?.at,
      alertRow("alerts", ...edits)?.at,
    ];
    const [a, b] = [critical(1, "x:a", fresh), high(2, "x:a", 1, old)];
    expect(ages(a, b)).toEqual([fresh.createdAt, old.createdAt]);
    expect(ages(a, b, critical(3, "x:a", { createdAt: "" }))).toEqual([undefined, old.createdAt]);
    expect(ages(a, b, high(3, "x:b", 1, { createdAt: "" }))).toEqual([fresh.createdAt, undefined]);
    const today = (...edits: Edit[]) =>
      pages("16 Nov", "file", [quiet, noAlerts, onlyFile, ...edits]).causes.rows.map(
        ({ id, age: at }) => [id, at],
      );
    const rows = (critical: string | undefined, high: string | undefined) => [
      ["critical", critical],
      ["alert", high],
    ];
    const alerts = (found: ReturnType<typeof today>) =>
      found.filter(([id]) => id === "critical" || id === "alert");
    expect(alerts(today(a, b))).toEqual(rows("7d", "108d"));
    expect(alerts(today(a, b, critical(3, "x:a", { createdAt: "" })))).toEqual(
      rows(undefined, "108d"),
    );
  });

  test("a mixed group's saved links open High alerts, and its critical part has its own", () => {
    const edits = [critical(1, "x:a"), high(2, "x:a"), critical(3, "x:b")];
    const own = alertRow("critical", ...edits)?.ids ?? [];
    const highs = alertRow("alerts", ...edits)?.ids ?? [];
    expect(own.filter((id) => highs.includes(id))).toEqual([]);
    expect(own.filter((id) => id.startsWith("alert:"))).toEqual([
      "alert:Azure/osdu-spi-file:dep:pom.xml:x:a:critical",
      "alert:Azure/osdu-spi-file:dep:pom.xml:x:b",
    ]);
    expect(highs[0]).toBe("alert:Azure/osdu-spi-file:dep:pom.xml:x:a");
    expect(own.filter((id) => id.startsWith("can:")).map((id) => id.endsWith(":critical"))).toEqual(
      [true, false],
    );
  });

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
      page: [
        ...(view.overview.after ?? []).filter(({ id }) => id === "can-wait").flatMap(objects),
        ...view.overview.sections
          .flatMap(({ rows }) => rows)
          .filter(({ id }) => id.startsWith("pulls:"))
          .flatMap(({ ids = [] }) => ids.filter((id) => !id.startsWith("can:"))),
      ].sort(),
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
  test("and one whose checks run is on the page once, in Automation", () => {
    const [search] = compare("16 Nov", [amend(29, checking)]).filter(
      ({ fork }) => fork === "search",
    );
    expect(search?.page).toEqual(search?.today);
    const { overview } = page("16 Nov", "search", amend(29, checking));
    expect(overview.sections.flatMap(({ rows }) => rows).map(({ id }) => id)).toContain("pulls:29");
    expect(overview.after?.flatMap(({ rows }) => rows).map(({ id }) => id)).not.toContain(
      "pulls:29",
    );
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

/** Leaves alerts to the edited fork alone. */
const onlyFile: Edit = ({ facts, repo }) => {
  for (const [name, lists] of Object.entries(facts.security.data ?? {}))
    if (name !== repo) Object.assign(lists, { dependabot: [], code: [] });
};

describe("no critical vanishes and none counts twice", () => {
  /** Each fork's critical and high alerts in Backlog, those read now and those kept, on Today and on its page. */
  const totals = ({ views, causes }: ReturnType<typeof pages>) =>
    [...views].map(([fork, view]) => {
      const own = causes.rows
        .filter(({ kind }) => kind === "alert")
        .flatMap(({ id, forks }) => forks.map((entry) => ({ id, ...entry })))
        .filter((entry) => entry.fork === fork);
      const rows = (view.overview.after ?? []).flatMap(({ rows, held = [] }) => [
        ...rows,
        ...held.flatMap((band) => band.rows),
      ]);
      const shown = rows.filter(({ icon }) => icon === "shield");
      const sum = (kept: boolean) => [
        own.filter(({ notRead }) => !!notRead === kept).reduce((n, { count }) => n + count, 0),
        shown
          .filter(({ held }) => !!held === kept)
          .reduce((n, { status }) => n + (status[0]?.count.n ?? 0), 0),
      ];
      return { fork, now: sum(false), kept: sum(true) };
    });
  const criticals = ({ causes }: ReturnType<typeof pages>) =>
    causes.rows.find(({ id }) => id === "critical")?.count ?? 0;
  /** Turns every nth high in shipped upstream code critical. */
  const raise = (nth: number): Edit => {
    const upstream = new Set(
      [...pages("16 Nov", "file", []).views.values()].flatMap(({ security }) =>
        (security?.sections ?? [])
          .filter(({ id }) => id === "upstream")
          .flatMap(({ rows }) => rows)
          .flatMap(({ link, groups = [] }) => [
            ...(link ? [link.url] : []),
            ...groups.flatMap(({ items }) => items.flatMap((item) => item.link?.url ?? [])),
          ]),
      ),
    );
    return ({ facts }) => {
      let at = 0;
      for (const { dependabot = [], code = [] } of Object.values(facts.security.data ?? {}))
        for (const alert of [...dependabot, ...code])
          if (upstream.has(alert.url) && alert.severity === "high" && at++ % nth === 0)
            alert.severity = "critical";
    };
  };
  test.each<[string, Edit[]]>([
    ["every list read", []],
    ["Dependabot alerts kept", [alertsRead({ dependabot: "kept" })]],
    ["code scanning kept", [alertsRead({ code: "kept" })]],
    ["code scanning read in part", [alertsRead({ code: "cut" })]],
    ["code scanning lost", [alertsRead({ code: "lost" })]],
  ])("on 16 Nov, some or all of upstream's highs raised, %s", (_, edits) => {
    const plain = totals(pages("16 Nov", "workflow", edits));
    for (const nth of [1, 2, 3]) {
      const raised = pages("16 Nov", "workflow", [raise(nth), ...edits]);
      expect(totals(raised)).toEqual(plain);
      expect(criticals(raised)).toBeGreaterThan(0);
    }
    for (const { now, kept } of plain) {
      expect(now[0]).toBe(now[1]);
      expect(kept[0]).toBe(kept[1]);
    }
  });

  test.each([
    ["6 Nov", 0],
    ["16 Nov", 139],
  ] as const)("on %s the forks' rows add up to %i", (sweep, sum) => {
    const found = pages(sweep, "file", []);
    expect(totals(found).reduce((n, { now }) => n + (now[1] ?? 0), 0)).toBe(sum);
    const alerts = found.causes.rows.filter(({ kind }) => kind === "alert");
    expect(alerts.reduce((n, { count }) => n + count, 0)).toBe(sum);
  });

  test("a program repository's alerts are High alerts' own, and only where no fork has any", () => {
    const program = "Azure/osdu-spi-stack";
    const alert = (repo: string, number: number, severity: "critical" | "high") => ({
      ...{ number, severity, package: "x:a", ecosystem: "maven", manifest: "pom.xml" },
      ...{ advisory: "GHSA-1", summary: "A flaw", createdAt: ago(3) },
      url: `https://github.com/${repo}/security/dependabot/${number}`,
    });
    const own: Edit = ({ facts }) => {
      if (facts.security.data)
        facts.security.data[program] = { dependabot: [alert(program, 1, "high")], code: [] };
    };
    const rows = (...edits: Edit[]) =>
      pages("16 Nov", "file", [noAlerts, onlyFile, own, ...edits])
        .causes.rows.filter(({ kind }) => kind === "alert")
        .map(({ id, count, forks }) => [id, count, forks.map(({ fork }) => fork)]);
    expect(rows()).toEqual([["alert", 1, ["osdu-spi-stack"]]]);
    expect(rows(critical(1, "x:a"))).toEqual([["critical", 1, ["file"]]]);
    expect(rows(critical(1, "x:a"), high(2, "x:a"))).toEqual([
      ["critical", 1, ["file"]],
      ["alert", 1, ["osdu-spi-stack", "file"]],
    ]);
  });
});

test.each([
  [
    "6 Nov",
    [
      "partition: 0 blocked, 1+ to do, count 1, 3 open, 0+ alerts, radar:partition to rule, rollout:partition not read",
      "entitlements: 1 blocked, 1+ to do, count 2, 3 open, 0+ alerts, conflict:entitlements:121 failed, release-red:Azure/osdu-spi-entitlements#89 to do+failing, rollout:entitlements not read",
      "legal: 0 blocked, 1+ to do, count 1, 2 open, 0+ alerts, radar:legal to upgrade, rollout:legal not read",
      "schema: 0 blocked, 1+ to do, count 1, 2 open, 0+ alerts, radar:schema to upgrade, rollout:schema not read",
      "file: 0 blocked, 1+ to do, count 1, 2 open, 0+ alerts, radar:file to upgrade, rollout:file not read",
      "storage: 0 blocked, 1+ to do, count 1, 3 open, 0+ alerts, gate1:storage to review, rollout:storage not read",
      "indexer: 0 blocked, 2+ to do, count 2, 3 open, 0+ alerts, radar:indexer to upgrade, gate1:indexer to review, rollout:indexer not read",
      "search: 0 blocked, 1+ to do, count 1, 2 open, 0+ alerts, radar:search to upgrade, rollout:search not read",
      "workflow: 0 blocked, 1+ to do, count 1, 2 open, 0+ alerts, radar:workflow to upgrade, rollout:workflow not read",
      "indexer-queue: 0 blocked, 1+ to do, count 1, 3 open, 0+ alerts, gate1:indexer-queue to review, rollout:indexer-queue not read",
      "unit: 0 blocked, 1+ to do, count 1, 2 open, 0+ alerts, radar:unit to upgrade, rollout:unit not read",
      "crs-catalog: 0 blocked, 0+ to do, unread, 2 open, 0+ alerts, rollout:crs-catalog not read",
      "crs-conversion: 0 blocked, 1+ to do, count 1, 2 open, 0+ alerts, radar:crs-conversion to upgrade, rollout:crs-conversion not read",
    ],
  ],
  [
    "16 Nov",
    [
      "partition: 0 blocked, 1 to do, count 1, 2 open, 4 alerts, lane-deploy:partition failed",
      "entitlements: 0 blocked, 1 to do, count 1, 3 open, 12 alerts, gate2:entitlements failing",
      "legal: 0 blocked, 1 to do, count 1, 3 open, 3 alerts, gate2:legal failing",
      "schema: 0 blocked, 1 to do, count 1, 3 open, 6 alerts, gate2:schema failing",
      "file: 0 blocked, 0 to do, check, 1 open, 13 alerts",
      "storage: 0 blocked, 1 to do, count 1, 5 open, 4 alerts, gate2:storage failing",
      "indexer: 1 blocked, 2 to do, count 3, 9 open, 3 alerts, sync-run:indexer failed, rollout:indexer to dispatch, gate2:indexer failing",
      "search: 1 blocked, 3 to do, count 4, 8 open, 9 alerts, sync-run:search failed, rollout:search to dispatch, gate2:search to approve, gate1:search to review",
      "workflow: 0 blocked, 2 to do, count 2, 7 open, 33 alerts, rollout:workflow to dispatch, gate1:workflow to review",
      "indexer-queue: 0 blocked, 1 to do, count 1, 8 open, 6 alerts, gate2:indexer-queue failing",
      "unit: 0 blocked, 1 to do, count 1, 9 open, 11 alerts, gate1:unit to review",
      "crs-catalog: 0 blocked, 1 to do, count 1, 9 open, 16 alerts, gate1:crs-catalog to review",
      "crs-conversion: 1 blocked, 1 to do, count 2, 9 open, 87 alerts, halt:crs-conversion halted, gate1:crs-conversion to review",
    ],
  ],
] as const)("on %s every count, chip, mark and To do row is as before", (sweep, expected) => {
  const { views, homes } = pages(sweep, "file", []);
  const n = ({ n: count, atLeast }: { n: number; atLeast: boolean }) =>
    `${count}${atLeast ? "+" : ""}`;
  const lines = [...views].map(([fork, { chips, work, security, overview }]) => {
    const mark = homes.get(fork)?.mark;
    const needs = overview.sections.filter(({ id }) => id !== "moving").flatMap(({ rows }) => rows);
    return [
      `${fork}: ${n(chips.blocked)} blocked, ${n(chips.todo)} to do, ${mark?.kind}${mark && "count" in mark ? ` ${mark.count}` : ""}`,
      work && `${n(work.chip.open)} open`,
      security && `${n(security.chip.open)} alerts`,
      ...needs.map(({ id, status }) => `${id} ${status.map(({ word }) => word).join("+")}`),
    ].join(", ");
  });
  expect(lines).toEqual(expected);
});

/** The Automation row of one scheduled workflow, on a fork with nothing else open. */
const scheduled = (kind: "sync" | "template", ...edits: Edit[]) =>
  page("16 Nov", "file", quiet, noAlerts, noRuns, ...edits)
    .overview.sections.find(({ id }) => id === "moving")
    ?.rows.find(({ id }) => id.startsWith(`automation:${kind}:`));

test.each([["6 Nov", "entitlements", "release-red:Azure/osdu-spi-entitlements#89"]] as const)(
  "on %s, %s's failing To do request is red in its icon and its Status",
  (sweep, fork, id) => {
    const { overview } = page(sweep, fork);
    const row = overview.sections.flatMap(({ rows }) => rows).find((own) => own.id === id);
    expect(overview.sections.find(({ rows }) => rows.some((own) => own === row))?.id).toBe(
      "waiting",
    );
    expect(row?.tone).toBe("bad");
    expect(row?.states?.map(({ text, tone }) => [text, tone])).toContainEqual(["Failing", "bad"]);
  },
);

describe("a scheduled sync says how its last run ended", () => {
  const at = ago(0.1);
  test.each<[string, "sync" | "template", Edit[], ServiceRow["last"]]>([
    ["passed", "sync", [finished("sync", 10)], { text: "passed", tone: "ok", at }],
    [
      "failed",
      "template",
      [finished("template", 10, { conclusion: "failure" })],
      { text: "failed", tone: "bad", at },
    ],
    [
      "timed out",
      "template",
      [finished("template", 10, { conclusion: "timed_out" })],
      { text: "failed", tone: "bad", at },
    ],
    [
      "waiting for approval",
      "sync",
      [finished("sync", 10, { conclusion: "action_required" })],
      { text: "waiting for approval", at },
    ],
    [
      "cancelled",
      "sync",
      [finished("sync", 10, { conclusion: "cancelled" })],
      { text: "effect unknown", at },
    ],
    [
      "the newest, whichever order they were read in",
      "template",
      [
        finished("template", 10, { conclusion: "failure", updatedAt: ago(0.4) }),
        finished("template", 11),
        finished("template", 9, { conclusion: "failure", updatedAt: ago(0.6) }),
      ],
      { text: "passed", tone: "ok", at },
    ],
    [
      "the one before a first attempt still running",
      "template",
      [
        finished("template", 10, { conclusion: "failure", updatedAt: ago(0.4) }),
        finished("template", 11, { status: "in_progress", conclusion: undefined }),
      ],
      { text: "failed", tone: "bad", at: ago(0.4) },
    ],
    [
      "nothing while a re-run hides its first attempt",
      "sync",
      [
        finished("sync", 10, { updatedAt: ago(0.4) }),
        finished("sync", 11, { status: "in_progress", conclusion: undefined, attempt: 2 }),
      ],
      undefined,
    ],
    [
      "a run proved to bring nothing",
      "sync",
      [broughtNothingBy(ago(0.1)), finished("sync", 10, { updatedAt: ago(0.2) })],
      { text: "nothing new", at: ago(0.2) },
    ],
    ["no run", "sync", [], undefined],
    [
      "runs not read",
      "sync",
      [finished("sync", 10), error("runs")],
      { text: "last run not read", gap: "file's runs" },
    ],
  ])("%s", (_, kind, edits, last) => {
    const row = scheduled(kind, ...edits);
    expect(row).toBeDefined();
    expect(row?.last).toEqual(last);
  });

  test("and Sync Template its own", () => {
    const edits = [finished("sync", 10), finished("template", 11, { conclusion: "failure" })];
    expect(scheduled("template", ...edits)?.last?.text).toBe("failed");
    expect(scheduled("sync", ...edits)?.last?.text).toBe("passed");
  });
});

test("the sidebar and Forks drop a request the page reads closed since, as its Overview does", () => {
  const edits = [
    quiet,
    noAlerts,
    open(5, SYNC),
    closedPr(5, ago(0.01), SYNC),
    lists({ kept: true }),
  ];
  const { homes, views, fleet } = pages("16 Nov", "file", edits);
  const { mark, forks } = homes.get("file") ?? {};
  expect({ mark, forks }).toEqual({ mark: { kind: "unread" }, forks: undefined });
  expect(views.get("file")?.chips.todo.n).toBe(0);
  expect(fleet.forks.yours).not.toContain("file");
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
    "  pulls:29 | 1 open",
    "  pulls:69 | 1 open",
    "  pulls:68 | 1 open",
    "  pulls:71 | Deploy and Test | 1 open, 1 failing",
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

describe("An approved PR on a list too old to pass a gate says Approved, and counts as before", () => {
  const minutes = (n: number) => new Date(SWEEP_1116_NOW.getTime() - n * 60_000).toISOString();
  const from = (at: string) => lists({ pullRequests: { at } });
  const putOff: Edit = ({ reads }) => {
    const record = { source: "github", object: "github", observedAt: NOW, completeness: complete };
    const failure = "Read deferred: insufficient budget";
    reads.github = [...(reads.github ?? []), { ...record, failure }];
  };
  const three = [open(5, { ...release, ...ready }), open(7, checking), bump(9), amend(9, REVIEW)];
  const said = (...edits: Edit[]) => {
    const view = page("16 Nov", "file", quiet, noAlerts, noRuns, ...three, ...edits);
    const { sections, after = [] } = view.overview;
    const pulls = (from: Parameters<typeof wordLines>[0]) =>
      wordLines(from).filter((line) => !line.startsWith("  automation:"));
    return {
      view,
      home: pulls([...sections, ...after]),
      tab: pulls(view.work?.sections.filter(({ id }) => id !== "history")),
    };
  };
  const old = ["  pulls:5 | Approved", "  pulls:9 | Needs review", "  pulls:7 | Approved"];

  test.each<[string, Edit[]]>([
    ["read 20 minutes ago", [from(minutes(20))]],
    ["read 20 minutes ago, and GitHub put off since", [from(minutes(20)), putOff]],
    ["read by the last sweep, and GitHub put off since", [from(minutes(5)), putOff]],
  ])("%s", (_, edits) => {
    const { home, tab } = said(...edits);
    expect(home).toEqual(["Automation", "Backlog", ...old]);
    expect(tab).toEqual(["Backlog", ...old]);
  });

  test("one read within two sweeps passes every gate", () => {
    const { home, tab } = said(from(minutes(8)));
    const [checks, rest] = [
      `  pulls:7 | ${RUNS}`,
      ["  pulls:5 | Ready to merge", "  pulls:9 | Needs review"],
    ];
    expect(home).toEqual(["Automation", checks, "Backlog", ...rest]);
    expect(tab).toEqual(["Automation", checks, "Backlog", ...rest]);
  });

  test.each([
    [8, "1 ready to merge, 1 to review"],
    [20, "1 to review"],
  ])("the calm line of a read %i minutes old says %s", (age, expected) => {
    const aged: Edit = ({ facts }) => void Object.assign(facts.github, { at: minutes(age) });
    const { calm, backlog } = said(aged).view.overview;
    expect([calm, backlog]).toEqual(["clear", expected]);
  });

  test("its age alone changes no count, chip, cell or mark", () => {
    expect(figures(said(from(minutes(20))).view)).toEqual(figures(said(from(NOW)).view));
  });
});
