// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import type { UpstreamCount, UpstreamPlace, UpstreamRow, UpstreamStage } from "@spi-code/contracts";
import { describe, expect, it } from "vitest";
import { nextSyncAt } from "../src/attention";
import { todayLines } from "../src/brief/lines";
import { upstreamView } from "../src/brief/upstream";
import type { ReadRecord } from "../src/evidence/index";
import type { Facts, RunFact } from "../src/facts";
import { buildModel } from "../src/model/index";
import type { SweepReads } from "../src/sweep/index";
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

function stages(
  { facts, reads }: Sweep,
  today = true,
  now = SWEEP_1116_NOW,
): UpstreamPlace["stages"] {
  const model = sweep1116Model(facts);
  const items = today ? sweep1116Items(model) : [];
  const lines = todayLines(model, items, now, sweep1116Context, { facts, reads });
  return upstreamPlace({
    model,
    facts,
    reads,
    context: sweep1116Context,
    now,
    lines,
    nextSyncAt: nextSyncAt(now),
  }).stages;
}
const queued = (...given: Parameters<typeof stages>): UpstreamStage => stages(...given).queued;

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

/** One fork behind by these commits, each with its own diff. */
function behind(commits: Commit[] = COMMITS, fork = "storage", sweep = clean()): Sweep {
  const { upstream, id } = forkOf(fork);
  const queue = sweep.facts.upstream.data?.[id];
  const radar = sweep.facts.radar.data?.services[id];
  if (!queue?.head || !radar) throw new Error(`No ${fork} facts`);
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
    url: `https://gitlab.example/${fork}/-/commit/${n}`,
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
  [text(count), word].filter(Boolean).join(" ");
const chip = (row: UpstreamRow) => row.status.map(({ word }) => word).join(", ");
const where = ({ where: at }: UpstreamRow) =>
  "fork" in at ? at.fork : "figure" in at ? figure(at.figure) : at.text;
const what = (row: UpstreamRow) => (typeof row.what === "string" ? row.what : figure(row.what));
const marks = (row: UpstreamRow) => row.gaps?.map((gap) => gap.text).join(", ");
const rowsOf = (stage: UpstreamStage) =>
  stage.fork.sections.flatMap(({ label, rows }) => rows.map((row) => ({ label, row })));
/** "To do | search | 6 commits | Review | brings x | PR #1": every row, in order. */
const drawn = (stage: UpstreamStage) =>
  rowsOf(stage).map(({ label, row }) =>
    [label, where(row), what(row), chip(row), row.detail, row.link?.label]
      .filter(Boolean)
      .join(" | "),
  );
const cell = ({ cell: { value, sub, tone, title }, chips }: UpstreamStage) => ({
  value: figure(value),
  sub: sub.map((part) => ("text" in part ? part.text : figure(part))).join(" · "),
  tone,
  title,
  chips: `${text(chips.blocked)} blocked, ${text(chips.todo)} to do`,
});
const rowOf = (stage: UpstreamStage, fork: string) => {
  const found = rowsOf(stage).find(({ row }) => where(row) === fork);
  if (!found) throw new Error(`No row for ${fork}`);
  return found.row;
};
/** The forks each row stands for, so no fork is in two rows or in none. */
const counted = (stage: UpstreamStage) =>
  rowsOf(stage)
    .flatMap(({ row }) => row.card?.lines.map(({ fork }) => fork) ?? [where(row)])
    .sort();
const fleet = sweep1116Context.fleet.forks.map(({ id }) => id).sort();
const sums = ({ cell: { value, sub } }: UpstreamStage) =>
  [value, ...sub.flatMap((part) => ("count" in part ? [part] : []))].reduce(
    (n, { count }) => n + count.n,
    0,
  );

describe("Queued on 16 Nov", () => {
  it("counts every fork once, under the one state that says most", () => {
    const stage = queued(at1116());
    expect(drawn(stage)).toEqual([
      "Blocked | crs-conversion | 13 commits | Halted | no filter rule for schemathesis-tests · PR #41 to review · 6 more queued | issue #44",
      "Blocked | search | 10 commits | Failed | PR #77 to review | run Sync Upstream",
      "Blocked | indexer | Upstream sync | Failed | halt issue #72 | Sync Upstream",
      "To do | unit | 9 commits | Review | brings os-core-common 10.0.0 | PR #50",
      "To do | workflow | 18 commits | Review | brings os-core-common 10.0.0 | PR #60",
      "To do | crs-catalog | 9 commits | Review | brings os-core-common 10.0.0 | PR #54",
      "Next sync | 7 forks | Up to date",
    ]);
    expect(cell(stage)).toEqual({
      value: "3 stopped",
      sub: "3 to do · 7 up to date",
      tone: "bad",
      title: "59 commits on 5 forks",
      chips: "3 blocked, 3 to do",
    });
    expect(counted(stage)).toEqual(fleet);
    expect(sums(stage)).toBe(fleet.length);
  });

  it("keeps Today's ids, deadline and pills on a row that names a second move", () => {
    const stage = queued(at1116());
    const row = rowOf(stage, "crs-conversion");
    expect([row.id, row.deadline?.at]).toEqual(["halt:crs-conversion", NEXT]);
    expect(row.ids).toEqual(
      expect.arrayContaining(["upstream:queued:crs-conversion", "gate1:crs-conversion"]),
    );
    expect(row.also?.map(({ label }) => label)).toEqual(["PR #41", "Sync Upstream"]);
    expect(rowOf(stage, "indexer").also?.map(({ label }) => label)).toEqual(["issue #72"]);
  });

  const search = forkOf("search");
  const PRS = `${search.repo}@pullRequests`;

  it.each([
    [
      "compare failed",
      "upstream",
      SEARCH_COMPARE,
      search.upstream,
      FAILED,
      "3 stopped",
      "Failed",
      "Upstream sync",
    ],
    [
      "compare was cut",
      "upstream",
      SEARCH_COMPARE,
      search.upstream,
      cut("page limit"),
      "3 stopped",
      "Failed",
      "10+ commits",
    ],
    ["runs failed", "runs", "fork-runs", search.repo, FAILED, "2+ stopped", "Review", "10 commits"],
    [
      "runs were kept",
      "runs",
      "fork-runs",
      search.repo,
      RETAINED,
      "2+ stopped",
      "Review",
      "10 commits",
    ],
    [
      "runs were cut",
      "runs",
      "fork-runs",
      search.repo,
      cut("sync.yml"),
      "3 stopped",
      "Failed",
      "10 commits",
    ],
    [
      "pull requests failed",
      "github",
      PRS,
      "github-list",
      FAILED,
      "3 stopped",
      "Failed",
      "10 commits",
    ],
  ] as const)(
    "keeps what search's own sources prove when its %s",
    (_, area, object, source, change, value, state, commits) => {
      const sweep = at1116();
      listed(sweep, search.repo, "pullRequests");
      reading(sweep, area, object, source, change);
      const stage = queued(sweep);
      const row = rowOf(stage, "search");
      expect([cell(stage).value, chip(row), what(row)]).toEqual([value, state, commits]);
      expect(marks(row)).toContain("search's");
      expect([row.id, ...(row.ids ?? [])]).toEqual(
        expect.arrayContaining(["sync-run:search", "gate1:search"]),
      );
      expect([counted(stage), sums(stage)]).toEqual([fleet, fleet.length]);
    },
  );

  it("leads with the most urgent of a fork's three moves and names the rest", () => {
    const sweep = at1116();
    without(sweep, "crs-conversion", "issues");
    const row = rowOf(queued(sweep), "crs-conversion");
    expect([chip(row), row.detail, row.members]).toEqual([
      "Failed",
      "no filter rule for schemathesis-tests · PR #41 to review · 6 more queued",
      ["sync-run:crs-conversion", "radar:crs-conversion", "gate1:crs-conversion"],
    ]);
  });

  it("says what upstream holds past the commits its pull request does", () => {
    const sweep = at1116();
    const { upstream } = forkOf("unit");
    const queue = sweep.facts.upstream.data?.unit;
    const last = queue?.commits.at(-1);
    const radar = sweep.facts.radar.data?.services.unit;
    if (!queue || !last || !radar) throw new Error("No unit queue");
    const more = {
      ...last,
      sha: "f".repeat(40),
      title: "Later",
      at: "2026-11-16T23:00:00Z",
      merge: false,
    };
    queue.commits.push(more);
    queue.lag = queue.commits.length;
    radar.queued.push({ ...more, paths: ["README.md"], hunks: {} });
    const read: ReadRecord = {
      source: upstream,
      object: `repository/commits/${more.sha}/diff`,
      observedAt: "2026-11-17T01:00:00.000Z",
      completeness: { kind: "complete" },
    };
    sweep.reads.radar = [...(sweep.reads.radar ?? []), read];
    expect(rowOf(queued(sweep), "unit").detail).toBe(
      "brings os-core-common 10.0.0 · 1 more queued",
    );
  });

  it.each([
    ["red", "Review", "warn"],
    ["pending", "Checking", "work"],
    ["green", "Open", undefined],
  ] as const)("draws a %s sync pull request Today has no move for", (verdict, state, tone) => {
    const sweep = at1116();
    const pr = sweep.facts.github.data?.repos[forkOf("unit").repo]?.prs.find(
      ({ number }) => number === 50,
    );
    if (!pr) throw new Error("No PR #50");
    const [check] = pr.checks;
    if (!check) throw new Error("PR #50 has no check");
    pr.checks = [
      {
        ...check,
        status: verdict === "pending" ? "IN_PROGRESS" : "COMPLETED",
        conclusion: verdict === "pending" ? "" : "SUCCESS",
      },
    ];
    const row = rowOf(queued(sweep, verdict === "red"), "unit");
    expect([chip(row), row.tone, row.detail, row.link?.label]).toEqual([
      state,
      tone,
      "brings os-core-common 10.0.0",
      "PR #50",
    ]);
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

  it("is green only when every fork is up to date and every source was read", () => {
    const stage = queued(clean());
    expect(drawn(stage)).toEqual(["Next sync | 13 forks | Up to date"]);
    expect(cell(stage)).toEqual({
      value: "13 up to date",
      sub: "no commits waiting",
      tone: "ok",
      title: undefined,
      chips: "0 blocked, 0 to do",
    });
    expect([stage.fork.calm, stage.fork.sections[0]?.at]).toEqual(["clear", NEXT]);
    const [{ row } = { row: undefined }] = rowsOf(stage);
    expect(row?.card?.tone).toBe("ok");
    expect(row?.card?.lines.map(({ fork }) => fork)).toEqual(fleet);
    expect(row?.card?.lines.find(({ fork }) => fork === "file")).toMatchObject({
      run: { kind: "run", label: "Sync Upstream" },
      at: expect.any(String),
    });
  });

  it("dates a fork by its last merged sync pull request and leaves an unheld one blank", () => {
    const sweep = clean();
    const dates = () =>
      (rowsOf(queued(sweep))[0]?.row.card?.lines ?? []).map(({ fork, syncedAt }) => [
        fork,
        syncedAt,
      ]);
    const held = [
      ["crs-catalog", "2026-11-05T15:45:27Z"],
      ["crs-conversion", "2026-10-31T13:22:09Z"],
      ["entitlements", "2026-11-17T00:13:57Z"],
      ["file", "2026-11-16T21:28:20Z"],
      ["indexer", "2026-11-17T00:30:27Z"],
      ["indexer-queue", "2026-11-07T03:14:15Z"],
      ["legal", "2026-11-16T23:20:45Z"],
      ["partition", "2026-11-16T23:19:44Z"],
      ["schema", "2026-11-17T00:16:05Z"],
      ["search", "2026-11-10T01:57:49Z"],
      ["storage", "2026-11-16T22:36:30Z"],
      ["unit", "2026-11-04T20:12:24Z"],
      ["workflow", "2026-10-31T02:37:55Z"],
    ];
    const past = sweep1116Facts().github.data?.repos[forkOf("search").repo]?.pastPrs ?? [];
    expect(past.length).toBeGreaterThan(0);
    const merged = sweep1116Model(sweep.facts).upstream.forks.filter(
      ({ syncMerged }) => syncMerged,
    );
    expect(merged.map(({ service }) => service).sort()).toEqual(held.map(([fork]) => fork));
    expect(dates()).toEqual(held);
    const unit = sweep.facts.github.data?.repos[forkOf("unit").repo];
    if (!unit) throw new Error("No unit");
    unit.pastPrs = [];
    expect(dates()).toEqual(held.map(([fork, at]) => [fork, fork === "unit" ? undefined : at]));
  });

  it.each([
    ["queue failed", "upstream", branch, upstream, FAILED, "upstream queue"],
    ["queue was retained", "upstream", branch, upstream, RETAINED, "upstream queue"],
    ["queue was cut", "upstream", branch, upstream, cut("page limit"), "upstream queue"],
    ["repository failed", "github", repo, "github", FAILED, "pull requests, issues"],
    ["issues were cut", "github", repo, "github", cut("issues"), "issues"],
    ["runs failed", "runs", "fork-runs", repo, FAILED, "runs"],
    ["runs were cut", "runs", "fork-runs", repo, cut("sync.yml"), "runs"],
  ] as const)("is Not read, by name, when its %s", (_, area, object, source, change, unread) => {
    const sweep = clean();
    reading(sweep, area, object, source, change);
    const stage = queued(sweep);
    const run = unread === "runs" && change === FAILED ? "" : " | Sync Upstream";
    expect(drawn(stage)).toEqual([
      `Next sync | storage | Not read | ${unread}${run}`,
      "Next sync | 12 forks | Up to date",
    ]);
    expect(rowOf(stage, "storage").gaps).toHaveLength(unread.split(", ").length);
    expect(cell(stage)).toMatchObject({
      value: "1 not read",
      sub: "12 up to date",
      tone: undefined,
    });
    expect(stage.fork.calm).toBe("partial");
  });

  it("puts two forks that were not read behind one count, each with what was not", () => {
    const sweep = clean();
    reading(sweep, "upstream", branch, upstream, FAILED);
    reading(sweep, "runs", "fork-runs", forkOf("legal").repo, FAILED);
    const stage = queued(sweep);
    expect(drawn(stage)).toEqual([
      "Next sync | 2 forks | Not read",
      "Next sync | 11 forks | Up to date",
    ]);
    const [{ row } = { row: undefined }] = rowsOf(stage);
    expect(row?.card).toMatchObject({
      tone: "warn",
      lines: [
        { fork: "legal", notRead: "runs" },
        { fork: "storage", notRead: "upstream queue", run: { label: "Sync Upstream" } },
      ],
    });
    expect(row?.card?.lines[0]?.run).toBeUndefined();
    expect(row && marks(row)).toBe("legal's runs, storage's upstream queue");
    expect(counted(stage)).toEqual(fleet);
  });

  /** storage's last run before the 17 Nov sync, or one started when asked. */
  const ran = (sweep: Sweep, createdAt = "2026-11-16T00:17:00Z") => {
    const runs = sweep.facts.runs.data?.[repo];
    const [last] = runs?.sync ?? [];
    if (!runs || !last) throw new Error("No storage run");
    runs.sync = [{ ...last, createdAt, updatedAt: createdAt }];
    return sweep;
  };

  const NEWEST = "Check access before download";

  it("arrives when everything the next sync checks was read and a change passes the filter", () => {
    const stage = queued(behind());
    expect(drawn(stage)).toEqual([
      `Next sync | storage | 4 commits | Arriving | ${NEWEST}`,
      "Next sync | 12 forks | Up to date",
    ]);
    const row = rowOf(stage, "storage");
    expect([row.at, row.deadline, row.gaps]).toEqual([undefined, undefined, undefined]);
    expect(cell(stage)).toMatchObject({
      value: "1 arriving",
      sub: "12 up to date",
      title: "4 commits on 1 fork",
      tone: undefined,
    });
  });

  it.each([
    [
      "its compare was cut",
      ["upstream", compare(), upstream, cut("page limit")],
      "4+ commits",
      "upstream queue",
    ],
    [
      "its pull requests were cut",
      ["github", repo, "github", cut("pullRequests.nodes")],
      "4 commits",
      "pull requests",
    ],
    ["its issues were cut", ["github", repo, "github", cut("issues")], "4 commits", "issues"],
    ["its runs failed", ["runs", "fork-runs", repo, FAILED], "4 commits", "runs"],
    ["its filter failed", ["radar", FILTER, repo, FAILED], "4 commits", "filter"],
    ["a commit's diff failed", ["radar", diff, upstream, FAILED], "4 commits", "commit diffs"],
  ] as const)(
    "is only Queued, with its mark, when %s",
    (_, [area, object, at, to], commits, unread) => {
      const sweep = behind();
      reading(sweep, area, object, at, to);
      const stage = queued(sweep);
      const row = rowOf(stage, "storage");
      expect([chip(row), what(row), row.detail, marks(row)]).toEqual([
        "Queued",
        commits,
        NEWEST,
        `storage's ${unread}`,
      ]);
      expect(cell(stage)).toMatchObject({ value: "1 queued", sub: "12 up to date" });
    },
  );

  it("still arrives when only older pull requests were cut", () => {
    const sweep = behind();
    reading(sweep, "github", repo, "github", cut("pastPrs"));
    expect(chip(rowOf(queued(sweep), "storage"))).toBe("Arriving");
  });

  it("says at least how many arrive while a fork that might was not read", () => {
    const sweep = behind();
    reading(sweep, "upstream", branch, forkOf("legal").upstream, FAILED);
    expect(cell(queued(sweep))).toMatchObject({
      value: "1+ arriving",
      sub: "1 not read · 11 up to date",
      chips: "0 blocked, ? to do",
    });
  });

  it("says at least how many arrive while a fork's only commit may be a merge", () => {
    const sweep = behind([{ ...COMMITS[0], merge: undefined } as Commit], "legal", behind());
    expect(cell(queued(sweep))).toMatchObject({
      value: "1+ arriving",
      sub: "1 queued · 11 up to date",
    });
  });

  const DROPPED = COMMITS.filter(({ paths }) => paths.length > 0);
  it.each([
    [
      "a commit whose parents were not read",
      [{ ...COMMITS[0], merge: undefined } as Commit],
      "Queued",
      "Fix ACL hash-collision bypass",
    ],
    [
      "only merges",
      COMMITS.filter(({ merge }) => merge),
      "Queued",
      "Merge branch 'one' into 'master'",
    ],
    ["only what the filter drops", DROPPED, "Queued", "all dropped by the filter"],
    [
      "a drop beside a change that passes",
      [...DROPPED, COMMITS[0] as Commit],
      "Arriving",
      "Fix ACL hash-collision bypass",
    ],
  ])("reads %s", (_, commits, state, detail) => {
    const row = rowOf(queued(behind(commits)), "storage");
    expect([chip(row), row.detail]).toEqual([state, detail]);
  });

  it("holds the time of a sync just due while a fork still arrives, for 90 minutes", () => {
    const heading = (sweep: Sweep, at: string) => {
      const stage = queued(sweep, true, new Date(at));
      return stage.fork.sections.find(({ id }) => id === "next")?.at;
    };
    const DUE = "2026-11-17T00:00:00.000Z";
    expect(heading(ran(behind()), "2026-11-17T00:00:00Z")).toBe(DUE);
    expect(heading(ran(behind()), "2026-11-17T01:29:59Z")).toBe(DUE);
    expect(heading(ran(behind()), "2026-11-17T01:30:00Z")).toBe(NEXT);
    expect(heading(ran(clean()), "2026-11-17T00:10:00Z")).toBe(NEXT);

    expect(heading(ran(behind(), "2026-11-17T00:17:00Z"), "2026-11-17T01:00:00Z")).toBe(NEXT);
  });

  it("gives a deadline the heading's time while the sync is only due", () => {
    const sweep = ran(behind());
    const legal = behind([RULE]);
    for (const area of ["upstream", "radar"] as const) {
      const from = legal.facts[area].data as Record<string, unknown>;
      const to = sweep.facts[area].data as Record<string, unknown>;
      if (area === "upstream") to.legal = { ...(from.storage as object) };
      else
        (to.services as Record<string, object>).legal = {
          ...(to.services as Record<string, object>).legal,
          queued: (from.services as Record<string, { queued: object[] }>).storage?.queued ?? [],
        };
    }
    const own = forkOf("legal").upstream;
    const at = (records: readonly ReadRecord[] | undefined) =>
      (records ?? [])
        .filter(({ source }) => source === upstream)
        .map((one) => ({ ...one, source: own }));
    sweep.reads.upstream = [
      ...(sweep.reads.upstream ?? []).filter(({ source }) => source !== own),
      ...at(legal.reads.upstream),
    ];
    sweep.reads.radar = [...(sweep.reads.radar ?? []), ...at(legal.reads.radar)];
    const stage = queued(sweep, true, new Date("2026-11-17T00:10:00Z"));
    expect(drawn(stage).slice(0, 2)).toEqual([
      expect.stringContaining(
        "To do | legal | 1 commit | Rule | no filter rule for contract-tests",
      ),
      `Next sync | storage | 4 commits | Arriving | ${NEWEST}`,
    ]);
    expect(rowOf(stage, "legal").deadline).toEqual({
      at: "2026-11-17T00:00:00.000Z",
      reason: "Before the next upstream sync, Tue 00:00",
    });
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
    expect([chip(row), row.detail, row.split]).toEqual([
      "Rule",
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

  it("runs while its sync does, and is Not read when its runs were kept from an earlier sweep", () => {
    const sweep = clean();
    const run = sweep.facts.runs.data?.[forkOf("legal").repo]?.sync[0];
    Object.assign(run ?? {}, { status: "in_progress", conclusion: undefined });
    const stage = queued(sweep);
    expect(drawn(stage)).toEqual([
      "In progress | legal | Upstream sync | Running | Sync Upstream",
      "Next sync | 12 forks | Up to date",
    ]);
    expect([rowOf(stage, "legal").at, rowOf(stage, "legal").tone]).toEqual([
      run?.createdAt,
      "work",
    ]);
    expect(cell(stage)).toMatchObject({
      value: "1 in progress",
      sub: "12 up to date",
      tone: "work",
    });

    reading(sweep, "runs", "fork-runs", forkOf("legal").repo, RETAINED);
    expect(drawn(queued(sweep))[0]).toBe("Next sync | legal | Not read | runs");
  });

  it("puts the nightly run's forks behind one count, each with its own run", () => {
    const sweep = clean();
    for (const { repo: each } of sweep1116Context.fleet.forks) {
      const [run] = sweep.facts.runs.data?.[each]?.sync ?? [];
      Object.assign(run ?? {}, { status: "in_progress", conclusion: undefined });
    }
    const stage = queued(sweep);
    expect(drawn(stage)).toEqual(["In progress | 13 forks | Running"]);
    const [{ row } = { row: undefined }] = rowsOf(stage);
    const run = sweep.facts.runs.data?.[repo]?.sync[0];
    expect(row?.card?.tone).toBe("work");
    expect(row?.card?.lines.find(({ fork }) => fork === "storage")).toEqual({
      fork: "storage",
      run: { kind: "run", label: "Sync Upstream", url: run?.url },
      at: run?.createdAt,
    });
    expect([counted(stage), sums(stage)]).toEqual([fleet, fleet.length]);
  });

  it.each([
    [
      "a compare failed",
      ["upstream", compare(), upstream, FAILED],
      "1+ to review",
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
    ["its filter failed", FILTER, repo, FAILED, "Queued", "? to do"],
    ["its diff was kept", rule, upstream, RETAINED, "Queued", "? to do"],
    ["its diff was cut", rule, upstream, cut("diff"), "Rule", "1 to do"],
    ["another commit's diff failed", diff, upstream, FAILED, "Rule", "1 to do"],
  ] as const)("counts Today's rule to add when %s", (_, object, at, change, state, todo) => {
    const sweep = behind([...COMMITS, RULE]);
    reading(sweep, "radar", object, at, change);
    const stage = queued(sweep);
    const row = rowOf(stage, "storage");
    expect([chip(row), cell(stage).chips]).toEqual([state, `0 blocked, ${todo}`]);
    expect([row.id, ...(row.ids ?? [])]).toContain("radar:storage");
  });

  it.each<[string, Partial<RunFact>, "last" | "new"]>([
    ["leaves the last result beside a run in progress", { status: "in_progress" }, "last"],
    ["takes the later run of two that ended together", { conclusion: "failure" }, "new"],
  ])("links a fork's last completed run: %s", (_, change, which) => {
    const sweep = behind();
    const runs = sweep.facts.runs.data?.[repo];
    const [last] = runs?.sync ?? [];
    if (!runs || !last) throw new Error("No storage run");
    const run = { ...last, id: last.id + 1, url: "https://github.example/run", ...change };
    runs.sync = [run, ...runs.sync];
    expect(rowOf(queued(sweep, false), "storage").also?.map(({ url }) => url)).toEqual([
      which === "new" ? run.url : last.url,
    ]);
  });

  /** An open Upstream Sync issue that says a cascade is active on storage. */
  const cascading = (sweep: Sweep, title = "Upstream Sync") => {
    const github = sweep.facts.github.data?.repos[repo];
    const issue = sweep1116Facts().github.data?.repos[repo]?.issues[0];
    if (!github || !issue) throw new Error("No storage issue");
    const labels = ["upstream-sync", "cascade-active"];
    const issues = [{ ...issue, title, labels }];
    Object.assign(github, { issues, openIssues: 1 });
    return sweep;
  };

  it.each(["Upstream Sync", "Any other title"])(
    "is Queued with no time while a cascade is active on the fork: %s",
    (title) => {
      const stage = queued(cascading(behind(), title));
      const row = rowOf(stage, "storage");
      expect([chip(row), row.detail, row.at]).toEqual([
        "Queued",
        "a cascade is active on the fork",
        undefined,
      ]);
      expect(cell(stage).value).toBe("1 queued");
    },
  );

  it("asks for a rule with no deadline while a cascade holds the next sync off", () => {
    const row = rowOf(queued(cascading(behind([...COMMITS, RULE]))), "storage");
    expect([chip(row), row.deadline]).toEqual(["Rule", undefined]);
  });

  const upgrade = (line: string) => action("Bump it", "22", ["pom.xml"], line);
  it.each([
    [
      "a library",
      "+<os-core-common.version>10.1.0</os-core-common.version>",
      "os-core-common 10.1.0",
    ],
    ["Java", "+<java.version>25</java.version>", "Java 25"],
  ])(
    "asks for %s bump no pull request holds, by its version and its commit",
    (_, line, version) => {
      const stage = queued(behind([...COMMITS, upgrade(line)]));
      const row = rowOf(stage, "storage");
      expect([chip(row), row.detail, row.link?.kind, row.deadline?.at]).toEqual([
        "Upgrade",
        version,
        "commit",
        NEXT,
      ]);
      expect(row.link?.url).toBe("https://gitlab.example/storage/-/commit/4");
      expect(cell(stage)).toMatchObject({ value: "1 to upgrade", sub: "12 up to date" });
    },
  );

  /** storage's queue, all of it in an open sync pull request. */
  const inPull = (sweep: Sweep) => {
    const github = sweep.facts.github.data?.repos[repo];
    const pr = sweep1116Facts().github.data?.repos[forkOf("unit").repo]?.prs.find(
      ({ number }) => number === 50,
    );
    const commits = sweep.facts.upstream.data?.storage?.commits ?? [];
    const target = commits.at(-1)?.sha;
    if (!github || !pr || !target) throw new Error("No storage pull request");
    const url = `https://github.com/${repo}/pull/50`;
    const title = pr.title.replace(/upstream [0-9a-f]+/i, `upstream ${target.slice(0, 7)}`);
    Object.assign(github, { prs: [{ ...pr, url, title }], openPrs: 1 });
    return sweep;
  };

  it("keeps a Java bump its own move while a pull request holds it, with no deadline", () => {
    const row = rowOf(
      queued(inPull(behind([COMMITS[0] as Commit, upgrade("+<java.version>25</java.version>")]))),
      "storage",
    );
    expect([chip(row), row.detail, row.link?.kind, row.deadline]).toEqual([
      "Upgrade",
      "Java 25 · PR #50 to review",
      "commit",
      undefined,
    ]);
    expect(row.also?.map(({ label }) => label)).toContain("PR #50");
  });

  it("checks a library bump its pull request holds in that review", () => {
    const line = "+<os-core-common.version>10.1.0</os-core-common.version>";
    const row = rowOf(queued(inPull(behind([COMMITS[0] as Commit, upgrade(line)]))), "storage");
    expect([chip(row), row.detail, row.link?.label, row.split]).toEqual([
      "Review",
      "brings os-core-common 10.1.0",
      "PR #50",
      "1 to check in review · 1 arrives · oldest 6h",
    ]);
    expect(row.groups?.[0]).toMatchObject({
      label: "Check in review",
      tone: "warn",
      items: [{ title: "Bump it", detail: "os-core-common 10.1.0" }],
    });
  });

  it("follows core's own state where Today holds no member", () => {
    const stage = queued(at1116(), false);
    expect(drawn(stage)).toEqual([
      "Blocked | crs-conversion | 13 commits | Halted | no filter rule for schemathesis-tests | issue #44",
      "In progress | search | 10 commits | Open | brings os-core-common 10.0.1 | PR #77",
      "In progress | workflow | 18 commits | Open | brings os-core-common 10.0.0 | PR #60",
      "In progress | unit | 9 commits | Open | brings os-core-common 10.0.0 | PR #50",
      "In progress | crs-catalog | 9 commits | Open | brings os-core-common 10.0.0 | PR #54",
      "Next sync | 8 forks | Up to date",
    ]);
    expect(cell(stage)).toMatchObject({ value: "1 stopped", chips: "1 blocked, 0 to do" });

    const sweep = at1116();
    reading(sweep, "github", forkOf("search").repo, "github", FAILED);
    expect(chip(rowOf(queued(sweep, false), "search"))).toBe("Queued");
  });

  it("shares one row when no queue was read", () => {
    const sweep = clean();
    sweep.reads.upstream = [];
    const stage = queued(sweep);
    expect(drawn(stage)).toEqual(["Next sync | 13 forks | Not read"]);
    expect(cell(stage)).toMatchObject({
      value: "13 not read",
      sub: "",
      chips: "0 blocked, ? to do",
    });
  });
});

/** What each way a read can go leaves of four forks: the row, its mark, and the next-sync sentence. */
describe("what a read that did not come leaves", () => {
  // storage's commits arrive, the filter drops legal's, unit's pull request holds its queue, file has none.
  const FORKS = ["storage", "legal", "unit", "file"] as const;
  const four = (): Sweep => {
    const sweep = behind(
      COMMITS.filter(({ paths }) => paths.length > 0),
      "legal",
      behind(COMMITS, "storage"),
    );
    const recordedUnit = at1116().facts;
    const { repo } = forkOf("unit");
    const [queue, radar, github] = [
      recordedUnit.upstream.data?.unit,
      recordedUnit.radar.data?.services.unit,
      recordedUnit.github.data?.repos[repo],
    ];
    const { facts } = sweep;
    if (!queue || !radar || !github || !facts.upstream.data || !facts.radar.data)
      throw new Error("No unit facts");
    facts.upstream.data.unit = queue;
    facts.radar.data.services.unit = radar;
    if (facts.github.data) facts.github.data.repos[repo] = github;
    return sweep;
  };
  const AREAS = ["upstream", "github", "runs", "radar"] as const;
  type Row = readonly [storage: string, legal: string, unit: string, file: string, next: string];
  const drawnFour = (sweep: Sweep): Row => {
    const stage = queued(sweep, false);
    const row = (fork: string) => {
      const found = rowsOf(stage).find(
        ({ row: one }) => where(one) === fork || one.card?.lines.some((line) => line.fork === fork),
      )?.row;
      if (!found) throw new Error(`No row for ${fork}`);
      const own = (found.gaps ?? []).filter(({ text: gap }) => gap.startsWith(`${fork}'s `));
      const state = chip(found) || what(found);
      const unread = own.map(({ text: gap }) => gap.replace(`${fork}'s `, "")).join(", ");
      return unread ? `${state} (${unread})` : state;
    };
    const model = buildModel(sweep.facts, SWEEP_1116_NOW, { reads: sweep.reads }, sweep1116Context);
    const next = upstreamView(model.upstream, SWEEP_1116_NOW).schedule?.text ?? "";
    return [row("storage"), row("legal"), row("unit"), row("file"), next];
  };
  const older = (sweep: Sweep, area: Area, of = (_: ReadRecord) => true) => {
    const found = (sweep.reads[area] ?? []).filter(of);
    if (!found.length) throw new Error(`No ${area} records`);
    for (const record of found) Object.assign(record, { observedAt: "2026-11-16T22:00:00.000Z" });
  };
  const WAYS = {
    // The host adds this record beside the ones an area kept.
    "put off": ({ reads }, area) => {
      const record = { source: area, object: area, observedAt: "2026-11-17T01:00:00.000Z" };
      const failure = "Read deferred: insufficient budget";
      reads[area] = [
        ...(reads[area] ?? []),
        { ...record, completeness: { kind: "complete" }, failure },
      ];
    },
    "failed whole": ({ reads }, area) => {
      for (const record of reads[area] ?? []) Object.assign(record, FAILED, RETAINED);
    },
    "never read": ({ facts, reads }, area) => {
      delete reads[area];
      facts[area] = {};
    },
  } satisfies Record<string, (sweep: Sweep, area: Area) => void>;
  const READ: Row = [
    "Arriving",
    "Queued",
    "Open (commit parents)",
    "Up to date",
    "Sync Upstream opens up to 2 sync PRs. They wait for you; SPI Code adopts them into the plan.",
  ];
  const ALL = "13 forks unread.";
  const GITHUB = "pull requests, issues";
  const NOTHING = "Sync Upstream has nothing new to open or update.";
  const LEFT: Readonly<Record<Area, Row>> = {
    upstream: [
      "Not read (upstream queue)",
      "Not read (upstream queue)",
      "Open (upstream queue)",
      "Not read (upstream queue)",
      ALL,
    ],
    github: [
      `Queued (${GITHUB})`,
      `Queued (${GITHUB})`,
      `Queued (${GITHUB}, commit parents)`,
      `Not read (${GITHUB})`,
      ALL,
    ],
    runs: ["Queued (runs)", "Queued (runs)", "Open (runs, commit parents)", "Not read (runs)", ALL],
    radar: [
      "Queued (filter, commit diffs)",
      "Queued (filter, commit diffs)",
      "Open (filter, commit diffs, commit parents)",
      "Not read (filter)",
      `${NOTHING} 2 forks unread.`,
    ],
  };

  /** What the last good read found stands under an area put off since; a failed read keeps none of it. */
  const PUT_OFF: Readonly<Record<Area, Row>> = {
    ...LEFT,
    upstream: [
      "Queued (upstream queue)",
      "Queued (upstream queue)",
      "Open (upstream queue, commit parents)",
      "Not read (upstream queue)",
      ALL,
    ],
    github: [
      `Queued (${GITHUB})`,
      `Queued (${GITHUB})`,
      `Open (${GITHUB}, commit parents)`,
      `Not read (${GITHUB})`,
      ALL,
    ],
  };

  it("leaves every state when all of it was read", () => {
    expect(drawnFour(four())).toEqual(READ);
  });

  it.each(
    AREAS.flatMap((area) =>
      (Object.keys(WAYS) as (keyof typeof WAYS)[]).map((way) => [area, way] as const),
    ),
  )("%s %s: no fork reads Arriving or Up to date", (area, way) => {
    const sweep = four();
    WAYS[way](sweep, area);
    expect(drawnFour(sweep)).toEqual((way === "put off" ? PUT_OFF : LEFT)[area]);
  });

  // "+" is only on a count the area could raise.
  it.each<[Area, open: string, todo: string, failed: string, unit: string, storage: string]>([
    ["upstream", "87 open", "1+ to review", "8 failed", "9+ commits", "4+ commits"],
    ["github", "87 open", "1+ to review", "8+ failed", "9 commits", "4 commits"],
    ["runs", "87 open", "1 to review", "8 failed", "9 commits", "4 commits"],
    ["radar", "87+ open", "1+ to review", "8 failed", "9 commits", "4 commits"],
  ])("%s put off: what its last read found stands", (area, open, todo, failed, unit, storage) => {
    const sweep = four();
    WAYS["put off"](sweep, area);
    const drawnPlace = stages(sweep);
    const { queued: stage } = drawnPlace;
    expect([drawnPlace.open, stage, drawnPlace.synced].map((one) => cell(one).value)).toEqual([
      open,
      todo,
      failed,
    ]);
    const row = rowOf(stage, "unit");
    expect([what(row), chip(row), row.link?.label]).toEqual([unit, "Review", "PR #50"]);
    expect(row.gaps?.length).toBeGreaterThan(1);
    expect([what(rowOf(stage, "storage")), chip(rowOf(stage, "storage"))]).toEqual([
      storage,
      "Queued",
    ]);
    expect(stage.chips.todo.n).toBe(1);
  });

  it("an area put off over a failed read keeps what the failed read leaves", () => {
    for (const area of AREAS) {
      const sweep = four();
      WAYS["failed whole"](sweep, area);
      WAYS["put off"](sweep, area);
      expect(drawnFour(sweep)).toEqual(LEFT[area]);
    }
  });

  it("a rule the last read predicted stands while its diffs are put off", () => {
    const sweep = behind([...COMMITS, RULE]);
    WAYS["put off"](sweep, "radar");
    const stage = queued(sweep);
    const row = rowOf(stage, "storage");
    expect([cell(stage).value, chip(row), row.detail, row.split, marks(row)]).toEqual([
      "1+ to rule",
      "Rule",
      "no filter rule for contract-tests",
      "1 merge · 4 not read · oldest 6h",
      "storage's filter, storage's commit diffs",
    ]);
  });

  it.each(AREAS)("%s not due counts as read", (area) => {
    const sweep = four();
    older(sweep, area);
    expect(drawnFour(sweep)).toEqual(READ);
  });

  it("a diff reused from the cache counts as read", () => {
    const sweep = four();
    older(sweep, "radar", ({ object }) => object.endsWith("/diff"));
    expect(drawnFour(sweep)).toEqual(READ);
  });

  it.each([
    ["upstream", "storage"],
    ["github", "storage"],
    ["runs", "storage"],
    ["radar", "storage"],
    ["upstream", "file"],
    ["github", "file"],
    ["runs", "file"],
    ["radar", "file"],
  ] as const)("one failed %s read marks only %s", (area, fork) => {
    const sweep = four();
    const { repo, upstream } = forkOf(fork);
    for (const record of sweep.reads[area] ?? []) {
      if ([record.source, record.object].some((name) => name === repo || name === upstream))
        Object.assign(record, FAILED, RETAINED);
    }
    const at = FORKS.indexOf(fork);
    const next =
      fork === "storage" ? READ[4].replace("up to 2 sync PRs", "up to 1 sync PR") : READ[4];
    // A fork with nothing queued takes up nothing, whatever its filter says.
    const unread = area === "radar" && fork === "file" ? "" : " 1 fork unread.";
    const expected = READ.map((state, n) => (n === at ? LEFT[area][n] : state));
    expect(drawnFour(sweep)).toEqual([...expected.slice(0, 4), `${next}${unread}`]);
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
