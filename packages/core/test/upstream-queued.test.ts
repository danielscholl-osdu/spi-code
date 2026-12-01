// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { todayLines } from "../src/brief/lines";
import type { ReadRecord } from "../src/evidence/index";
import type { Facts, RunFact } from "../src/facts";
import type { SweepReads } from "../src/sweep/index";
import type { UpstreamCount, UpstreamRow, UpstreamStage } from "../src/upstream/contract";
import { upstreamPlace } from "../src/upstream/index";
import { openRead } from "../src/upstream/source-read";
import {
  SWEEP_1116_NOW,
  sweep1116Context,
  sweep1116Facts,
  sweep1116Items,
  sweep1116Model,
} from "./sweep-1116";

const recorded: SweepReads = JSON.parse(
  readFileSync(new URL("./fixtures/upstream-1116-reads.json", import.meta.url), "utf8"),
);
const NEXT = "2026-11-18T00:00:00.000Z";
const SEARCH_COMPARE =
  "repository/compare?from=0b0fde4f4a1cbbe54c963837afc43200591cbf44&to=491fc060aa3758c1e6a6ef99aeb7d8e23e89baf1";
const FILTER = ".github/upstream-filter.yml";
const FAILED = { failure: "HTTP 502" };
const RETAINED = { retainedFrom: "2026-11-16T12:00:00.000Z" };
const cut = (reason: string) =>
  ({ completeness: { kind: "cut", reason, read: 1, total: 2 } }) as const;

type Area = "github" | "runs" | "upstream" | "radar";
interface Sweep {
  facts: Facts;
  reads: SweepReads;
}

const forkOf = (id: string) => {
  const fork = sweep1116Context.fleet.forks.find((one) => one.id === id);
  if (!fork) throw new Error(`No fork ${id}`);
  return fork;
};
const at1116 = (): Sweep => ({ facts: sweep1116Facts(), reads: structuredClone(recorded) });

function queued({ facts, reads }: Sweep, today = true): UpstreamStage {
  const model = sweep1116Model(facts);
  const items = today ? sweep1116Items(model) : [];
  const lines = todayLines(model, items, SWEEP_1116_NOW, sweep1116Context, { facts, reads });
  return upstreamPlace({
    model,
    facts,
    reads,
    context: sweep1116Context,
    now: SWEEP_1116_NOW,
    lines,
    nextSyncAt: NEXT,
  }).stages.queued;
}

/** Changes the records of one object, which must exist. */
function reading(
  sweep: Sweep,
  area: Area,
  object: string,
  source: string,
  change: Partial<ReadRecord>,
) {
  const found = sweep.reads[area]?.filter(
    (read) => read.object === object && read.source === source,
  );
  if (!found?.length) throw new Error(`No ${area} record of ${object}`);
  for (const record of found) Object.assign(record, change);
}

/** Gives a repository's list its own record. */
function listed({ reads }: Sweep, repo: string, list: "pullRequests" | "issues") {
  reads.github = [
    ...(reads.github ?? []),
    {
      source: "github-list",
      object: `${repo}@${list}`,
      observedAt: "2026-11-17T01:00:00.000Z",
      completeness: { kind: "complete" },
    },
  ];
}

function without({ facts }: Sweep, fork: string, list: "issues" | "prs") {
  const held = facts.github.data?.repos[forkOf(fork).repo];
  if (!held) throw new Error(`No repository of ${fork}`);
  Object.assign(held, list === "prs" ? { prs: [], openPrs: 0 } : { issues: [], openIssues: 0 });
}

/** Every fork at its synced commit, with no pull request, issue or failed run. */
function clean(): Sweep {
  const sweep = at1116();
  const { facts } = sweep;
  for (const { id, repo } of sweep1116Context.fleet.forks) {
    const queue = facts.upstream.data?.[id];
    const github = facts.github.data?.repos[repo];
    const radar = facts.radar.data?.services[id];
    const runs = facts.runs.data?.[repo];
    if (!queue || !github || !radar || !runs) throw new Error(`No facts for ${id}`);
    Object.assign(queue, { synced: queue.head?.sha, lag: 0, commits: [] });
    Object.assign(github, { prs: [], openPrs: 0, issues: [], openIssues: 0 });
    radar.queued = [];
    for (const run of runs.sync) run.conclusion = "success";
  }
  return sweep;
}

const COMMITS = [
  { title: "Fix ACL hash-collision bypass", at: "2026-11-16T19:06:00Z", merge: false, paths: [] },
  { title: "Check access before download", at: "2026-11-16T22:06:00Z", merge: false, paths: [] },
  { title: "Merge branch 'one' into 'master'", at: "2026-11-16T23:06:00Z", merge: true, paths: [] },
  {
    title: "Update AWS provider IAM policy",
    at: "2026-11-16T20:06:00Z",
    merge: false,
    paths: ["provider/storage-aws/pom.xml"],
  },
];

