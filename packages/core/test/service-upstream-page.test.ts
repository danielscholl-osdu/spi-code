// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow, ServiceView } from "@spi-code/contracts";
import { describe, expect, test } from "vitest";
import type { ReadRecord } from "../src/evidence/index";
import type {
  Facts,
  ForkRuns,
  GithubLists,
  RepoFact,
  SyncRange,
  SyncRangeRead,
  UpstreamFact,
} from "../src/facts";
import { emptyFacts } from "../src/facts";
import type { SweepReads } from "../src/sweep/index";
import { branchObject, mergeRequestListObject } from "../src/upstream/branch";
import { classifyUpstream } from "../src/upstream/classify";
import { upstreamPlace } from "../src/upstream/index";
import sweep1106 from "./fixtures/upstream-1106.json";
import reads1106 from "./fixtures/upstream-1106-reads.json";
import { ranges1116 } from "./fixtures/upstream-1116-ranges";
import reads1116 from "./fixtures/upstream-1116-reads.json";
import { type PageSection, servicePages, wordLines } from "./service-page";
import { SWEEP_1116_NOW, sweep1116Context, sweep1116Facts, sweep1116Model } from "./sweep-1116";

const NOW = SWEEP_1116_NOW.toISOString();
const KEPT = "2026-11-17T00:20:00.000Z";
const LIST = "merge_requests?state=opened&target_branch=master";
const BRANCH = "repository/branches/master";
const complete = { kind: "complete" as const };
const cut = { kind: "cut" as const, reason: "page limit", read: 1, total: 2 };
const FAILED = { failure: "HTTP 504", retainedFrom: KEPT };
const RETAINED = { retainedFrom: KEPT };
const CUT = { completeness: cut };

interface Entry {
  facts: Facts;
  reads: SweepReads;
  fork: string;
  repo: string;
  upstream: string;
  url: string;
  github: RepoFact;
  runs: ForkRuns;
  queue: UpstreamFact;
}
type PastPr = NonNullable<RepoFact["pastPrs"]>[number];
type Edit = (entry: Entry) => void;
type Sweep = "6 Nov" | "16 Nov";

const basePages = new Map<
  Sweep,
  {
    views: ReturnType<typeof servicePages>["views"];
    homes: ReturnType<typeof servicePages>["homes"];
    readonly place: ReturnType<typeof classifyUpstream>;
  }
>();

function pages(
  sweep: Sweep,
  fork = "search",
  edits: readonly Edit[] = [],
  amend?: Parameters<typeof servicePages>[5],
) {
  if (edits.length === 0 && amend === undefined) {
    const cached = basePages.get(sweep);
    if (cached) {
      if (!cached.views.has(fork)) throw new Error(`The ${sweep} sweep lacks ${fork}`);
      return cached;
    }
  }
  const nov16 = sweep === "16 Nov";
  const facts: Facts = nov16
    ? sweep1116Facts()
    : { ...emptyFacts(), ...(structuredClone(sweep1106) as unknown as Partial<Facts>) };
  const reads = structuredClone(nov16 ? reads1116 : reads1106) as unknown as SweepReads;
  const own = sweep1116Context.fleet.forks.find(({ id }) => id === fork);
  const github = facts.github.data?.repos[own?.repo ?? ""];
  const runs = facts.runs.data?.[own?.repo ?? ""];
  const queue = facts.upstream.data?.[fork];
  if (!own || !github || !runs || !queue) throw new Error(`The ${sweep} sweep lacks ${fork}`);
  const { repo, upstream } = own;
  const url = `https://github.com/${repo}`;
  for (const edit of edits) edit({ facts, reads, fork, repo, upstream, url, github, runs, queue });
  const now = nov16 ? SWEEP_1116_NOW : new Date(facts.sweep?.at ?? NOW);
  const context = { ...sweep1116Context, words: "app" as const, clock: { now: () => now } };
  const { views, homes, lines } = servicePages(facts, reads, now, context, undefined, amend);
  let computedPlace: ReturnType<typeof classifyUpstream> | undefined;
  const result = {
    views,
    homes,
    get place() {
      if (!computedPlace) {
        computedPlace = classifyUpstream({
          model: sweep1116Model(facts),
          facts,
          reads,
          context,
          now,
          lines,
        });
      }
      return computedPlace;
    },
  };
  if (edits.length === 0 && amend === undefined) basePages.set(sweep, result);
  return result;
}
function view(sweep: Sweep, fork: string, ...edits: Edit[]): ServiceView {
  const found = pages(sweep, fork, edits).views.get(fork);
  if (!found) throw new Error(`No page for ${fork}`);
  return found;
}
function page({ sync }: ServiceView) {
  if (!sync) throw new Error("No Upstream tab");
  return sync;
}

/** One record of a source changed; left out with no change. */
const read =
  (
    area: "radar" | "upstream" | "github" | "runs" | "template",
    object: string | RegExp,
    change?: Partial<ReadRecord>,
  ): Edit =>
  ({ reads, upstream, repo }) => {
    const is = (record: ReadRecord) =>
      [upstream, repo, "github"].includes(record.source) &&
      (typeof object === "string" ? record.object === object : object.test(record.object));
    const found = reads[area]?.filter(is) ?? [];
    if (!found.length) throw new Error(`No ${object} read`);
    reads[area] = reads[area]?.flatMap((record) =>
      is(record) ? (change ? [{ ...record, ...change }] : []) : [record],
    );
  };
/** The sweep put the area off, beside the good records of its last read. */
const putOff =
  (area: "github" | "radar" | "upstream" | "runs"): Edit =>
  ({ reads }) => {
    const record = { source: area, object: area, observedAt: NOW, completeness: complete };
    const failure = "Read deferred: insufficient budget";
    reads[area] = [...(reads[area] ?? []), { ...record, failure }];
  };
const COMPARE = /^repository\/compare/;
const list = (change?: Partial<ReadRecord>) => read("radar", LIST, change);
const noList: Edit = ({ facts, fork }) => void delete facts.radar.data?.services[fork];
const queue = (change?: Partial<ReadRecord>) => read("upstream", BRANCH, change);
const noQueue: Edit = ({ facts, fork }) => void delete facts.upstream.data?.[fork];
/** GitLab's compare timed out: the branch was read and no commit was. */
const timedOut: Edit = (entry) => {
  read("upstream", COMPARE, CUT)(entry);
  entry.queue.commits = [];
  delete entry.queue.lag;
};
const runsFailed: Edit = ({ reads, repo }) => {
  const record = { source: repo, object: "fork-runs", observedAt: NOW, completeness: complete };
  reads.runs = [{ ...record, ...FAILED }];
};
const runs = (change?: Partial<ReadRecord>) => read("runs", "fork-runs", change);
const moreIssues: Edit = ({ github }) => {
  github.openIssues = github.issues.length + 5;
};
/** The fork's marker is not at its newest merged sync. */
const markerAt =
  (sha: string): Edit =>
  ({ github }) => {
    if (!github.upstreamSha) throw new Error("No marker");
    github.upstreamSha.sha = sha;
  };

const resetsRead: Edit = ({ facts }) => {
  if (facts.lifecycle.data) facts.lifecycle.data.reset = [];
};
const refreshFailed: Edit = ({ facts }) => {
  const runs = facts.lifecycle.data?.refresh;
  const [last] = runs ?? [];
  if (!runs || !last) throw new Error("No refresh read");
  const at = { createdAt: "2026-11-17T00:10:00Z", updatedAt: "2026-11-17T00:15:00Z" };
  runs.unshift({ ...last, id: 999, conclusion: "failure", ...at });
};

const noEnvironment: Edit = ({ facts }) => {
  facts.lifecycle.error = "HTTP 504";
};
const kept =
  (kind: "refresh" | "reset" | "upgrade"): Edit =>
  ({ facts }) => {
    if (facts.lifecycle.data) facts.lifecycle.data.retainedFrom = { [kind]: KEPT };
  };
const noUpgrades: Edit = ({ facts }) => {
  const data: { upgrade?: unknown } = facts.lifecycle.data ?? {};
  delete data.upgrade;
};
const gate2 = ({ github }: Entry) => {
  const found = github.prs.find(({ head }) => head.startsWith("release/upstream-"));
  if (!found) throw new Error("No integration PR");
  return found;
};
const buildRed: Edit = (entry) => {
  const { checks } = gate2(entry);
  const deploy = checks.find(
    ({ name, conclusion }) => name === "Deploy and Test" && conclusion === "FAILURE",
  );
  if (!deploy) throw new Error("No deploy lane");
  checks.push({ ...deploy, name: "Java Build", id: deploy.id + 1 });
};
const gate2Merged: Edit = (entry) => {
  const { number, title, url, head, base, createdAt } = gate2(entry);
  entry.github.pastPrs = [
    { number, title, url, head, base, createdAt, updatedAt: NOW, mergedAt: NOW },
    ...(entry.github.pastPrs ?? []),
  ];
};
const noRadar: Edit = ({ facts }) => {
  facts.radar.error = "HTTP 504";
};

type Lists = {
  [List in keyof GithubLists]?:
    | "failed"
    | "none"
    | "kept"
    | { total?: number; wholeSince?: string };
};
/** The fork's own lists, each read now unless it says otherwise; a failed one leaves the record kept. */
const lists =
  (each: Lists = {}): Edit =>
  ({ facts, github, repo, reads }) => {
    const made = <T>(name: keyof GithubLists, rows: T[]) => {
      const how = each[name];
      const object = `${repo}@${name}`;
      const read = { source: "github-list", object, observedAt: NOW, completeness: complete };
      const more = how === "failed" || how === "none" ? FAILED : how === "kept" ? RETAINED : {};
      if (how === "none") return { read: { ...read, ...more } };
      const { total = rows.length, ...data } = typeof how === "object" ? how : {};
      return { read: { ...read, ...more }, data: { rows, total, ...data } };
    };
    const own: GithubLists = {
      pullRequests: made("pullRequests", github.prs),
      issues: made("issues", github.issues),
      pastPrs: made("pastPrs", github.pastPrs ?? []),
      closedIssues: made("closedIssues", github.closedIssues ?? []),
    };
    if (facts.github.data) facts.github.data.lists = { [repo]: own };
    const record = { source: "github", object: repo, observedAt: NOW, completeness: complete };
    const lost = Object.values(own).some(({ read }) => "retainedFrom" in read);
    reads.github = [
      ...Object.values(own).map(({ read }) => read),
      ...(lost ? [{ ...record, source: repo, ...FAILED }] : [record]),
    ];
  };