interface Commit {
  title: string;
  at: string;
  merge?: boolean;
  paths: string[];
  hunks?: Record<string, string[]>;
}
const RULE = {
  title: "Add contract tests",
  at: "2026-11-16T22:06:00Z",
  merge: false,
  paths: ["contract-tests/hooks.py"],
};
const action = (title: string, hour: string, paths: string[], line?: string): Commit => ({
  title,
  at: `2026-11-16T${hour}:06:00Z`,
  merge: false,
  paths,
  ...(line ? { hunks: { "pom.xml": [line] } } : {}),
});

/** storage behind by these commits, each with its own diff. */
function behind(commits: Commit[] = COMMITS): Sweep {
  const sweep = clean();
  const { upstream, id } = forkOf("storage");
  const queue = sweep.facts.upstream.data?.[id];
  const radar = sweep.facts.radar.data?.services[id];
  if (!queue?.head || !radar) throw new Error("No storage facts");
  queue.synced = "a".repeat(40);
  queue.lag = commits.length;
  const read = (object: string): ReadRecord => ({
    source: upstream,
    object,
    observedAt: "2026-11-17T01:00:00.000Z",
    completeness: { kind: "complete" },
  });
  queue.commits = commits.map(({ paths: _, hunks: __, ...commit }, n) => ({
    ...commit,
    sha: String(n).repeat(40),
    url: `https://gitlab.example/storage/-/commit/${n}`,
  }));
  radar.queued = queue.commits.map((commit, n) => ({
    ...commit,
    paths: commits[n]?.paths ?? [],
    hunks: commits[n]?.hunks ?? {},
  }));
  const compare = read(`repository/compare?from=${queue.synced}&to=${queue.head.sha}`);
  const diffs = queue.commits.map(({ sha }) => read(`repository/commits/${sha}/diff`));
  sweep.reads = {
    ...sweep.reads,
    upstream: [...(sweep.reads.upstream ?? []), compare],
    radar: [...(sweep.reads.radar ?? []), ...diffs],
  };
  return sweep;
}

const text = ({ n, atLeast }: UpstreamCount) =>
  atLeast && n === 0 ? "?" : `${n}${atLeast ? "+" : ""}`;
const figure = ({ count, word }: { count: UpstreamCount; word: string }) =>
  `${text(count)} ${word}`;
const pairs = (row: UpstreamRow) => row.status.map(figure).join(", ");
const where = ({ where: at }: UpstreamRow) =>
  "fork" in at ? at.fork : "figure" in at ? figure(at.figure) : at.text;
const what = (row: UpstreamRow) => (typeof row.what === "string" ? row.what : figure(row.what));
const marks = (row: UpstreamRow) => row.gaps?.map((gap) => gap.text).join(", ");
const sections = (stage: UpstreamStage, ...ids: string[]) =>
  stage.fork.sections
    .filter(({ id }) => ids.includes(id))
    .flatMap(({ id, rows }) => rows.map((row) => ({ id, row })));
const drawn = (stage: UpstreamStage, ...ids: string[]) =>
  sections(stage, ...ids).map(({ id, row }) => [id, where(row), what(row), pairs(row)].join(" | "));
const cell = ({ cell: { value, sub, tone, gaps }, chips }: UpstreamStage) => ({
  value: figure(value),
  sub: sub.map((part) => ("text" in part ? `${part.text} ${part.at}` : figure(part))).join(" · "),
  tone,
  gaps: gaps.map((gap) => gap.text),
  chips: `${text(chips.blocked)} blocked, ${text(chips.todo)} to do`,
});
const rowOf = (stage: UpstreamStage, fork: string) => {
  const row = sections(stage, "blocked", "waiting", "moving").find(
    ({ row }) => where(row) === fork,
  );
  if (!row) throw new Error(`No row for ${fork}`);
  return row.row;
};