const syncPr = ({ github }: Entry) => {
  const found = github.prs.find(({ base }) => base === "fork_upstream");
  if (!found) throw new Error("No open sync PR");
  return found;
};
/** The open list's own copy of the sync PR, beside the repository's. */
const listed =
  (edit: object): Edit =>
  (entry) => {
    const own = entry.facts.github.data?.lists?.[entry.repo]?.pullRequests.data;
    const pr = syncPr(entry);
    if (own) own.rows = own.rows.map((row) => (row.url === pr.url ? { ...row, ...edit } : row));
  };
const gone: Edit = (entry) => {
  const own = entry.facts.github.data?.lists?.[entry.repo]?.pullRequests.data;
  const pr = syncPr(entry);
  if (own) own.rows = own.rows.filter((row) => row.url !== pr.url);
};
const ended =
  (how: { mergedAt?: string; closedAt?: string }): Edit =>
  (entry) => {
    const { number, title, url, head, base, createdAt } = syncPr(entry);
    const at = how.mergedAt ?? how.closedAt;
    const past = { number, title, url, head, base, createdAt, ...how };
    entry.github.pastPrs = [
      { ...past, ...(at ? { updatedAt: at } : {}) },
      ...(entry.github.pastPrs ?? []),
    ];
  };
const noSyncPr: Edit = ({ github }) => {
  github.prs = github.prs.filter(({ base }) => base !== "fork_upstream");
  github.openPrs = github.prs.length;
};
const parents: Edit = ({ queue }) => {
  queue.commits = queue.commits.map((commit) => ({
    ...commit,
    merge: /^Merge /.test(commit.title),
  }));
};
const past =
  (edit: (rows: NonNullable<RepoFact["pastPrs"]>) => RepoFact["pastPrs"]): Edit =>
  ({ github }) => {
    github.pastPrs = edit(github.pastPrs ?? []) ?? [];
  };
/** A sync merged at a target the queue was not read from. */
const mergedSince: Edit = (entry) => {
  const { github } = entry;
  const merged = {
    ...(github.pastPrs ?? []).find(({ base }) => base === "fork_upstream"),
  } as PastPr;
  github.pastPrs = [
    {
      ...merged,
      number: 900,
      url: `${entry.url}/pull/900`,
      title: "Sync with upstream 1234567",
      mergedAt: "2026-11-17T00:30:00Z",
    },
    ...(github.pastPrs ?? []),
  ];
};
const syncs = (rows: readonly PastPr[]) => rows.filter(({ base }) => base === "fork_upstream");
/** Sync #52 with neither a merge nor a close. */
const endless = (edit: Partial<PastPr> = {}) =>
  past((rows) =>
    rows.map((row) => {
      if (row.number !== 52) return row;
      const { mergedAt: _, closedAt: __, ...open } = row;
      return { ...open, ...edit };
    }),
  );
const padding = (count: number): PastPr[] =>
  Array.from({ length: count }, (_, at) => ({
    ...{
      number: 2000 + at,
      url: `x${at}`,
      head: "x",
      base: "main",
      title: "x",
      createdAt: NOW,
      updatedAt: NOW,
      mergedAt: NOW,
    },
  }));
/** The newest merged sync's own range, unless it is edited. */
const ranged =
  (edit: Partial<SyncRange> = {}): Edit =>
  ({ queue }) => {
    const commit = {
      title: "Fix cursor paging",
      at: "2026-11-09T10:00:00Z",
      url: "https://gitlab.example/c",
    };
    const commits = [
      { ...commit, sha: "c0de01", merge: false },
      { ...commit, sha: "c0de02", title: "Merge branch 'fix'", merge: true },
    ];
    queue.syncRange = { pr: 72, fromSha: "4f474136", toSha: "0b0fde4f", commits, ...edit };
  };
const rangeRecord =
  (change: Partial<ReadRecord>, from = "4f474136", to = "0b0fde4f"): Edit =>
  ({ reads, upstream }) => {
    const object = `projects/${encodeURIComponent(upstream)}/repository/compare?from=${from}&to=${to}`;
    const record = { source: "sync-range", object, observedAt: NOW, completeness: complete };
    reads.upstream = [...(reads.upstream ?? []), { ...record, ...change }];
  };

/** The older syncs' recorded ranges, with one fork's edited by PR; undefined leaves that one out. */
const older =
  (edits: Readonly<Record<number, Partial<SyncRangeRead> | undefined>> = {}): Edit =>
  ({ facts, fork }) => {
    const all = ranges1116();
    all[fork] = (all[fork] ?? []).flatMap((range) =>
      range.pr in edits ? (edits[range.pr] ? [{ ...range, ...edits[range.pr] }] : []) : [range],
    );
    facts.syncRanges = all;
  };
const olderRead = (
  change: Partial<ReadRecord>,
  project = "osdu/platform/system/search-service",
) => ({
  ...{ source: "sync-range", observedAt: NOW, completeness: complete },
  object: `projects/${encodeURIComponent(project)}/repository/compare?from=1017707b&to=4f474136`,
  ...change,
});
const unreadRange = (change: Partial<ReadRecord>): Partial<SyncRangeRead> => ({
  commits: undefined,
  read: olderRead(change),
});
/** Syncs #72 and #56 merged at one time. */
const tied = past((rows) => {
  const at = syncs(rows).find(({ number }) => number === 56)?.mergedAt;
  return rows.map((row) => (row.number === 72 && at ? { ...row, mergedAt: at } : row));
});

const n = ({ n: count, atLeast }: { n: number; atLeast: boolean }) =>
  atLeast && count === 0 ? "?" : `${count}${atLeast ? "+" : ""}`;
function said(row: ServiceRow): string[] {
  const notes = (row.notes ?? []).map(({ text, at }) => text ?? at).join(" · ");
  const status = row.status.map(({ count, word }) => `${n(count)} ${word}`).join(", ");
  const groups = (row.groups ?? [])
    .map(
      ({ id, label, count, items }) =>
        `${label ?? id} ${count ? n(count) : (items[0]?.title ?? "")}`,
    )
    .join(", ");
  const gaps = (row.gaps ?? []).map(({ text }) => `△ ${text}`).join(" ");
  const line = [row.id, row.what, notes, status, groups && `[${groups}]`, gaps]
    .filter(Boolean)
    .join(" | ");
  return [
    line,
    ...(row.fold ?? []).map(
      ({ rows }) => `  ${rows.map(({ id }) => id.replace(/^.*!/, "!")).join(" ")}`,
    ),
  ];
}
const sectionLines = ({ label, count, window, gap, rows, held = [] }: PageSection) => [
  `${label}${count ? ` ${n(count)}` : ""}${window ? ` ${window}` : ""}${gap ? ` △ ${gap}` : ""}`,
  ...rows.flatMap(said).map((line) => `  ${line}`),
  ...held.flatMap((band) => [
    `  ~ ${band.text}${band.at ? ` ${band.at.slice(11, 16)}` : ""}`,
    ...band.rows.flatMap(said).map((line) => `  ~ ${line}`),
  ]),
];
/** The tab as the window prints it: its chips, then the sections asked for. */
function lines(view: ServiceView, labels: readonly string[]): string[] {
  const { chip, sections } = page(view);
  return [
    `${n(chip.blocked)} blocked, ${n(chip.todo)} to do, ${n(chip.queued)} queued`,
    ...sections.filter(({ label }) => labels.includes(label)).flatMap(sectionLines),
  ];
}
type Case = [what: string, fork: string, edits: Edit[], expected: string];
const checks =
  (labels: readonly string[]) => (_: string, fork: string, edits: Edit[], expected: string) => {
    const got = lines(view("16 Nov", fork, ...edits), labels);
    expect(got).toEqual(
      expected
        .trim()
        .split("\n")
        .map((line) => line.replace(/^ {6}/, "")),
    );
  };
const ACTS = ["Blocked", "To do", "Automation", "Upstream queue"];