describe("Queued on 16 Nov", () => {
  it("has one row per fork, each Today member with its own id and Status", () => {
    const stage = queued(at1116());
    expect(
      sections(stage, "blocked", "waiting").map(({ id, row }) => [
        id,
        row.id,
        where(row),
        what(row),
        row.detail,
        pairs(row),
        row.link?.label,
        row.deadline?.at,
      ]),
    ).toEqual([
      [
        "blocked",
        "halt:crs-conversion",
        "crs-conversion",
        "13 commits",
        "no filter rule for schemathesis-tests",
        "1 halted, 1 to review",
        "issue #44",
        NEXT,
      ],
      [
        "blocked",
        "sync-run:search",
        "search",
        "10 commits",
        "10 in PR #77 · os-core-common",
        "1 failed, 1 to upgrade",
        "run Sync Upstream",
        undefined,
      ],
      [
        "blocked",
        "sync-run:indexer",
        "indexer",
        "Upstream sync",
        "halt issue #72",
        "1 failed",
        "issue #72",
        undefined,
      ],
      [
        "waiting",
        "gate1:unit",
        "unit",
        "9 commits",
        "os-core-common",
        "1 to upgrade",
        "PR #50",
        undefined,
      ],
      [
        "waiting",
        "gate1:workflow",
        "workflow",
        "18 commits",
        "os-core-common",
        "1 to upgrade",
        "PR #60",
        undefined,
      ],
      [
        "waiting",
        "gate1:crs-catalog",
        "crs-catalog",
        "9 commits",
        "os-core-common",
        "1 to upgrade",
        "PR #54",
        undefined,
      ],
    ]);
    expect(drawn(stage, "moving", "backlog")).toEqual([
      "moving | 7 forks | Upstream sync | 0 behind",
    ]);
    expect(cell(stage)).toEqual({
      value: "3 stopped",
      sub: "59 commits · 5 forks",
      tone: "bad",
      gaps: [],
      chips: "3 blocked, 5 to do",
    });
    expect(rowOf(stage, "search").ids).toEqual([
      "upstream:queued:search",
      "upstream:search",
      "gate1:search",
      "radar:search",
    ]);
    expect(rowOf(stage, "crs-conversion").also?.map(({ label }) => label)).toEqual(["PR #41"]);
  });

  it("gives the last day's runs, the failed ones first and every outcome opened", () => {
    const [history] = sections(queued(at1116()), "history");
    expect(drawn(queued(at1116()), "history")).toEqual([
      "history | 13 forks | Upstream sync | 3 failed, 5 unchanged",
    ]);
    expect(history?.row.split).toBe("3 failed · 1 new · 5 unchanged · 4 unclear");
    expect(
      history?.row.groups?.[0]?.items.map(({ title, detail }) => `${title} ${detail}`),
    ).toEqual([
      "indexer failed",
      "search failed",
      "crs-conversion failed",
      "schema new",
      "partition unchanged",
      "legal unchanged",
      "file unchanged",
      "storage unchanged",
      "indexer-queue unchanged",
      "entitlements unclear",
      "workflow unclear",
      "unit unclear",
      "crs-catalog unclear",
    ]);
  });

  const PRS = `${forkOf("search").repo}@pullRequests`;
  const BOTH = ["sync-run:search", "1 failed, 1 to upgrade"] as const;

  it.each([
    [
      "search's compare failed",
      "upstream",
      SEARCH_COMPARE,
      forkOf("search").upstream,
      FAILED,
      "3 stopped",
      "49+ commits · 4+ forks",
      "3 blocked, 5+ to do",
      ...BOTH,
      "Upstream sync",
      "search's upstream queue",
    ],
    [
      "search's compare kept from an earlier sweep",
      "upstream",
      SEARCH_COMPARE,
      forkOf("search").upstream,
      RETAINED,
      "3 stopped",
      "49+ commits · 4+ forks",
      "3 blocked, 5+ to do",
      ...BOTH,
      "Upstream sync",
      "search's upstream queue",
    ],
    [
      "search's compare cut",
      "upstream",
      SEARCH_COMPARE,
      forkOf("search").upstream,
      cut("page limit"),
      "3 stopped",
      "59+ commits · 5 forks",
      "3 blocked, 5+ to do",
      ...BOTH,
      "10+ commits",
      "search's upstream queue, search's commit parents",
    ],
    [
      "search's runs failed",
      "runs",
      "fork-runs",
      forkOf("search").repo,
      FAILED,
      "2+ stopped",
      "59 commits · 5 forks",
      "2+ blocked, 5 to do",
      "gate1:search",
      "1 to upgrade",
      "10 commits",
      "search's runs, search's commit parents",
    ],
    [
      "search's filter failed",
      "radar",
      FILTER,
      forkOf("search").repo,
      FAILED,
      "3 stopped",
      "59 commits · 5 forks",
      "3 blocked, 5+ to do",
      ...BOTH,
      "10 commits",
      "search's filter, search's commit parents",
    ],
    [
      "search's runs kept from an earlier sweep",
      "runs",
      "fork-runs",
      forkOf("search").repo,
      RETAINED,
      "2+ stopped",
      "59 commits · 5 forks",
      "2+ blocked, 5 to do",
      "gate1:search",
      "1 to upgrade",
      "10 commits",
      "search's runs, search's commit parents",
    ],
    [
      "search's runs cut",
      "runs",
      "fork-runs",
      forkOf("search").repo,
      cut("sync.yml"),
      "3+ stopped",
      "59 commits · 5 forks",
      "3+ blocked, 5 to do",
      ...BOTH,
      "10 commits",
      "search's runs, search's commit parents",
    ],
    [
      "search's pull requests failed",
      "github",
      PRS,
      "github-list",
      FAILED,
      "3+ stopped",
      "59 commits · 5 forks",
      "3+ blocked, 4+ to do",
      "sync-run:search",
      "1 failed",
      "10 commits",
      "search's pull requests, search's commit parents",
    ],
  ] as const)(
    "counts Today's members that were read when %s",
    (_, area, object, source, change, value, sub, chips, id, status, commits, gaps) => {
      const sweep = at1116();
      listed(sweep, forkOf("search").repo, "pullRequests");
      reading(sweep, area, object, source, change);
      const stage = queued(sweep);
      expect(cell(stage)).toMatchObject({ value, sub, chips, tone: "bad" });
      const row = rowOf(stage, "search");
      expect([row.id, pairs(row), what(row), marks(row)]).toEqual([id, status, commits, gaps]);
      expect([row.id, ...(row.ids ?? [])]).toEqual(
        expect.arrayContaining(["sync-run:search", "gate1:search", "radar:search"]),
      );
      expect(drawn(stage, "moving")).toEqual(["moving | 7 forks | Upstream sync | 0 behind"]);
    },
  );

  it("shows two of a fork's three Today words, and names all of them on hover", () => {
    const sweep = at1116();
    without(sweep, "crs-conversion", "issues");
    const stage = queued(sweep);
    const row = rowOf(stage, "crs-conversion");
    expect([pairs(row), row.members, row.split]).toEqual([
      "1 failed, 1 to rule",
      ["sync-run:crs-conversion", "radar:crs-conversion", "gate1:crs-conversion"],
      "1 failed · 1 to rule · 1 to review\n13 not read · oldest 60d",
    ]);
    expect(cell(stage)).toMatchObject({
      value: "3 stopped",
      chips: "3 blocked, 6 to do",
    });
  });

  it.each([
    ["kept from an earlier sweep", RETAINED, "1 running", "work"],
    ["read", {}, "1 to review", "warn"],
  ] as const)("runs beside a pull request that was %s", (_, change, status, tone) => {
    const sweep = at1116();
    const { repo } = forkOf("crs-conversion");
    without(sweep, "crs-conversion", "issues");
    const runs = sweep.facts.runs.data?.[repo];
    const queue = sweep.facts.upstream.data?.["crs-conversion"];
    const [last] = runs?.sync ?? [];
    if (!runs || !last || !queue) throw new Error("No crs-conversion run");
    Object.assign(queue, { synced: queue.head?.sha, lag: 0, commits: [] });
    const radar = sweep.facts.radar.data?.services["crs-conversion"];
    if (radar) radar.queued = [];
    runs.sync = [{ ...last, id: 1, status: "in_progress", conclusion: undefined }];
    listed(sweep, repo, "pullRequests");
    reading(sweep, "github", `${repo}@pullRequests`, "github-list", change);
    const row = rowOf(queued(sweep), "crs-conversion");
    expect([pairs(row), row.tone]).toEqual([status, tone]);
    expect([row.id, ...(row.ids ?? [])]).toContain("gate1:crs-conversion");
  });
});

describe("a fork Today says nothing of", () => {
  const branch = "repository/branches/master";
  const compare = () => {
    const queue = sweep1116Facts().upstream.data?.storage;
    return `repository/compare?from=${"a".repeat(40)}&to=${queue?.head?.sha}`;
  };
  const diff = `repository/commits/${"0".repeat(40)}/diff`;
  const rule = `repository/commits/${"4".repeat(40)}/diff`;
  const { repo, upstream } = forkOf("storage");

  it("is green at zero only when every source was read", () => {
    const stage = queued(clean());
    expect(drawn(stage, "blocked", "waiting", "moving")).toEqual([
      "moving | 13 forks | Upstream sync | 0 behind",
    ]);
    expect(cell(stage)).toEqual({
      value: "0 behind",
      sub: `sync ${NEXT}`,
      tone: "ok",
      gaps: [],
      chips: "0 blocked, 0 to do",
    });
    expect(stage.fork.calm).toBe("clear");
  });

  it.each([
    [
      "its queue failed",
      "upstream",
      branch,
      upstream,
      FAILED,
      "? behind",
      "? behind",
      "storage's upstream queue",
    ],
    [
      "its queue was retained",
      "upstream",
      branch,
      upstream,
      RETAINED,
      "? behind",
      "? behind",
      "storage's upstream queue",
    ],
    [
      "its queue was cut",
      "upstream",
      branch,
      upstream,
      cut("page limit"),
      "? behind",
      "? behind",
      "storage's upstream queue",
    ],
    [
      "GitHub failed",
      "github",
      repo,
      "github",
      FAILED,
      "0 behind",
      "0 behind",
      "storage's pull requests, storage's issues",
    ],
    [
      "its issues were cut",
      "github",
      repo,
      "github",
      cut("issues"),
      "0 behind",
      "0 behind",
      "storage's issues",
    ],
    [
      "its runs failed",
      "runs",
      "fork-runs",
      repo,
      FAILED,
      "0 behind",
      "0 behind",
      "storage's runs",
    ],
    [
      "its runs were cut",
      "runs",
      "fork-runs",
      repo,
      cut("sync.yml"),
      "0 behind",
      "0 behind",
      "storage's runs",
    ],
  ] as const)(
    "is drawn apart and never green at zero when %s",
    (_, area, object, source, change, value, status, gaps) => {
      const sweep = clean();
      reading(sweep, area, object, source, change);
      const stage = queued(sweep);
      expect(drawn(stage, "blocked", "waiting", "moving")).toEqual([
        `moving | storage | Upstream sync | ${status}`,
        "moving | 12 forks | Upstream sync | 0 behind",
      ]);
      expect(marks(rowOf(stage, "storage"))).toBe(gaps);
      expect(cell(stage)).toMatchObject({ value, tone: undefined, gaps: gaps.split(", ") });
      expect(stage.fork.calm).toBe("partial");
    },
  );

  it.each([
    ["everything was read", undefined, "1 waiting", "4 commits", undefined, "4 behind"],
    [
      "its compare failed",
      ["upstream", compare(), upstream, FAILED],
      "? behind",
      "Upstream sync",
      "storage's upstream queue",
      "? behind",
    ],
    [
      "its compare was cut",
      ["upstream", compare(), upstream, cut("page limit")],
      "4+ behind",
      "4+ commits",
      "storage's upstream queue",
      "4+ behind",
    ],
    [
      "its pull requests were cut",
      ["github", repo, "github", cut("pullRequests.nodes")],
      "4 behind",
      "4 commits",
      "storage's pull requests",
      "4 behind",
    ],
    [
      "its issues were cut",
      ["github", repo, "github", cut("issues")],
      "4 behind",
      "4 commits",
      "storage's issues",
      "4 behind",
    ],
    [
      "its older pull requests were cut",
      ["github", repo, "github", cut("pastPrs")],
      "1 waiting",
      "4 commits",
      undefined,
      "4 behind",
    ],
    [
      "its runs failed",
      ["runs", "fork-runs", repo, FAILED],
      "4 behind",
      "4 commits",
      "storage's runs",
      "4 behind",
    ],
    [
      "its filter failed",
      ["radar", FILTER, repo, FAILED],
      "4 behind",
      "4 commits",
      "storage's filter",
      "4 behind",
    ],
    [
      "a commit's diff failed",
      ["radar", diff, upstream, FAILED],
      "4 behind",
      "4 commits",
      "storage's commit diffs",
      "4 behind",
    ],
  ] as const)("reads waiting only when %s", (_, change, status, commits, gaps, value) => {
    const sweep = behind();
    if (change) {
      const [area, object, at, to] = change;
      reading(sweep, area, object, at, to);
    }
    const stage = queued(sweep);
    const row = rowOf(stage, "storage");
    expect([pairs(row), what(row), marks(row), row.at]).toEqual([status, commits, gaps, NEXT]);
    expect(cell(stage)).toMatchObject({ value, tone: undefined });
  });

  it.each([
    [
      "every effect read",
      (_: Sweep) => {},
      "2 arrive · 1 dropped · 1 merge · oldest 6h",
      ["Arrives 2", "Dropped 1", "Merge commits 1"],
    ],
    [
      "a diff failed",
      (sweep: Sweep) => reading(sweep, "radar", diff, upstream, FAILED),
      "1 arrives · 1 dropped · 1 merge · 1 not read · oldest 6h",
      ["Arrives 1+", "Dropped 1+", "Merge commits 1", "Not read 1"],
    ],
    [
      "a diff was cut",
      (sweep: Sweep) => reading(sweep, "radar", diff, upstream, cut("diff")),
      "1 arrives · 1 dropped · 1 merge · 1 not read · oldest 6h",
      ["Arrives 1+", "Dropped 1+", "Merge commits 1", "Not read 1"],
    ],
    [
      "the filter failed",
      (sweep: Sweep) => reading(sweep, "radar", FILTER, repo, FAILED),
      "1 merge · 3 not read · oldest 6h",
      ["Merge commits 1", "Not read 3"],
    ],
    [
      "a commit's parents were not read",
      ({ facts }: Sweep) => {
        delete facts.upstream.data?.storage?.commits[0]?.merge;
      },
      "1 arrives · 1 dropped · 1 merge · 1 not read · oldest 6h",
      ["Arrives 1+", "Dropped 1", "Merge commits 1+", "Not read 1"],
    ],
    [
      "a merge's diff failed",
      (sweep: Sweep) =>
        reading(sweep, "radar", `repository/commits/${"2".repeat(40)}/diff`, upstream, FAILED),
      "2 arrive · 1 dropped · 1 merge · oldest 6h",
      ["Arrives 2", "Dropped 1", "Merge commits 1"],
    ],
  ])("counts each commit once with %s", (_, change, split, groups) => {
    const sweep = behind();
    change(sweep);
    const row = rowOf(queued(sweep), "storage");
    expect(row.split).toBe(split);
    expect(row.groups?.map(({ label, count }) => `${label} ${count && text(count)}`)).toEqual(
      groups,
    );
  });

  it("needs a rule when a commit brings a path no rule covers", () => {
    const stage = queued(behind([...COMMITS, RULE]));
    const row = rowOf(stage, "storage");
    expect([pairs(row), row.detail, row.split]).toEqual([
      "1 to rule",
      "no filter rule for contract-tests",
      "1 needs action · 2 arrive · 1 dropped · 1 merge · oldest 6h",
    ]);
    expect(cell(stage)).toMatchObject({
      value: "1 to rule",
      tone: "warn",
      chips: "0 blocked, 1 to do",
    });
    expect(row.groups?.map(({ label, tone }) => [label, tone])).toEqual([
      ["Same rule missing", undefined],
      ["Needs action", "warn"],
      ["Arrives", undefined],
      ["Dropped", undefined],
      ["Merge commits", undefined],
    ]);
  });

  const others = Object.keys(at1116().facts.radar.data?.filters ?? {}).filter(
    (id) => id !== "storage",
  );
  const ruled = ({ facts }: Sweep, ids: readonly string[]) => {
    for (const id of ids) {
      const filter = facts.radar.data?.filters[id];
      if (!filter) throw new Error(`No filter of ${id}`);
      filter.text = filter.text.replace(/^top_level:\n/m, "$&  contract-tests: keep\n");
    }
  };
  const unfiltered = (sweep: Sweep, ids: readonly string[], change: Partial<ReadRecord>) => {
    for (const id of ids) reading(sweep, "radar", FILTER, forkOf(id).repo, change);
  };
  const line = "no filter rule for contract-tests";

  it.each<[string, string, Commit[], (sweep: Sweep) => void, string, string[]]>([
    [
      "one line for every other fork",
      "Same rule missing",
      [RULE],
      () => {},
      "12",
      [`12 forks | ${line} | ${others.join(", ")}`],
    ],
    [
      "a line each for three forks",
      "Same rule missing",
      [RULE],
      (sweep) => ruled(sweep, others.slice(3)),
      "3",
      others.slice(0, 3).map((id) => `${id} | ${line}`),
    ],
    [
      "one line for four forks",
      "Same rule missing",
      [RULE],
      (sweep) => ruled(sweep, others.slice(4)),
      "4",
      [`4 forks | ${line} | ${others.slice(0, 4).join(", ")}`],
    ],
    [
      "a line for each rule",
      "Same rule missing",
      [RULE, { ...RULE, paths: ["load-tests/a.py"] }],
      (sweep) => ruled(sweep, others.slice(1)),
      "13",
      [`${others[0]} | ${line}`, `12 forks | no filter rule for load-tests | ${others.join(", ")}`],
    ],
    [
      "no fork whose filter failed",
      "Same rule missing",
      [RULE],
      (sweep) => unfiltered(sweep, others.slice(0, 1), FAILED),
      "11+",
      [`11+ forks | ${line} | ${others.slice(1).join(", ")}`],
    ],
    [
      "no fork whose filter was kept from an earlier sweep",
      "Same rule missing",
      [RULE],
      (sweep) => unfiltered(sweep, others.slice(0, 1), RETAINED),
      "11+",
      [`11+ forks | ${line} | ${others.slice(1).join(", ")}`],
    ],
    [
      "only the forks whose filter was read whole",
      "Same rule missing",
      [RULE],
      (sweep) => unfiltered(sweep, others.slice(3), cut("page limit")),
      "3+",
      others.slice(0, 3).map((id) => `${id} | ${line}`),
    ],
    [
      "no group when no other filter was read",
      "Same rule missing",
      [RULE],
      (sweep) => unfiltered(sweep, others, FAILED),
      "",
      [],
    ],
    [
      "no group when its own diff was cut",
      "Same rule missing",
      [RULE],
      (sweep) => reading(sweep, "radar", diff, upstream, cut("diff")),
      "",
      [],
    ],
    [
      "no group when the commit is a merge",
      "Same rule missing",
      [{ ...RULE, merge: true }],
      () => {},
      "",
      [],
    ],
    [
      "the rule of the read diff, beside a cut one",
      "Same rule missing",
      [{ ...RULE, paths: ["load-tests/a.py"] }, RULE],
      (sweep) => reading(sweep, "radar", diff, upstream, cut("diff")),
      "12+",
      [`12 forks | ${line} | ${others.join(", ")}`],
    ],
    [
      "to rule, to upgrade, then to adapt, newest first within each",
      "Needs action",
      [
        action("Adapt", "23", ["storage-core/src/provider/interfaces/A.java"]),
        action("Older upgrade", "20", ["pom.xml"], "+<java.version>25</java.version>"),
        action("Newer upgrade", "22", ["pom.xml"], "+<java.version>25</java.version>"),
        action("Older rule", "19", ["contract-tests/a.py"]),
        action("Newer rule", "21", ["contract-tests/b.py"]),
      ],
      () => {},
      "5",
      [
        "To rule | Newer rule",
        "To rule | Older rule",
        "To upgrade | Newer upgrade",
        "To upgrade | Older upgrade",
        "To adapt | Adapt",
      ],
    ],
  ])("opens to %s", (_, label, commits, change, total, lines) => {
    const sweep = behind(commits);
    change(sweep);
    const group = rowOf(queued(sweep), "storage").groups?.find((one) => one.label === label);
    expect(group?.count ? text(group.count) : "").toBe(total);
    expect(
      (group?.items ?? []).map(({ lead, title, detail }) =>
        [lead, title, ...(detail ? [detail] : [])].join(" | "),
      ),
    ).toEqual(lines);
  });

  it("runs while its sync does, and not when its runs were kept from an earlier sweep", () => {
    const sweep = clean();
    const run = sweep.facts.runs.data?.[forkOf("legal").repo]?.sync[0];
    Object.assign(run ?? {}, { status: "in_progress", conclusion: undefined });
    const stage = queued(sweep);
    expect(drawn(stage, "moving")).toEqual([
      "moving | legal | Upstream sync | 1 running",
      "moving | 12 forks | Upstream sync | 0 behind",
    ]);
    expect(cell(stage)).toMatchObject({ value: "1 running", sub: "0 behind", tone: "work" });

    reading(sweep, "runs", "fork-runs", forkOf("legal").repo, RETAINED);
    expect(drawn(queued(sweep), "moving")[0]).toBe("moving | legal | Upstream sync | 0 behind");
  });

  it.each([
    [
      "a compare failed",
      ["upstream", compare(), upstream, FAILED],
      "1 to review",
      "0 blocked, 1+ to do",
    ],
    [
      "pull requests were cut",
      ["github", repo, "github", cut("pullRequests.nodes")],
      "1+ to review",
      "? blocked, 1+ to do",
    ],
    ["runs failed", ["runs", "fork-runs", repo, FAILED], "1 to review", "? blocked, 1 to do"],
    [
      "issues were cut",
      ["github", repo, "github", cut("issues")],
      "1 to review",
      "? blocked, 1 to do",
    ],
  ] as const)(
    "counts pull requests to review when another fork's %s",
    (_, [area, object, at, to], value, chips) => {
      const sweep = behind();
      const other = forkOf("crs-conversion").repo;
      const held = sweep.facts.github.data?.repos[other];
      const before = sweep1116Facts().github.data?.repos[other];
      const pr = before?.prs.find(({ number }) => number === 41);
      if (!held || !pr) throw new Error("No PR #41");
      Object.assign(held, { prs: [pr], openPrs: 1 });
      reading(sweep, area, object, at, to);
      const stage = queued(sweep);
      expect(cell(stage)).toMatchObject({ value, chips, tone: "warn" });
      expect(marks(rowOf(stage, "storage"))).toBeTruthy();
    },
  );

  it.each([
    ["its filter was kept from an earlier sweep", FILTER, repo, FAILED, "5 behind", "? to do"],
    ["its diff was kept", rule, upstream, RETAINED, "5 behind", "? to do"],
    ["its diff was cut", rule, upstream, cut("diff"), "1 to rule", "1+ to do"],
    ["another commit's diff failed", diff, upstream, FAILED, "1 to rule", "1+ to do"],
  ] as const)("counts Today's rule to add when %s", (_, object, at, change, status, todo) => {
    const sweep = behind([...COMMITS, RULE]);
    reading(sweep, "radar", object, at, change);
    const stage = queued(sweep);
    const row = rowOf(stage, "storage");
    expect([pairs(row), cell(stage).chips]).toEqual([status, `0 blocked, ${todo}`]);
    expect([row.id, ...(row.ids ?? [])]).toContain("radar:storage");
  });

  it.each<[string, Partial<RunFact>, string, boolean]>([
    [
      "leaves the last result beside a run in progress",
      { status: "in_progress" },
      "unchanged",
      false,
    ],
    ["takes the later run of two that ended together", { conclusion: "failure" }, "failed", true],
    [
      "leaves out a run that ended after the window",
      { conclusion: "failure", updatedAt: "2026-11-17T01:06:20Z" },
      "unchanged",
      false,
    ],
  ])("gives one completed run's outcome, link and time: %s", (_, change, outcome, latest) => {
    const sweep = clean();
    const runs = sweep.facts.runs.data?.[forkOf("legal").repo];
    const [last] = runs?.sync ?? [];
    if (!runs || !last) throw new Error("No legal run");
    const run = { ...last, id: last.id + 1, url: "https://github.example/run", ...change };
    runs.sync = latest ? [...runs.sync, run] : [run, ...runs.sync];
    const [history] = sections(queued(sweep), "history");
    const items = history?.row.groups?.[0]?.items ?? [];
    expect([items.length, history && where(history.row)]).toEqual([13, "13 forks"]);
    const item = items.find(({ title }) => title === "legal");
    const { url, updatedAt } = latest ? run : last;
    expect([item?.detail, item?.link?.url, item?.at]).toEqual([outcome, url, updatedAt]);
  });

  it("waits with no time while a cascade is active on the fork", () => {
    const sweep = behind();
    const github = sweep.facts.github.data?.repos[repo];
    const issue = sweep1116Facts().github.data?.repos[repo]?.issues[0];
    if (!github || !issue) throw new Error("No storage issue");
    const labels = ["upstream-sync", "cascade-active"];
    Object.assign(github, {
      issues: [{ ...issue, title: "Upstream Sync", labels }],
      openIssues: 1,
    });
    const row = rowOf(queued(sweep), "storage");
    expect([pairs(row), row.detail, row.at]).toEqual([
      "1 waiting",
      "a cascade is active on the fork",
      undefined,
    ]);
  });

  it("follows core's own state where Today holds no member", () => {
    const stage = queued(at1116(), false);
    expect(drawn(stage, "blocked", "waiting", "moving")).toEqual([
      "blocked | crs-conversion | 13 commits | 1 halted",
      "moving | search | 10 commits | 1 prepared",
      "moving | workflow | 18 commits | 1 prepared",
      "moving | unit | 9 commits | 1 prepared",
      "moving | crs-catalog | 9 commits | 1 prepared",
      "moving | 8 forks | Upstream sync | 0 behind",
    ]);
    expect(cell(stage)).toMatchObject({ value: "1 stopped", chips: "1 blocked, 0 to do" });

    const sweep = at1116();
    reading(sweep, "github", forkOf("search").repo, "github", FAILED);
    expect(pairs(rowOf(queued(sweep, false), "search"))).toBe("10 behind");
  });

  it("shares one row when no queue was read", () => {
    const sweep = clean();
    sweep.reads.upstream = [];
    const stage = queued(sweep);
    expect(drawn(stage, "moving")).toEqual(["moving | 13 forks | Upstream sync | ? behind"]);
    expect(cell(stage)).toMatchObject({ value: "? behind", chips: "0 blocked, ? to do" });
  });
});