describe("the sync PR and the queue", () => {
  test.each<Case>([
    [
      "a PR that holds every commit",
      "search",
      [parents],
      `
      1 blocked, 2 to do, 0 queued
      Blocked
        sync-run:search | Sync failed | Sync Upstream · retries | 1 failed | [Queued holds all 10 commits]
      To do
        gate2:search | Upstream Integration to Main 8d9886f6 | carries sync #72 · branch is behind main | 1 to approve | [carries Sync #77]
        gate1:search | 10 commits | brings os-core-common 10.0.1 | 1 to review | [Check in review 2, Arrives 4, Merge commits 4]
    `,
    ],
    [
      "seven held and six outside",
      "crs-conversion",
      [parents],
      `
      1 blocked, 1 to do, 6 queued
      Blocked
        halt:crs-conversion | No filter rule for schemathesis-tests | Sync Upstream · 6 queued | 1 halted | [Queued holds 7 commits, Same rule missing 2, Needs action 2, Arrives 1, Merge commits 3]
      To do
        gate1:crs-conversion | 7 commits | 1 to review | [Check in review 1, Arrives 4, Merge commits 2]
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 13 behind
    `,
    ],
    [
      "seven held and six outside, the queue put off since",
      "crs-conversion",
      [parents, putOff("upstream")],
      `
      1 blocked, 1+ to do, 6+ queued
      Blocked
        halt:crs-conversion | No filter rule for schemathesis-tests | Sync Upstream · 6+ queued | 1 halted | [Queued holds 7 commits, Same rule missing 2+, Needs action 2+, Arrives 1+, Merge commits 3+] | △ crs-conversion's upstream queue
      To do
        gate1:crs-conversion | 7 commits | 1 to review | [Check in review 1, Arrives 4, Merge commits 2]
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 13+ behind | △ crs-conversion's upstream
    `,
    ],
    [
      "seven held and six outside, the filter and diffs put off since",
      "crs-conversion",
      [parents, putOff("radar")],
      `
      1 blocked, 1+ to do, 6 queued
      Blocked
        halt:crs-conversion | No filter rule for schemathesis-tests | Sync Upstream · 6 queued | 1 halted | [Queued holds 7 commits, Merge commits 3, Not read 3] | △ crs-conversion's filter △ crs-conversion's commit diffs
      To do
        gate1:crs-conversion | 7 commits | 1 to review | [Merge commits 2, Not read 5] | △ crs-conversion's filter △ crs-conversion's commit diffs
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 13 behind
    `,
    ],
    [
      "its PR under its own title, parents unknown",
      "workflow",
      [],
      `
      0 blocked, 1 to do, 0 queued
      To do
        gate1:workflow | 18 commits | brings os-core-common 10.0.0 | 1 to review | [Not read 18] | △ workflow's commit parents
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 18 behind | [Queued holds all 18 commits]
    `,
    ],
    [
      "no PR: every commit under Upstream sync",
      "workflow",
      [noSyncPr],
      `
      0 blocked, 1 to do, 18 queued
      To do
        radar:workflow | Upstream changes need a toolchain upgrade | os-core-common 8.5.0 | 1 to upgrade | [Not read 18] | △ workflow's commit parents
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 18 behind
    `,
    ],
    [
      "a target in the queue that ties",
      "search",
      [
        ({ queue }: Entry) => {
          const [a, b] = queue.commits.slice(-2);
          if (a && b) a.at = b.at;
        },
      ],
      `
      1 blocked, 2 to do, 0 queued
      Blocked
        sync-run:search | Sync failed | Sync Upstream · retries | 1 failed | [Queued holds all 10 commits]
      To do
        gate2:search | Upstream Integration to Main 8d9886f6 | carries sync #72 · branch is behind main | 1 to approve | [carries Sync #77]
        gate1:search | 10 commits | brings os-core-common 10.0.1 | 1 to review | [Not read 10] | △ search's commit parents
    `,
    ],
    [
      "a target the queue lacks",
      "search",
      [
        (entry: Entry) => {
          syncPr(entry).title = "Sync with upstream deadbeef";
        },
      ],
      `
      1 blocked, 3 to do, ? queued
      Blocked
        sync-run:search | Sync failed | Sync Upstream · retries | 1 failed | [Queued commits not read, Not read 10] | △ search's commit parents
      To do
        radar:search | Upstream changes need a toolchain upgrade | os-core-common 10.0.0 | 1 to upgrade
        gate2:search | Upstream Integration to Main 8d9886f6 | carries sync #72 · branch is behind main | 1 to approve | [carries Sync #77]
        gate1:search | Sync with upstream deadbeef | commits not read | 1 to review | △ search's sync PR commits
    `,
    ],
    [
      "a newer title than the record's",
      "workflow",
      [lists(), listed({ title: "Sync with upstream 1234567" })],
      `
      0 blocked, 1 to do, ? queued
      To do
        gate1:workflow | Sync with upstream 1234567 | brings os-core-common 10.0.0 · commits not read | 1 to review | △ workflow's sync PR commits
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 18 behind | [Queued commits not read, Not read 18] | △ workflow's commit parents
    `,
    ],
    [
      "open PRs failed, rows held",
      "workflow",
      [lists({ pullRequests: "failed" })],
      `
      ? blocked, ? to do, ? queued
      To do
        ~ Pull requests not read 00:20
        ~ gate1:workflow | Sync with upstream 011d8007 (Updated) | brings os-core-common 10.0.0 · commits not read | 1 to review
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 18 behind | [Queued commits not read, Not read 18] | △ workflow's commit parents
    `,
    ],
    [
      "open PRs retained, no failure",
      "workflow",
      [lists({ pullRequests: "kept" })],
      `
      ? blocked, ? to do, ? queued
      To do
        ~ Pull requests not read 00:20
        ~ gate1:workflow | Sync with upstream 011d8007 (Updated) | brings os-core-common 10.0.0 · commits not read | 1 to review
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 18 behind | [Queued commits not read, Not read 18] | △ workflow's commit parents
    `,
    ],
    [
      "open PRs failed, none held",
      "workflow",
      [lists({ pullRequests: "none" })],
      `
      ? blocked, ? to do, ? queued
      To do
        ~ Pull requests not read
        ~ gate1:workflow | Sync with upstream 011d8007 (Updated) | brings os-core-common 10.0.0 · commits not read | 1 to review
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 18 behind | [Not read 18] | △ workflow's commit parents
    `,
    ],
    [
      "a cut page without the PR",
      "workflow",
      [lists({ pullRequests: { total: 99 } }), gone],
      `
      ? blocked, ? to do, ? queued
      To do
        ~ Pull requests not read 01:06
        ~ gate1:workflow | Sync with upstream 011d8007 (Updated) | brings os-core-common 10.0.0 · commits not read | 1 to review
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 18 behind | [Not read 18] | △ workflow's commit parents
    `,
    ],
    [
      "a merge over the held open copy",
      "search",
      [ended({ mergedAt: "2026-11-17T00:40:00Z" }), lists({ pullRequests: "failed" })],
      `
      1+ blocked, ? to do, ? queued
      Blocked
        sync-run:search | Sync failed | Sync Upstream · retries | 1 failed | [Not read 10] | △ search's upstream queue △ search's commit parents
      To do
        ~ Pull requests not read 00:20
        ~ gate2:search | Upstream Integration to Main 8d9886f6 | branch is behind main | 1 to approve
    `,
    ],
    [
      "a close newer than the held open copy",
      "workflow",
      [ended({ closedAt: "2026-11-17T00:40:00Z" }), lists({ pullRequests: "failed" })],
      `
      ? blocked, ? to do, ? queued
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 18 behind | [Not read 18] | △ workflow's commit parents
    `,
    ],
    [
      "a reopen after a close",
      "workflow",
      [ended({ closedAt: "2026-11-01T00:00:00Z" }), lists()],
      `
      0 blocked, 1 to do, 0 queued
      To do
        gate1:workflow | 18 commits | brings os-core-common 10.0.0 | 1 to review | [Not read 18] | △ workflow's commit parents
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 18 behind | [Queued holds all 18 commits]
    `,
    ],
    [
      "queue failed, rows held",
      "crs-conversion",
      [queue(FAILED)],
      `
      1 blocked, 1+ to do, ? queued
      Blocked
        halt:crs-conversion | No filter rule for schemathesis-tests | Sync Upstream | 1 halted
      To do
        gate1:crs-conversion | Sync with upstream 13bf47ed | commits not read | 1 to review | △ crs-conversion's sync PR commits
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | ? behind | △ crs-conversion's upstream
        ~ Upstream queue not read 00:20
        ~ upstream:queued:crs-conversion | 13 commits | 13 behind | [Not read 13]
    `,
    ],
    [
      "queue retained, no failure",
      "workflow",
      [queue(RETAINED)],
      `
      0 blocked, 1+ to do, ? queued
      To do
        gate1:workflow | Sync with upstream 011d8007 (Updated) | brings os-core-common 10.0.0 · commits not read | 1 to review | △ workflow's sync PR commits
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | ? behind | △ workflow's upstream
        ~ Upstream queue not read 00:20
        ~ upstream:queued:workflow | 18 commits | 18 behind | [Not read 18]
    `,
    ],
    [
      "queue failed, none held",
      "search",
      [queue(FAILED), noQueue],
      `
      1 blocked, 2+ to do, ? queued
      Blocked
        sync-run:search | Sync failed | Sync Upstream · retries | 1 failed
      To do
        gate2:search | Upstream Integration to Main 8d9886f6 | carries sync #72 · branch is behind main | 1 to approve | [carries Sync #77]
        gate1:search | Sync with upstream 491fc060 (Updated) | commits not read | 1 to review | △ search's sync PR commits
        ~ Upstream not read 00:20
        ~ radar:search | Upstream changes need a toolchain upgrade | os-core-common 10.0.0 | 1 to upgrade
      Upstream queue △ search's upstream queue
    `,
    ],
    [
      "queue never read",
      "workflow",
      [queue(), noQueue],
      `
      0 blocked, 1+ to do, ? queued
      To do
        gate1:workflow | Sync with upstream 011d8007 (Updated) | commits not read | 1 to review | △ workflow's sync PR commits
        ~ Upstream not read 00:38
        ~ radar:workflow | Upstream changes need a toolchain upgrade | os-core-common 8.5.0 | 1 to upgrade
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | ? behind | △ workflow's upstream
      Upstream queue △ workflow's upstream queue
    `,
    ],
    [
      "a compare that timed out",
      "workflow",
      [timedOut],
      `
      0 blocked, 2+ to do, ? queued
      To do
        radar:workflow | Upstream changes need a toolchain upgrade | os-core-common 8.5.0 | 1 to upgrade | [Queued commits not read] | △ workflow's upstream queue
        gate1:workflow | Sync with upstream 011d8007 (Updated) | commits not read | 1 to review | △ workflow's sync PR commits
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | ? behind | △ workflow's upstream
    `,
    ],
    [
      "a compare that timed out under a halt",
      "crs-conversion",
      [timedOut],
      `
      1 blocked, 1+ to do, ? queued
      Blocked
        halt:crs-conversion | No filter rule for schemathesis-tests | Sync Upstream | 1 halted | [Queued commits not read] | △ crs-conversion's upstream queue
      To do
        gate1:crs-conversion | Sync with upstream 13bf47ed | commits not read | 1 to review | △ crs-conversion's sync PR commits
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | ? behind | △ crs-conversion's upstream
    `,
    ],
    [
      "nothing queued",
      "partition",
      [],
      `
      0 blocked, 1 to do, 0 queued
      To do
        lane-deploy:partition | Lane deploy failed | 1 failed
      Automation
        gate2:partition | Upstream Integration to Main 2677230c | Deploy and Test | 1 running
        automation:lane:partition:2026-11-17T01:01:37Z:44d2d641fb801de10ea49841e61f68871c8950cb:59 | Deployment | release/upstream-20261117-002022 | 1 running | △ the environment's resets
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 0 behind
    `,
    ],
    [
      "a commit the merged range holds",
      "workflow",
      [
        noSyncPr,
        (entry: Entry) => {
          const { queue, github } = entry;
          const [first, second, third] = queue.commits;
          if (!first || !second || !third || !queue.synced) throw new Error("No commits");
          const merged = {
            ...(github.pastPrs ?? []).find(({ base }) => base === "fork_upstream"),
          } as PastPr;
          github.pastPrs = [
            {
              ...merged,
              number: 900,
              url: `${entry.url}/pull/900`,
              title: `Sync with upstream ${third.sha.slice(0, 8)}`,
              mergedAt: "2026-11-17T00:30:00Z",
            },
            ...(github.pastPrs ?? []),
          ];
          queue.syncRange = {
            pr: 900,
            fromSha: queue.synced.slice(0, 8),
            toSha: third.sha.slice(0, 8),
            commits: [first, second, third],
          };
        },
      ],
      `
      0 blocked, 1 to do, 15 queued
      To do
        radar:workflow | Upstream changes need a toolchain upgrade | os-core-common 8.5.0 | 1 to upgrade | [Not read 15] | △ workflow's commit parents
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 15 behind
    `,
    ],
    [
      "a merged sync the queue was not read after",
      "workflow",
      [noSyncPr, mergedSince],
      `
      0 blocked, 1 to do, ? queued
      To do
        radar:workflow | Upstream changes need a toolchain upgrade | os-core-common 8.5.0 | 1 to upgrade | [Not read 18] | △ workflow's upstream queue △ workflow's commit parents
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | ? behind | △ workflow's upstream
    `,
    ],
    [
      "a merged sync the queue was not read after, beside an open sync PR",
      "workflow",
      [mergedSince],
      `
      0 blocked, 1 to do, ? queued
      To do
        gate1:workflow | Sync with upstream 011d8007 (Updated) | brings os-core-common 10.0.0 · commits not read | 1 to review | △ workflow's sync PR commits
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | ? behind | [Queued commits not read, Not read 18] | △ workflow's upstream △ workflow's upstream queue △ workflow's commit parents
    `,
    ],
    [
      "the open sync PR under another head",
      "workflow",
      [lists(), listed({ headSha: "f00d" })],
      `
      0 blocked, 1 to do, ? queued
      To do
        gate1:workflow | Sync with upstream 011d8007 (Updated) | brings os-core-common 10.0.0 · commits not read | 1 to review | △ workflow's sync PR commits
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 18 behind | [Queued commits not read, Not read 18] | △ workflow's commit parents
    `,
    ],
    [
      "an issue list that may hold more",
      "search",
      [lists({ issues: { total: 200 } })],
      `
      1+ blocked, 2+ to do, 0 queued
      Blocked
        sync-run:search | Sync failed | Sync Upstream · retries | 1 failed | [Queued holds all 10 commits]
      To do
        gate2:search | Upstream Integration to Main 8d9886f6 | carries sync #72 · branch is behind main | 1 to approve | [carries Sync #77]
        gate1:search | 10 commits | brings os-core-common 10.0.1 | 1 to review | [Not read 10] | △ search's commit parents
    `,
    ],
    [
      "runs failed, the PRs fresh",
      "search",
      [runsFailed],
      `
      ? blocked, 2+ to do, 0 queued
      Blocked
        ~ Runs not read 00:20
        ~ sync-run:search | Sync failed | Sync Upstream · retries | 1 failed
      To do
        gate2:search | Upstream Integration to Main 8d9886f6 | carries sync #72 · branch is behind main | 1 to approve | [carries Sync #77]
        gate1:search | 10 commits | brings os-core-common 10.0.1 | 1 to review | [Not read 10] | △ search's commit parents
    `,
    ],
    [
      "runs cut, its rows current",
      "search",
      [runs(CUT)],
      `
      1+ blocked, 2+ to do, 0 queued
      Blocked
        sync-run:search | Sync failed | Sync Upstream · retries | 1 failed | [Queued holds all 10 commits]
      To do
        gate2:search | Upstream Integration to Main 8d9886f6 | carries sync #72 · branch is behind main | 1 to approve | [carries Sync #77]
        gate1:search | 10 commits | brings os-core-common 10.0.1 | 1 to review | [Not read 10] | △ search's commit parents
    `,
    ],
    [
      "runs retained, no failure",
      "search",
      [runs(RETAINED)],
      `
      ? blocked, 2+ to do, 0 queued
      Blocked
        ~ Runs not read 00:20
        ~ sync-run:search | Sync failed | Sync Upstream · retries | 1 failed
      To do
        gate2:search | Upstream Integration to Main 8d9886f6 | carries sync #72 · branch is behind main | 1 to approve | [carries Sync #77]
        gate1:search | 10 commits | brings os-core-common 10.0.1 | 1 to review | [Not read 10] | △ search's commit parents
    `,
    ],
    [
      "issues failed, the PRs fresh",
      "crs-conversion",
      [lists({ issues: "failed" })],
      `
      ? blocked, 1+ to do, 6 queued
      Blocked
        ~ Issues not read 00:20
        ~ halt:crs-conversion | No filter rule for schemathesis-tests | Sync Upstream | 1 halted
      To do
        gate1:crs-conversion | 7 commits | 1 to review | [Not read 7] | △ crs-conversion's commit parents
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 6 queued | 13 behind | [Queued holds 7 commits, Not read 6] | △ crs-conversion's commit parents
    `,
    ],
    [
      "a cause diff read in part",
      "search",
      [
        ({ facts }: Entry) => {
          for (const c of facts.radar.data?.services.search?.queued ?? []) c.cut = true;
        },
      ],
      `
      1 blocked, 2+ to do, 0 queued
      Blocked
        sync-run:search | Sync failed | Sync Upstream · retries | 1 failed | [Queued holds all 10 commits]
      To do
        gate2:search | Upstream Integration to Main 8d9886f6 | carries sync #72 · branch is behind main | 1 to approve | [carries Sync #77]
        gate1:search | 10 commits | 1 to review | [Not read 10] | △ search's commit diffs △ search's commit parents
    `,
    ],
  ])("%s", checks(ACTS));
});
test.each([
  ["radar", "upstream radar", "6 Nov", "partition", "radar:partition"],
  ["runs", "runs", "16 Nov", "search", "sync-run:search"],
  ["github", "pull requests", "16 Nov", "search", "gate2:search"],
] as const)(
  "%s put off: Overview keeps its rows and marks the page",
  (area, gap, sweep, fork, id) => {
    const rows = ({ overview }: ServiceView) =>
      overview.sections.map(({ id, held, rows }) => [
        id,
        held,
        rows.map((row) => [row.id, row.held]),
      ]);
    const before = view(sweep, fork);
    const after = view(sweep, fork, putOff(area));
    expect(rows(before).flat(3)).toContain(id);
    expect(rows(after)).toEqual(rows(before));
    expect(after.chips.todo).toEqual({ ...before.chips.todo, atLeast: true });
    expect(before.gaps?.map(({ text }) => text)).not.toContain(gap);
    expect(after.gaps?.map(({ text }) => text)).toContain(gap);
  },
);

test.each([
  [
    "GitHub",
    "github",
    "search",
    ["To review", "To approve", "0", "2", "Stopped"],
    ["To review", "To approve", "?", "2+", "Stopped"],
  ],
  [
    "GitHub",
    "github",
    "crs-catalog",
    ["To review", "0", "0", "5", "9 behind"],
    ["To review", "?", "?", "5+", "9 behind"],
  ],
  [
    "upstream",
    "upstream",
    "crs-catalog",
    ["To review", "0", "0", "5", "9 behind"],
    ["To review", "0", "0", "5", "9+ behind"],
  ],
  [
    "upstream",
    "upstream",
    "legal",
    ["0", "Failing", "0", "0", "0 behind"],
    ["0", "Failing", "0", "0", "0+ behind"],
  ],
] as const)(
  "%s put off: the flow keeps its counts and drops its zeros",
  (_, area, fork, was, is) => {
    const flow = ({ cells }: ServiceView) => {
      const of = (id: string) => cells.find((cell) => cell.id === id);
      return ["sync", "integration", "template", "dependabot", "upstream"].map(
        (id) => of(id)?.value,
      );
    };
    const after = view("16 Nov", fork, putOff(area));
    expect([flow(view("16 Nov", fork)), flow(after)]).toEqual([was, is]);
    const marked = after.cells.filter(({ gap }) => gap === `${fork}'s pull requests`);
    expect(marked.map(({ id }) => id)).toEqual(
      area === "github"
        ? ["sync", "integration", "template", "release", "dependabot", "other"]
        : [],
    );
    for (const { value, tone } of after.cells)
      if (/^(\?|0\+)/.test(value)) expect(tone).toBeUndefined();
  },
);

test("GitHub put off: a queue with no open sync PR keeps its count", () => {
  const none: Edit = ({ github }) => {
    github.prs = github.prs.filter(({ base }) => base !== "fork_upstream");
    github.openPrs = github.prs.length;
  };
  const queued = (...edits: Edit[]) =>
    view("16 Nov", "crs-catalog", none, ...edits).sync?.chip.queued;
  expect(queued()).toEqual({ n: 9, atLeast: false });
  expect(queued(putOff("github"))).toEqual(queued());
});

test("GitHub put off: the tabs count what they hold with + and drop their window", () => {
  const said = ({ work, sync }: ServiceView) => ({
    open: work?.chip.open,
    todo: sync?.chip.todo,
    windows: [work, sync].flatMap((page) =>
      (page?.sections ?? []).flatMap(({ id, window, gap }) =>
        id === "history" || id === "synced" ? [[id, window, gap]] : [],
      ),
    ),
    rows: [work, sync].map((page) =>
      page?.sections.flatMap(({ rows }) => rows.map((row) => row.link?.url ?? row.part)),
    ),
    ranges: sync?.sections.find(({ id }) => id === "synced")?.rows.map(({ what }) => what),
  });
  const before = said(view("16 Nov", "search", lists(), older()));
  const page = view("16 Nov", "search", lists(), older(), putOff("github"));
  const after = said(page);
  expect(page.gaps?.map(({ text }) => text)).toEqual(
    expect.arrayContaining(["pull requests", "issues"]),
  );
  expect(before.ranges).toContain("3 commits");
  expect(before.windows).toEqual([
    ["history", "14d", undefined],
    ["synced", "14d", undefined],
  ]);
  expect(after).toEqual({
    open: { ...before.open, atLeast: true },
    todo: { ...before.todo, atLeast: true },
    windows: [
      ["history", undefined, "search's merged pull requests and closed issues"],
      ["synced", undefined, "search's merged pull requests"],
    ],
    rows: before.rows,
    ranges: before.ranges,
  });
});