describe("open pull requests and issues", () => {
  const { repo } = forkOf("storage");
  const list = (change: Partial<ReadRecord> = {}): ReadRecord => ({
    source: "github-list",
    object: `${repo}@issues`,
    observedAt: "2026-11-17T01:00:00.000Z",
    completeness: { kind: "complete" },
    ...change,
  });
  const whole = { ...list(), source: "github", object: repo };
  const fact = () => {
    const held = clean().facts.github.data?.repos[repo];
    if (!held) throw new Error("No storage repository");
    return held;
  };

  it.each([
    ["the repository's record", [whole], {}, "read"],
    ["no record", [], {}, "not read"],
    ["another repository's record", [{ ...whole, object: "Azure/other" }], {}, "not read"],
    ["the list's failure over the repository's record", [whole, list(FAILED)], {}, "not read"],
    [
      "the list's record over the repository's cut",
      [{ ...whole, ...cut("issues") }, list()],
      {},
      "read",
    ],
    ["a retained list", [whole, list(RETAINED)], {}, "not read"],
    ["a cut list", [whole, list(cut("issues"))], {}, "partial"],
    ["a list that did not come", [whole], { issuesUnread: true }, "not read"],
    ["fewer held than open", [whole], { openIssues: 3 }, "partial"],
  ] as const)("judges %s", (_, records, change, read) => {
    expect(openRead(records, "issues", repo, { ...fact(), ...change })).toBe(read);
  });
  it.each([
    ["its list's own rows over the repository's", [whole, list()], 1, "read"],
    ["its list's own total over the repository's", [whole, list()], 3, "partial"],
    ["rows with no record of their own", [whole], 3, "read"],
  ] as const)("judges %s", (_, records, total, read) => {
    const unread = { ...fact(), ...(records.length > 1 ? { issuesUnread: true as const } : {}) };
    const own = { read: list(), data: { rows: [{}], total } };
    expect(openRead(records, "issues", repo, unread, own)).toBe(read);
  });
});