describe("a gate red on the environment alone", () => {
  test.each<[what: string, fork: string, edits: Edit[], blocked: string, rows: string[]]>([
    ["refreshes and upgrades read", "legal", [], "0", []],
    ["a refresh that failed", "legal", [refreshFailed], "1", ["gate2:legal"]],
    ["the environment not read", "legal", [noEnvironment], "?", []],
    ["refreshes kept from an older read", "legal", [kept("refresh")], "?", []],
    ["upgrades kept from an older read", "legal", [kept("upgrade")], "?", []],
    ["upgrades never read", "legal", [noUpgrades], "?", []],
    ["resets kept, which hold no gate", "legal", [kept("reset")], "0", []],
    [
      "already Blocked, and the environment not read",
      "legal",
      [refreshFailed, noEnvironment],
      "1",
      ["gate2:legal"],
    ],
    [
      "its build red too, and the environment not read",
      "legal",
      [buildRed, noEnvironment],
      "0",
      [],
    ],
    ["merged since, and the environment not read", "legal", [gate2Merged, noEnvironment], "0", []],
    ["a gate red on more, and the environment not read", "storage", [noEnvironment], "0", []],
    [
      "no red gate, and the environment not read",
      "search",
      [noEnvironment],
      "1",
      ["sync-run:search"],
    ],
    ["GitLab not read", "legal", [list(FAILED), queue(FAILED), noQueue, noRadar], "0", []],
  ])("%s", (_, fork, edits, blocked, rows) => {
    const { chip, sections } = page(view("16 Nov", fork, resetsRead, ...edits));
    expect(n(chip.blocked)).toBe(blocked);
    const own = sections.filter(({ id }) => id === "blocked").flatMap((section) => section.rows);
    expect(own.map(({ id }) => id)).toEqual(rows);
  });
});
describe("a To do row unread resets hide", () => {
  test.each<[what: string, fork: string, edits: Edit[], todo: string]>([
    ["resets read", "legal", [resetsRead], "1"],
    ["resets never read", "legal", [], "?"],
    ["resets kept, the gate drawn", "legal", [resetsRead, kept("reset")], "1"],
    ["resets never read, the gate Blocked", "legal", [refreshFailed], "0"],
    ["resets never read, its build red too", "legal", [buildRed], "1"],
    ["resets never read, merged since", "legal", [gate2Merged], "0"],
    ["resets never read, no red gate", "search", [], "2"],
    ["resets never read, a gate red on more", "storage", [], "1"],
  ])("%s", (_, fork, edits, todo) => {
    expect(n(page(view("16 Nov", fork, ...edits)).chip.todo)).toBe(todo);
  });
});
describe("a fork's runs and issues, each by its own record", () => {
  /** Today's own figures: what its flow and Forks tab draw a fork from. */
  const today = (edits: Edit[]) => {
    const { homes, place } = pages("16 Nov", "search", edits);
    return {
      lines: place.lines,
      homes: [...homes].map(([id, { stations, doors, overview, mark, forks }]) => ({
        ...{ id, stations, doors, overview, sorted: forks ?? mark.kind },
      })),
    };
  };
  test.each<[what: string, edits: Edit[], as: Edit[]]>([
    ["runs cut", [runs(CUT)], []],
    ["runs retained, no failure", [runs(RETAINED)], []],
    ["no record of the runs", [runs()], []],
    ["an issue list short of its own total", [lists({ issues: { total: 200 } })], [lists()]],
  ])("%s: Today is as it was", (_, edits, as) => {
    expect(today(edits)).toEqual(today(as));
  });
  test("runs retained, no failure: the flow holds no run as current", () => {
    const main = ({ cells }: ServiceView) => {
      const { value, gap } = cells.find(({ id }) => id === "main") ?? {};
      return [value, gap];
    };
    expect(main(view("16 Nov", "search"))).toEqual(["Passing", undefined]);
    expect(main(view("16 Nov", "search", runs(CUT)))).toEqual(["Passing", undefined]);
    expect(main(view("16 Nov", "search", runs(RETAINED)))).toEqual(["?", "search's runs"]);
  });
  test("16 Nov: every fork's runs are read", () => {
    for (const own of pages("16 Nov").views.values())
      expect(own.gaps.filter(({ text }) => /runs/.test(text))).toEqual([]);
  });
  test.each<[what: string, edits: Edit[], gap: boolean]>([
    ["the list whole past the repository's total", [lists(), moreIssues], false],
    ["the list short of its own total", [lists({ issues: { total: 200 } })], true],
    ["no list, the repository's total past its rows", [moreIssues], true],
    ["no list, the repository's rows whole", [], false],
  ])("issues: %s", (_, edits, gap) => {
    const { gaps, sync } = view("16 Nov", "search", ...edits);
    expect(gaps.some(({ text }) => text === "issues")).toBe(gap);
    expect(sync?.chip.blocked.atLeast).toBe(gap);
  });
});
describe("Open upstream", () => {
  test.each<Case>([
    [
      "whole: three drafts and four quiet",
      "entitlements",
      [],
      `
      0 blocked, ? to do, 0 queued
      Open upstream
        open:draft | drafts | 3 open
          !974 !960 !923
        open:quiet | no update in 30d | 4 open
          !953 !927 !926 !889
    `,
    ],
    [
      "the readiest first",
      "storage",
      [
        ({ facts }: Entry) => {
          const mrs = facts.radar.data?.services.storage?.mrs ?? [];
          const set = (iid: number, mergeStatus: string) => {
            const mr = mrs.find((m) => m.iid === iid);
            if (mr) mr.mergeStatus = mergeStatus;
          };
          const live = mrs
            .filter(
              (mr) =>
                !mr.draft && SWEEP_1116_NOW.getTime() - Date.parse(mr.updatedAt) < 30 * 86_400_000,
            )
            .map(({ iid }) => iid);
          ["conflict", "mergeable", "not_approved"].forEach((s, i) => {
            const iid = live[i];
            if (iid) set(iid, s);
          });
        },
      ],
      `
      0 blocked, 1 to do, 0 queued
      Open upstream
        mr:osdu/platform/system/storage!1249 | Use SHA-256 for the entitlements group cache key | 1 near merge
        mr:osdu/platform/system/storage!1245 | Check access before downloading record payloads and fix read-path bugs | 1 in review
        mr:osdu/platform/system/storage!1252 | Fix Storage Blocker and High Sonar findings | 1 in conflict, 1 to upgrade
        mr:osdu/platform/system/storage!1227 | Fix legal-tag revival reactivating user-deleted records (Azure) | merge status not read | 1 open | △ storage's merge status
        open:draft | drafts | 7 open
          !1234 !1251 !1231 !1197 !1196 !1168 !1149
        open:quiet | no update in 30d | 5 open
          !1080 !1187 !1173 !1090 !1091
    `,
    ],
    [
      "the list cut",
      "file",
      [list(CUT)],
      `
      0 blocked, 0 to do, 0 queued
      Open upstream 3+ △ file's merge requests
        mr:osdu/platform/system/file!767 | Fix null dataset metadata responses | merge status not read | 1 open, 1 to upgrade | △ file's merge status
        open:draft | drafts | 2+ open
          !762 !736
    `,
    ],
    [
      "the list failed, rows held",
      "file",
      [list(FAILED)],
      `
      0 blocked, 0 to do, 0 queued
      Open upstream
        ~ Merge requests not read 00:20
        ~ mr:osdu/platform/system/file!767 | Fix null dataset metadata responses | merge status not read | 1 open, 1 to upgrade | △ file's merge status
        ~ open:draft | drafts | 2 open
        ~   !762 !736
    `,
    ],
    [
      "the list failed, rows held, on an upstream whose branch is main",
      "file",
      [
        read("upstream", BRANCH, { object: branchObject("main") }),
        list({ ...FAILED, object: mergeRequestListObject("main") }),
      ],
      `
      0 blocked, 0 to do, 0 queued
      Open upstream
        ~ Merge requests not read 00:20
        ~ mr:osdu/platform/system/file!767 | Fix null dataset metadata responses | merge status not read | 1 open, 1 to upgrade | △ file's merge status
        ~ open:draft | drafts | 2 open
        ~   !762 !736
    `,
    ],
    [
      "the list retained, no failure",
      "file",
      [list(RETAINED)],
      `
      0 blocked, 0 to do, 0 queued
      Open upstream
        ~ Merge requests not read 00:20
        ~ mr:osdu/platform/system/file!767 | Fix null dataset metadata responses | merge status not read | 1 open, 1 to upgrade | △ file's merge status
        ~ open:draft | drafts | 2 open
        ~   !762 !736
    `,
    ],
    [
      "the list failed, none held",
      "file",
      [list(FAILED), noList],
      `
      0 blocked, 0 to do, 0 queued
      Open upstream △ file's merge requests
    `,
    ],
    [
      "the list never read",
      "file",
      [list(), noList],
      `
      0 blocked, 0 to do, 0 queued
      Open upstream △ file's merge requests
    `,
    ],
    [
      "the filter not read",
      "file",
      [read("radar", ".github/upstream-filter.yml", FAILED)],
      `
      0 blocked, 0 to do, 0 queued
      Open upstream
        mr:osdu/platform/system/file!767 | Fix null dataset metadata responses | merge status not read · effect not read | 1 open | △ file's merge status △ file's filter
        open:draft | drafts | 2 open
          !762 !736
    `,
    ],
    [
      "one diff not read",
      "file",
      [read("radar", /^merge_requests\/767\/diffs/, FAILED)],
      `
      0 blocked, 0 to do, 0 queued
      Open upstream
        mr:osdu/platform/system/file!767 | Fix null dataset metadata responses | merge status not read · effect not read | 1 open | △ file's merge status △ file's merge request diffs
        open:draft | drafts | 2 open
          !762 !736
    `,
    ],
    [
      "the queue failed",
      "file",
      [queue(FAILED)],
      `
      0 blocked, ? to do, ? queued
      Open upstream
        mr:osdu/platform/system/file!767 | Fix null dataset metadata responses | merge status not read | 1 open, 1 to upgrade | △ file's merge status
        open:draft | drafts | 2 open
          !762 !736
    `,
    ],
  ])("%s", checks(["Open upstream"]));
});
describe("Status says one thing on Upstream", () => {
  const said = (fork: string, label: string, ...edits: Edit[]) => on("16 Nov", fork, label, edits);
  const on = (sweep: Sweep, fork: string, label: string, edits: Edit[] = []) =>
    wordLines(page(view(sweep, fork, ...edits)).sections.filter((own) => own.label === label))
      .slice(1)
      .map((line) => line.trim().replace(/^(~?\w+):.*?( \| )/, "$1$2"));
  const statuses =
    (...status: string[]): Edit =>
    ({ facts, fork }) => {
      const live = (facts.radar.data?.services[fork]?.mrs ?? []).filter(
        (mr) => !mr.draft && SWEEP_1116_NOW.getTime() - Date.parse(mr.updatedAt) < 30 * 86_400_000,
      );
      for (const [at, mergeStatus] of status.entries())
        Object.assign(live[at] ?? {}, { mergeStatus });
    };
  test("a merge request its readiness, then what it would do, in grey; a fold its number", () => {
    expect(
      said("storage", "Open upstream", statuses("conflict", "mergeable", "not_approved")).filter(
        (line) => !/^mr \| 1/.test(line),
      ),
    ).toEqual([
      "mr | Near merge",
      "mr | In review",
      "mr | In conflict, To upgrade",
      "mr | Open | merge status not read | △ storage's merge status",
      "open | 7 open",
      "open | 5 open",
    ]);
  });
  test("a merge request kept from an older read, in grey", () => {
    expect(said("file", "Open upstream", list(FAILED))).toEqual([
      "~mr | Open, To upgrade | merge status not read | △ file's merge status",
      "~open | 2 open",
      "~mr | 1 open, 1 dropped | dropped",
      "~mr | 1 open",
    ]);
  });
  test("a sync none, and one kept from an older read its number", () => {
    expect(said("search", "Synced")).toEqual([
      "synced | Synced",
      "synced | Synced",
      "synced | Synced",
    ]);
    expect(said("search", "Synced", lists({ pastPrs: "failed" }))).toEqual([
      "~synced | 1 synced | △ search's sync history",
      "~synced | 1 synced | △ search's sync history",
      "~synced | 1 synced | △ search's sync history",
    ]);
  });
  test.each<[string, Sweep, string, Edit[], string]>([
    ["a rule keeps its To", "6 Nov", "partition", [], "radar | To rule (line)"],
    ["an upgrade keeps its To", "16 Nov", "workflow", [noSyncPr], "radar | To upgrade (line)"],
    ["a sync PR says what Today asks", "16 Nov", "crs-conversion", [], "gate1 | Review (line)"],
  ])("To do: %s", (_, sweep, fork, edits, expected) => {
    expect(on(sweep, fork, "To do", edits)[0]?.split(" | ").slice(0, 2).join(" | ")).toBe(expected);
  });
  test("a sync PR no Today row holds its gate", () => {
    const another: Edit = (entry) => {
      const pr = { ...syncPr(entry), number: 999, url: `${entry.url}/pull/999`, checks: [] };
      entry.github.prs.push({ ...pr, mergeState: "BEHIND" });
      entry.github.openPrs = entry.github.prs.length;
    };
    expect(said("crs-conversion", "Automation", another)[0]).toMatch(/^pulls \| Update branch/);
  });
  test("the scheduled sync: Latest at none, a number behind", () => {
    expect(said("crs-conversion", "Automation")).toEqual(["automation | 13 behind"]);
    expect(said("file", "Automation")).toEqual(["automation | ✓ Latest (ok)"]);
    expect(said("file", "Automation", putOff("upstream"))).toEqual([
      "automation | 0+ behind | △ file's upstream | △ file's upstream queue",
    ]);
  });
});
describe("Synced", () => {
  test.each<Case>([
    [
      "no range asked for",
      "search",
      [],
      `
      1 blocked, 2 to do, 0 queued
      Synced 14d
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "the newest's range",
      "search",
      [ranged()],
      `
      1 blocked, 2 to do, 0 queued
      Synced 14d
        synced:72 | 2 commits | Fix cursor paging | 1 synced | [Commits between sync targets 1, Merge commits 1]
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "the newest's range cut",
      "search",
      [ranged(), rangeRecord(CUT)],
      `
      1 blocked, 2 to do, 0 queued
      Synced 14d
        synced:72 | range not read | 1 synced | [range cut] | △ search's sync range, cut
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "the newest's range failed",
      "search",
      [rangeRecord({ failure: "HTTP 504" })],
      `
      1 blocked, 2 to do, 0 queued
      Synced 14d
        synced:72 | range not read | 1 synced | [range failed] | △ search's sync range, failed
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
    ...(
      [
        ["the newest's range held", "2 to do, 0", rangeRecord(FAILED)],
        ["the newest's range retained, no failure", "2 to do, 0", rangeRecord(RETAINED)],
        ["the newest's range kept with its fork's failed read", "2+ to do, ?", queue(FAILED)],
      ] as const
    ).map(
      ([what, chips, edit]): Case => [
        what,
        "search",
        [ranged(), edit],
        `
      1 blocked, ${chips} queued
      Synced 14d
        synced:72 | 2 commits | Fix cursor paging | 1 synced | [Commits between sync targets 1, Merge commits 1] | △ search's sync range, held
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
      ],
    ),
    ...(
      [
        ["its fork's branch failed, no range kept", "2+", [queue(FAILED)], true],
        [
          "its fork's compare failed, no range kept",
          "2+",
          [read("upstream", COMPARE, FAILED)],
          true,
        ],
        ["its fork's branch retained, no failure, no range kept", "2+", [queue(RETAINED)], false],
        [
          "its fork's branch failed, a marker past the newest sync",
          "2+",
          [queue(FAILED), markerAt("deadbeef")],
          false,
        ],
        [
          "its fork's branch failed, the marker at an older sync",
          "2+",
          [queue(FAILED), markerAt("4f474136")],
          false,
        ],
      ] as const
    ).map(
      ([what, todo, edits, failed]): Case => [
        what,
        "search",
        [...edits],
        `
      1 blocked, ${todo} to do, ? queued
      Synced 14d
        synced:72 | range not read | 1 synced | ${failed ? "[range failed] | △ search's sync range, failed" : "[range not asked for]"}
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
      ],
    ),
    [
      "a range of another key",
      "search",
      [ranged({ fromSha: "deadbeef" })],
      `
      1 blocked, 2 to do, 0 queued
      Synced 14d
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "a range to another target",
      "search",
      [ranged({ toSha: "deadbeef" })],
      `
      1 blocked, 2 to do, 0 queued
      Synced 14d
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "a range from a sync past the bound",
      "search",
      [
        ranged(),
        past((rows) => [...syncs(rows), ...padding(100)]),
        lists({ pastPrs: { wholeSince: "2026-11-08T00:00:00Z" } }),
      ],
      `
      1 blocked, 2 to do, 0 queued
      Synced 3+ 9d △ search's older merged pull requests
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "a past sync with no end",
      "search",
      [endless()],
      `
      1 blocked, 2 to do, 0 queued
      Synced 2+ △ search's older merged pull requests
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "a past sync with no end, last updated before the window",
      "search",
      [endless({ updatedAt: "2026-10-01T00:00:00Z" })],
      `
      1 blocked, 2 to do, 0 queued
      Synced 14d
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "a past sync with no end inside a bound",
      "search",
      [endless(), lists({ pastPrs: { wholeSince: "2026-11-09T00:00:00Z" } })],
      `
      1 blocked, 2 to do, 0 queued
      Synced 2+ 8d △ search's older merged pull requests
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "an explicit bound on a page that is not full",
      "search",
      [lists({ pastPrs: { wholeSince: "2026-11-09T00:00:00Z" } })],
      `
      1 blocked, 2 to do, 0 queued
      Synced 3+ 8d △ search's older merged pull requests
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "a range kept for an older sync",
      "search",
      [ranged({ pr: 56, fromSha: "1017707b", toSha: "4f474136" })],
      `
      1 blocked, 2 to do, 0 queued
      Synced 14d
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | 2 commits | Fix cursor paging | 1 synced | [Commits between sync targets 1, Merge commits 1]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
    ...(
      [
        [
          "older ranges read",
          [older()],
          "3 commits | chore: update NOTICE from fossa-check-notice | 1 synced | [Commits between sync targets 2, Merge commits 1]",
        ],
        [
          "an older range failed",
          [older({ 56: unreadRange({ failure: "HTTP 504" }) })],
          "range not read | 1 synced | [range failed] | △ search's sync range, failed",
        ],
        [
          "an older range cut",
          [older({ 56: unreadRange(CUT) })],
          "range not read | 1 synced | [range cut] | △ search's sync range, cut",
        ],
        [
          "an older range put off",
          [older({ 56: undefined })],
          "range not read | 1 synced | [range not asked for]",
        ],
        [
          "an older range of another PR",
          [older({ 56: { pr: 57 } })],
          "range not read | 1 synced | [range not asked for]",
        ],
        [
          "an older range from another sync",
          [older({ 56: { fromSha: "c0fefe00" } })],
          "range not read | 1 synced | [range not asked for]",
        ],
        [
          "an older range to another sync",
          [older({ 56: { toSha: "c0fefe00" } })],
          "range not read | 1 synced | [range not asked for]",
        ],
        [
          "an older range of the fork's former project",
          [older({ 56: { read: olderRead({}, "osdu/former") } })],
          "range not read | 1 synced | [range not asked for]",
        ],
        [
          "an older range without its read",
          [older({ 56: { read: undefined } })],
          "range not read | 1 synced | [range not asked for]",
        ],
        [
          "an older range read since it failed as the newest",
          [older(), rangeRecord({ failure: "HTTP 504" }, "1017707b", "4f474136")],
          "3 commits | chore: update NOTICE from fossa-check-notice | 1 synced | [Commits between sync targets 2, Merge commits 1]",
        ],
        [
          "an older range after a failed branch read",
          [older(), queue(FAILED)],
          "3 commits | chore: update NOTICE from fossa-check-notice | 1 synced | [Commits between sync targets 2, Merge commits 1]",
        ],
      ] as const
    ).map(
      ([what, edits, row]): Case => [
        what,
        "search",
        [...edits],
        `
      1 blocked, ${what.endsWith("branch read") ? "2+ to do, ?" : "2 to do, 0"} queued
      Synced 14d
        synced:72 | ${what.endsWith("branch read") ? "range not read | 1 synced | [range failed] | △ search's sync range, failed" : "range not read | 1 synced | [range not asked for]"}
        synced:56 | ${row}
        synced:52 | 0 commits | 1 synced
    `,
      ],
    ),
    [
      "a tie with the sync above an older range",
      "search",
      [older(), tied],
      `
      1 blocked, 2 to do, 0 queued
      Synced 14d
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | 0 commits | 1 synced
    `,
    ],
    [
      "a tie with the sync above the retained range",
      "search",
      [ranged({ pr: 56, fromSha: "1017707b", toSha: "4f474136" }), tied],
      `
      1 blocked, 2 to do, 0 queued
      Synced 14d
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | 2 commits | Fix cursor paging | 1 synced | [Commits between sync targets 1, Merge commits 1]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "the newest's range read and an older's not",
      "search",
      [ranged(), older({ 56: undefined })],
      `
      1 blocked, 2 to do, 0 queued
      Synced 14d
        synced:72 | 2 commits | Fix cursor paging | 1 synced | [Commits between sync targets 1, Merge commits 1]
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | 0 commits | 1 synced
    `,
    ],
    [
      "older ranges under a held list",
      "search",
      [older(), lists({ pastPrs: "failed" })],
      `
      1 blocked, 2 to do, 0 queued
      Synced
        ~ Merged pull requests not read 00:20
        ~ synced:72 | range not read | 1 synced | [range not asked for] | △ search's sync history
        ~ synced:56 | 3 commits | chore: update NOTICE from fossa-check-notice | 1 synced | [Commits between sync targets 2, Merge commits 1] | △ search's sync history
        ~ synced:52 | 0 commits | 1 synced | △ search's sync history
    `,
    ],
    [
      "past pull requests failed, rows held",
      "search",
      [ranged(), lists({ pastPrs: "failed" })],
      `
      1 blocked, 2 to do, 0 queued
      Synced
        ~ Merged pull requests not read 00:20
        ~ synced:72 | 2 commits | Fix cursor paging | 1 synced | [Commits between sync targets 1, Merge commits 1] | △ search's sync history
        ~ synced:56 | range not read | 1 synced | [range not asked for] | △ search's sync history
        ~ synced:52 | range not read | 1 synced | [range not asked for] | △ search's sync history
    `,
    ],
    [
      "past pull requests retained, no failure",
      "search",
      [lists({ pastPrs: "kept" })],
      `
      1 blocked, 2 to do, 0 queued
      Synced
        ~ Merged pull requests not read 00:20
        ~ synced:72 | range not read | 1 synced | [range not asked for] | △ search's sync history
        ~ synced:56 | range not read | 1 synced | [range not asked for] | △ search's sync history
        ~ synced:52 | range not read | 1 synced | [range not asked for] | △ search's sync history
    `,
    ],
    [
      "past pull requests failed, none held",
      "search",
      [lists({ pastPrs: "none" })],
      `
      1 blocked, 2 to do, 0 queued
      Synced △ search's merged pull requests
    `,
    ],
    [
      "a bound inside the window",
      "search",
      [
        past((rows) => [...syncs(rows), ...padding(100)]),
        lists({ pastPrs: { wholeSince: "2026-11-09T00:00:00Z" } }),
      ],
      `
      1 blocked, 2 to do, 0 queued
      Synced 3+ 8d △ search's older merged pull requests
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "none merged and the page whole",
      "crs-conversion",
      [],
      `
      1 blocked, 1 to do, 6 queued
    `,
    ],
    [
      "none merged and a page cut inside the window",
      "crs-conversion",
      [past(() => padding(100)), lists({ pastPrs: { wholeSince: "2026-11-15T00:00:00Z" } })],
      `
      1 blocked, 1 to do, 6 queued
      Synced △ crs-conversion's older merged pull requests
    `,
    ],
  ])("%s", checks(["Synced"]));
});
describe("one side not read leaves the other's sections", () => {
  test.each<Case>([
    [
      "GitLab not read",
      "search",
      [list(FAILED), noList, queue(FAILED), noQueue],
      `
      1 blocked, 2+ to do, ? queued
      Blocked
        sync-run:search | Sync failed | Sync Upstream · retries | 1 failed
      To do
        gate2:search | Upstream Integration to Main 8d9886f6 | carries sync #72 · branch is behind main | 1 to approve | [carries Sync #77]
        gate1:search | Sync with upstream 491fc060 (Updated) | commits not read | 1 to review | △ search's sync PR commits
      Upstream queue △ search's upstream queue
      Open upstream △ search's merge requests
      Synced 14d
        synced:72 | range not read | 1 synced | [range failed] | △ search's sync range, failed
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
    [
      "GitHub not read",
      "partition",
      [
        lists({ pullRequests: "none", issues: "none", pastPrs: "none", closedIssues: "none" }),
        runsFailed,
      ],
      `
      ? blocked, ? to do, ? queued
      To do
        ~ Pull requests not read
        ~ lane-deploy:partition | Lane deploy failed | 1 failed
        ~ gate2:partition | Upstream Integration to Main 2677230c | 1 to approve
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 0 behind
      Open upstream
        open:draft | drafts | 3 open
          !837 !839 !821
        open:quiet | no update in 30d | 4 open
          !809 !822 !820 !795
      Synced △ partition's merged pull requests
    `,
    ],
    [
      "merge requests failed, the queue fresh",
      "workflow",
      [list(FAILED)],
      `
      0 blocked, 1 to do, 0 queued
      To do
        gate1:workflow | 18 commits | brings os-core-common 10.0.0 | 1 to review | [Not read 18] | △ workflow's commit parents
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 18 behind | [Queued holds all 18 commits]
      Open upstream
        ~ Merge requests not read 00:20
        ~ open:draft | drafts | 2 open
        ~   !708 !685
        ~ open:quiet | no update in 30d | 4 open
        ~   !683 !666 !700 !662
    `,
    ],
    [
      "merge requests cut, the history failed",
      "storage",
      [list(CUT), lists({ pastPrs: "failed" })],
      `
      0 blocked, 1 to do, 0 queued
      To do
        gate2:storage | Upstream Integration to Main 49a51972 | Validation Summary | 1 failing
      Automation
        automation:sync:2026-11-18T00:00:00.000Z | Sync Upstream | 0 behind
      Open upstream 16+ △ storage's merge requests
        mr:osdu/platform/system/storage!1252 | Fix Storage Blocker and High Sonar findings | merge status not read | 1 open, 1 to upgrade | △ storage's merge status
        mr:osdu/platform/system/storage!1249 | Use SHA-256 for the entitlements group cache key | merge status not read | 1 open | △ storage's merge status
        mr:osdu/platform/system/storage!1245 | Check access before downloading record payloads and fix read-path bugs | merge status not read | 1 open | △ storage's merge status
        mr:osdu/platform/system/storage!1227 | Fix legal-tag revival reactivating user-deleted records (Azure) | merge status not read | 1 open | △ storage's merge status
        open:draft | drafts | 7+ open
          !1234 !1251 !1231 !1197 !1196 !1168 !1149
        open:quiet | no update in 30d | 5+ open
          !1080 !1187 !1173 !1090 !1091
      Synced
        ~ Merged pull requests not read 00:20
        ~ synced:76 | range not read | 1 synced | [range not asked for] | △ storage's sync history
        ~ synced:58 | range not read | 1 synced | [range not asked for] | △ storage's sync history
    `,
    ],
    [
      "open PRs failed, the history fresh",
      "search",
      [lists({ pullRequests: "failed" })],
      `
      1+ blocked, ? to do, ? queued
      Blocked
        sync-run:search | Sync failed | Sync Upstream · retries | 1 failed | [Queued commits not read, Not read 10] | △ search's commit parents
      To do
        ~ Pull requests not read 00:20
        ~ gate2:search | Upstream Integration to Main 8d9886f6 | carries sync #72 · branch is behind main | 1 to approve | [carries Sync #77]
        ~ gate1:search | Sync with upstream 491fc060 (Updated) | brings os-core-common 10.0.1 · commits not read | 1 to review
      Open upstream
        mr:osdu/platform/system/search-service!910 | Use SHA-256 for the entitlements group cache key and check roles on core-plus cache hits | merge status not read | 1 open | △ search's merge status
        mr:osdu/platform/system/search-service!898 | [GONRG-15327] Remove Google Cloud provider and related configurations | merge status not read | 1 open | △ search's merge status
        open:draft | drafts | 5 open
          !904 !888 !870 !829 !821
        open:quiet | no update in 30d | 5 open
          !878 !880 !882 !865 !820
      Synced 14d
        synced:72 | range not read | 1 synced | [range not asked for]
        synced:56 | range not read | 1 synced | [range not asked for]
        synced:52 | range not read | 1 synced | [range not asked for]
    `,
    ],
  ])("%s", checks([...ACTS, "Open upstream", "Synced"]));
});

const every = ({ sections }: ReturnType<typeof page>): ServiceRow[] =>
  sections.flatMap(({ rows, held = [] }) => [...rows, ...held.flatMap((band) => band.rows)]);
const parts = (row: ServiceRow) => [row, ...(row.fold ?? []).flatMap(({ rows }) => rows)];
const acts = ({ sections }: Pick<ReturnType<typeof page>, "sections">) =>
  sections.filter(({ id }) => id === "blocked" || id === "waiting");
const PARTS = new Set(["Needs action", "Check in review", "Arrives", "Dropped", "Merge commits"]);
/** The queued commits a row opens to: the shown ones' ids, and how many with its merge commits. */
const commits = ({ groups = [] }: ServiceRow) => {
  const own = groups.filter(({ label }) => PARTS.has(label ?? ""));
  return {
    ids: own.flatMap(({ items }) => items.map(({ id }) => id)),
    n: own.reduce((sum, { count }) => sum + (count?.n ?? 0), 0),
  };
};

describe("against the place and Overview, by id", () => {
  test.each<[Sweep, number]>([
    ["16 Nov", 87],
    ["6 Nov", 93],
  ])("%s: each open merge request once", (sweep, total) => {
    const { views, place } = pages(sweep);
    const drawn = [...views.values()].flatMap((own) =>
      page(own)
        .sections.filter(({ id }) => id === "open")
        .flatMap(({ rows }) => rows.flatMap(parts))
        .map(({ id }) => id)
        .filter((id) => !id.startsWith("open:")),
    );
    const open = place.members.filter(({ stage }) => stage === "open").map(({ id }) => id);
    expect(drawn).toHaveLength(total);
    expect(drawn.sort()).toEqual(open.sort());
  });
  test("16 Nov: each queued commit once, 53 in sync PRs and 6 outside", () => {
    const all: Edit = ({ facts }) => {
      for (const fact of Object.values(facts.upstream.data ?? {}))
        fact.commits = fact.commits.map((commit) => ({
          ...commit,
          merge: /^Merge /.test(commit.title),
        }));
    };
    const { views, place } = pages("16 Nov", "search", [all]);
    const inPr: Record<string, number> = {};
    const outside: Record<string, number> = {};
    const ids: string[] = [];
    for (const [fork, own] of views)
      for (const row of every(page(own))) {
        const found = commits(row);
        ids.push(...found.ids);
        const into = row.part === "Sync PR" ? inPr : outside;
        if (found.n) into[fork] = (into[fork] ?? 0) + found.n;
      }
    expect(inPr).toEqual({
      search: 10,
      workflow: 18,
      unit: 9,
      "crs-catalog": 9,
      "crs-conversion": 7,
    });
    expect(outside).toEqual({ "crs-conversion": 6 });
    const queued = place.members.filter(({ stage }) => stage === "queued");
    expect(queued).toHaveLength(59);
    expect(ids.sort()).toEqual(
      queued
        .filter(({ merge }) => !merge)
        .map(({ id }) => id)
        .sort(),
    );
  });
  test.each<[Sweep, number, number, number[]]>([
    ["16 Nov", 3, 8, [3, 6]],
    ["6 Nov", 1, 12, [0, 0]],
  ])(
    "%s: Blocked and To do are Overview's rows at the sync's stations",
    (sweep, blocked, todo, proved) => {
      const { views, place } = pages(sweep);
      const stations = new Set<string | undefined>(["upstream", "sync", "integration"]);
      const members = place.lines.flatMap((line) => line.members);
      const own = new Set(
        members.filter(({ station }) => stations.has(station)).map(({ id }) => id),
      );
      const rowsOf = (sections: ReturnType<typeof acts>) =>
        sections.flatMap(({ id, rows }) =>
          rows.map((row) => `${id} ${row.id} ${JSON.stringify([row.status, row.at])}`),
        );
      const counts = { blocked: 0, waiting: 0 };
      for (const view of views.values()) {
        const drawn = acts(page(view));
        const overview = view.overview.sections.map((section) => ({
          ...section,
          rows: section.rows.filter(({ id }) => own.has(id)),
        }));
        expect(rowsOf(drawn)).toEqual(rowsOf(acts({ sections: overview as typeof drawn })));
        for (const { id, rows } of drawn) counts[id as keyof typeof counts] += rows.length;
        const { chip } = page(view);
        expect([chip.blocked.n, chip.todo.n]).toEqual(
          ["blocked", "waiting"].map(
            (id) => drawn.filter((section) => section.id === id).flatMap(({ rows }) => rows).length,
          ),
        );
      }
      expect(counts).toEqual({ blocked, waiting: todo });
      const { queued, synced } = upstreamPlace(place).stages;
      expect(
        (["blocked", "todo"] as const).map((of) => queued.chips[of].n + synced.chips[of].n),
      ).toEqual(proved);
    },
  );
  test("6 Nov: #58 is one fork's on each tab, and no split is proved", () => {
    const { views } = pages("6 Nov");
    for (const fork of ["storage", "indexer", "indexer-queue"]) {
      const rows = every(page(views.get(fork) as ServiceView)).filter(({ link }) =>
        link?.url.endsWith("/pull/58"),
      );
      expect(rows.map(({ link }) => link?.url)).toEqual([
        expect.stringContaining(`osdu-spi-${fork}/pull/58`),
      ]);
    }
    for (const own of views.values())
      for (const row of every(page(own)))
        expect(row.part === "Sync PR" ? commits(row).n : 0).toBe(0);
  });
});

describe("how a merged sync is dated and bounded", () => {
  const FORTNIGHT = SWEEP_1116_NOW.getTime() - 14 * 24 * 60 * 60 * 1000;
  const at = (ms: number) => new Date(ms).toISOString();
  const only = (...merged: string[]): Edit =>
    past((rows) =>
      merged.map((mergedAt, index) => ({
        ...(syncs(rows)[index] as PastPr),
        mergedAt,
        closedAt: mergedAt,
        updatedAt: mergedAt,
      })),
    );
  test.each<[what: string, edits: Edit[], expected: string[]]>([
    [
      "merged exactly 14 days ago",
      [only(at(FORTNIGHT))],
      ["Synced 14d", "synced:72 range not read"],
    ],
    ["merged before that", [only(at(FORTNIGHT - 1))], []],
    [
      "no bound proved",
      [
        past((rows) => [
          ...syncs(rows).slice(0, 1),
          ...padding(100).map(({ updatedAt: _, ...row }) => row),
        ]),
      ],
      ["Synced 1+ △ search's older merged pull requests", "synced:72 range not read"],
    ],
    [
      "merged at one time, the higher number first, neither with a range",
      [only(NOW, NOW), ranged()],
      ["Synced 14d", "synced:72 range not read", "synced:56 range not read"],
    ],
  ])("%s", (_, edits, expected) => {
    const found = page(view("16 Nov", "search", ...edits)).sections.filter(
      ({ id }) => id === "synced",
    );
    const drawn = found.flatMap((section) => [
      ...sectionLines(section).slice(0, 1),
      ...section.rows.map(({ id, what }) => `${id} ${what}`),
    ]);
    expect(drawn).toEqual(expected);
  });
});

test("16 Nov: each older sync prints its own commits, and nothing else on the page moves", () => {
  const main = pages("16 Nov");
  const own = pages("16 Nov", "search", [older()]);
  const recorded = ranges1116();
  const synced = (fork: string, view: ServiceView) =>
    every(page(view))
      .filter(({ id }) => id.startsWith("synced:"))
      .map((row) => ({ fork, row }));
  const rows = [...own.views].flatMap(([fork, view]) => synced(fork, view));
  expect(rows).toHaveLength(22);
  const printed = rows.filter(({ row }) => row.what !== "range not read");
  expect(printed.map(({ fork, row }) => `${fork} ${row.id} ${row.what}`).sort()).toEqual([
    "entitlements synced:126 0 commits",
    "file synced:88 2 commits",
    "file synced:96 5 commits",
    "legal synced:69 21 commits",
    "partition synced:225 8 commits",
    "partition synced:229 0 commits",
    "schema synced:84 22 commits",
    "search synced:52 0 commits",
    "search synced:56 3 commits",
    "storage synced:58 15 commits",
  ]);
  for (const { fork, row } of printed) {
    const range = recorded[fork]?.find(({ pr }) => row.id === `synced:${pr}`);
    const shown = (range?.commits ?? []).filter(({ merge }) => !merge);
    const items = (row.groups ?? []).flatMap((group) => group.items);
    expect(items.map(({ id }) => id).sort()).toEqual(
      shown.map(({ sha }) => `synced:${fork}:${sha}`).sort(),
    );
    expect(row.gaps).toBeUndefined();
  }
  expect(upstreamPlace(own.place)).toEqual(upstreamPlace(main.place));
  expect(own.homes).toEqual(main.homes);
  for (const [fork, { sync, ...rest }] of own.views) {
    const { sync: was, ...before } = main.views.get(fork) as ServiceView;
    expect(rest).toEqual(before);
    expect(sync?.chip).toEqual(was?.chip);
    const others = (one: typeof sync) => one?.sections.filter(({ id }) => id !== "synced");
    expect(others(sync)).toEqual(others(was));
  }
});

describe("an older range reaches the Synced rows alone", () => {
  const queued = (entry: Entry) => entry.queue.commits.slice(0, 3);
  const NEWEST = { pr: 72, fromSha: "4f474136", toSha: "0b0fde4f" };
  const path = `projects/${encodeURIComponent("osdu/platform/system/search-service")}/repository/compare?from=4f474136&to=0b0fde4f`;
  const keeps =
    (edit: (entry: Entry) => Partial<SyncRangeRead>): Edit =>
    (entry) => {
      const read = olderRead({ object: path });
      const own = { ...NEWEST, mergedAt: NOW, read, ...edit(entry) };
      entry.facts.syncRanges = { [entry.fork]: [own, ...(ranges1116()[entry.fork] ?? [])] };
    };
  const based: Edit = (entry) => {
    noSyncPr(entry);
    const base = "4f474136".padEnd(40, "0");
    markerAt(base)(entry);
    entry.queue.synced = base;
    const object = `repository/compare?from=${base}&to=${entry.queue.head?.sha}`;
    read("upstream", COMPARE, { object })(entry);
  };
  test.each<[string, Edit[], Edit]>([
    [
      "a commit of the queue in an older range",
      [],
      (entry) => older({ 56: { commits: queued(entry) } })(entry),
    ],
    [
      "the newest's key kept, over a queue read from its base",
      [based],
      keeps((entry) => ({ commits: queued(entry) })),
    ],
    [
      "the newest's key kept as cut, beside its own range",
      [based, (entry) => ranged({ commits: queued(entry) })(entry)],
      keeps(() => ({ read: olderRead({ object: path, ...CUT }) })),
    ],
  ])("%s", (_what, edits, kept) => {
    const main = pages("16 Nov", "search", edits);
    const own = pages("16 Nov", "search", [...edits, kept]);
    const rest = ({ views }: typeof main) => {
      const { sync, ...others } = views.get("search") as ServiceView;
      return {
        ...others,
        chip: sync?.chip,
        acts: sync?.sections.filter(({ id }) => id !== "synced"),
      };
    };
    expect(rest(own)).toEqual(rest(main));
    expect(own.homes).toEqual(main.homes);
  });
});

describe("what a saved route finds", () => {
  const addressed = (own: ServiceView) =>
    Object.fromEntries(
      every(page(own))
        .flatMap(parts)
        .flatMap(({ id, ids = [] }) => [id, ...ids].map((from) => [from, id])),
    );
  test.each<[fork: string, edits: Edit[], from: string, to: string | undefined]>([
    ["search", [], "sync-run:search", "sync-run:search"],
    ["search", [], "gate1:search", "gate1:search"],
    ["search", [], "upstream:queued:search", "sync-run:search"],
    ["search", [], "upstream:synced:search", "synced:72"],
    ["workflow", [], "upstream:workflow", "automation:sync:2026-11-18T00:00:00.000Z"],
    ["workflow", [], "radar:workflow", undefined],
    ["workflow", [noSyncPr], "radar:workflow", "radar:workflow"],
    ["workflow", [queue(), noQueue], "upstream:workflow", undefined],
    ["workflow", [queue(FAILED)], "upstream:queued:workflow", "upstream:queued:workflow"],
    ["workflow", [queue(FAILED)], "upstream:workflow", "upstream:queued:workflow"],
    [
      "entitlements",
      [],
      "mr:osdu/platform/security-and-compliance/entitlements!923",
      "mr:osdu/platform/security-and-compliance/entitlements!923",
    ],
    ["entitlements", [], "gate1:entitlements", undefined],
  ])("%s: %#", (fork, edits, from, to) => {
    expect(addressed(view("16 Nov", fork, ...edits))[from]).toBe(to);
  });
  test.each([
    ["stack:shared", undefined],
    ["sync-run:search", "sync-run:search"],
  ])("%s, an alias two rows could answer to, finds %s", (shared, to) => {
    const { views } = pages("16 Nov", "search", [], (lines) =>
      lines.map((line) => ({
        ...line,
        members: line.members.map((member) =>
          ["gate1:search", "gate2:search"].includes(member.id)
            ? { ...member, ids: [...member.ids, shared] }
            : member,
        ),
      })),
    );
    const rows = every(page(views.get("search") as ServiceView)).flatMap(parts);
    expect(rows.map(({ id }) => id)).toEqual(
      expect.arrayContaining(["gate1:search", "gate2:search"]),
    );
    expect(
      rows.filter(({ id, ids = [] }) => [id, ...ids].includes(shared)).map(({ id }) => id),
    ).toEqual(to ? [to] : []);
  });
  test("no two rows of a fork answer to one id", () => {
    const uses = new Map<string, number>();
    for (const own of pages("16 Nov").views.values()) {
      uses.clear();
      for (const { id, ids = [] } of every(page(own)).flatMap(parts))
        for (const from of [id, ...ids]) uses.set(from, (uses.get(from) ?? 0) + 1);
      expect([...uses].filter(([, count]) => count > 1)).toEqual([]);
    }
  });
});
