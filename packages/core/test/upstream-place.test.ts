// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ReadRecord } from "../src/evidence/index";
import type { Facts, MrFact, UpstreamFact } from "../src/facts";
import { parseFilter } from "../src/model/filter";
import type { SweepReads } from "../src/sweep/index";
import { openingStage, type UpstreamSectionResult, upstreamStage } from "../src/upstream/cells";
import {
  classifyUpstream,
  effectOf,
  readinessOf,
  type UpstreamMember,
  type UpstreamSource,
} from "../src/upstream/classify";
import type {
  UpstreamCell,
  UpstreamCount,
  UpstreamPair,
  UpstreamRow,
} from "../src/upstream/contract";
import { upstreamPlace } from "../src/upstream/index";
import { diffRead, queueRead, sourceRead } from "../src/upstream/source-read";
import { upstream1116Overlay } from "./fixtures/upstream-1116-overlay";
import { SWEEP_1116_NOW, sweep1116Context, sweep1116Facts, sweep1116Model } from "./sweep-1116";

const recorded: SweepReads = JSON.parse(
  readFileSync(new URL("./fixtures/upstream-1116-reads.json", import.meta.url), "utf8"),
);

function source(facts: Facts = sweep1116Facts(), reads: SweepReads = recorded): UpstreamSource {
  return {
    model: sweep1116Model(facts),
    facts,
    reads,
    context: sweep1116Context,
    now: SWEEP_1116_NOW,
    lines: [],
  };
}

const LIST = "merge_requests?state=opened&target_branch=master";
const STORAGE = "osdu/platform/system/storage";
const SEARCH = "osdu/platform/system/search-service";

const INDEXER_QUEUE = "osdu/platform/system/indexer-queue";
const SCHEMA = "osdu/platform/system/schema-service";
const UNIT = "osdu/platform/system/reference/unit-service";
const FILE = "osdu/platform/system/file";
const FILTER = ".github/upstream-filter.yml";
const SEARCH_COMPARE =
  "repository/compare?from=0b0fde4f4a1cbbe54c963837afc43200591cbf44&to=491fc060aa3758c1e6a6ef99aeb7d8e23e89baf1";
const BRANCH = "repository/branches/master";
const repoOf = (fork: string) =>
  sweep1116Context.fleet.forks.find(({ id }) => id === fork)?.repo ?? "";

const FAILED = { failure: "HTTP 502" };
const CUT = { completeness: { kind: "cut", reason: "page limit", read: 1, total: 2 } } as const;
const RETAINED = { retainedFrom: "2026-11-16T12:00:00.000Z" };
const INFERRED = { inferred: true };

/** The recorded reads with one record changed, or left out. */
const reading = (
  area: "radar" | "upstream",
  at: string,
  object: string,
  change: Partial<ReadRecord> | undefined,
): SweepReads => ({
  ...recorded,
  [area]: recorded[area]?.flatMap((read) =>
    read.source !== at || read.object !== object ? [read] : change ? [{ ...read, ...change }] : [],
  ),
});
const failing = (area: "radar" | "upstream", at: string, object: string) =>
  reading(area, at, object, FAILED);

const perFork = (members: readonly UpstreamMember[], stage: UpstreamMember["stage"]) => {
  const out: Record<string, number> = {};
  for (const member of members)
    if (member.stage === stage && member.read) out[member.fork] = (out[member.fork] ?? 0) + 1;
  return out;
};
const text = ({ n, atLeast }: UpstreamCount) => `${n}${atLeast ? "+" : ""}`;
const pairs = (status: readonly UpstreamPair[]) =>
  status.map(({ count, word }) => `${text(count)} ${word}`).join(", ");
const where = (row: UpstreamRow) =>
  "fork" in row.where
    ? row.where.fork
    : "figure" in row.where
      ? `${text(row.where.figure.count)} ${row.where.figure.word}`
      : row.where.text;
const drawn = (place: ReturnType<typeof upstreamPlace>) =>
  place.stages.open.fork.sections.map(({ id, rows }) => [
    id,
    rows.map((row) => [
      where(row),
      pairs(row.status),
      row.link?.label,
      row.gaps?.map((gap) => gap.text).join(", "),
    ]),
  ]);

describe("upstream members over the 16 Nov sweep", () => {
  const { members } = classifyUpstream(source());

  it("counts 87 open on 12 forks and 59 queued on 5, each change once", () => {
    expect(perFork(members, "open")).toEqual({
      partition: 7,
      legal: 8,
      entitlements: 7,
      file: 3,
      storage: 16,
      schema: 9,
      search: 12,
      indexer: 9,
      workflow: 6,
      "crs-catalog": 3,
      unit: 1,
      "crs-conversion": 6,
    });
    expect(perFork(members, "queued")).toEqual({
      search: 10,
      workflow: 18,
      "crs-catalog": 9,
      unit: 9,
      "crs-conversion": 13,
    });
    expect(members).toHaveLength(146);
    expect(new Set(members.map(({ id }) => id)).size).toBe(146);

    const facts = sweep1116Facts();
    const mrs = facts.radar.data?.services.file?.mrs ?? [];
    const first = mrs[0] as MrFact;
    mrs.push({ ...first, title: "Newer", updatedAt: "2026-11-17T00:00:00Z" });
    mrs.push({ ...first, title: "Older", updatedAt: "2026-01-01T00:00:00Z" });
    const commits = facts.upstream.data?.search?.commits ?? [];
    commits.push({ ...(commits[0] as (typeof commits)[number]) });
    const repeated = classifyUpstream(source(facts)).members;
    expect(repeated).toHaveLength(146);
    expect(repeated.flatMap((m) => (m.id === `mr:${FILE}!${first.iid}` ? [m.title] : []))).toEqual([
      "Newer",
    ]);
  });

  it("keys the same library release alike across forks", () => {
    const forks = (stage: string, value: string) => [
      ...new Set(
        members.flatMap((m) => (m.stage === stage && m.key.value === value ? [m.fork] : [])),
      ),
    ];
    expect(forks("queued", "os-core-common 10.0.0").sort()).toEqual([
      "crs-catalog",
      "crs-conversion",
      "search",
      "unit",
      "workflow",
    ]);
    expect(forks("queued", "os-core-common 8.5.0").sort()).toEqual([
      "crs-conversion",
      "unit",
      "workflow",
    ]);
    expect(forks("open", "os-core-common 10.0.1").sort()).toEqual(["file", "indexer", "storage"]);
    expect(forks("queued", "os-core-common 10.0.1")).toEqual(["search"]);
    expect(forks("queued", "schemathesis-tests")).toEqual(["crs-conversion"]);
  });
});

const mr = (change: Partial<MrFact>): MrFact => ({
  iid: 1,
  title: "A change",
  author: "someone",
  draft: false,
  labels: [],
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-16T00:00:00Z",
  headSha: "a",
  url: "https://gitlab.example/mr/1",
  ...change,
});

it.each([
  ["draft", { draft: true, updatedAt: "2026-01-01T00:00:00Z", mergeStatus: "mergeable" }],
  ["quiet", { updatedAt: "2026-10-18T01:06:12.681Z", mergeStatus: "mergeable" }],
  ["near merge", { updatedAt: "2026-10-18T01:06:12.682Z", mergeStatus: "mergeable" }],
  ["not read", {}],
  ["not read", { hasConflicts: false }],
  ["not read", { mergeStatus: "unchecked" }],
  ["not read", { mergeStatus: "checking", hasConflicts: true }],
  ["not read", { mergeStatus: "preparing" }],
  ["in conflict", { mergeStatus: "conflict" }],
  ["in conflict", { mergeStatus: "need_rebase" }],
  ["in conflict", { mergeStatus: "mergeable", hasConflicts: true }],
  ["near merge", { mergeStatus: "mergeable", hasConflicts: false }],
  ["in review", { mergeStatus: "not_approved" }],
  ["in review", { mergeStatus: "a_status_gitlab_adds_later" }],
] as const)("reads %s from %o", (readiness, change) => {
  expect(readinessOf(mr(change), SWEEP_1116_NOW)).toBe(readiness);
});

const filter = parseFilter(
  [
    "service: storage",
    "top_level:",
    "  pom.xml: keep",
    "  storage-core: keep",
    "  docs: strip",
    "testing:",
    "profiles:",
    "fossa_modules:",
  ].join("\n"),
);
const pom = (...lines: string[]) => ({
  paths: ["pom.xml"],
  hunks: { "pom.xml": lines.map((line) => `+${line}`) },
});
const common = (version: string) => `<os-core-common.version>${version}</os-core-common.version>`;

it.each([
  ["no diff", undefined, "not read", "title", "a change"],
  ["no paths", { hunks: {} }, "not read", "title", "a change"],
  ["a cut diff", { ...pom(common("10.0.0")), cut: true as const }, "not read", "title", "a change"],
  ["an empty diff", { paths: [] }, "arrives", "title", "a change"],
  ["a kept path", { paths: ["storage-core/A.java"] }, "arrives", "title", "a change"],
  ["only dropped paths", { paths: ["docs/a.md"] }, "dropped", "title", "a change"],
  [
    "a fork's own path",
    { paths: ["provider/storage-azure/A.java"] },
    "dropped",
    "title",
    "a change",
  ],
  ["dropped beside kept", { paths: ["docs/a.md", "pom.xml"] }, "arrives", "title", "a change"],
  [
    "an interface",
    { paths: ["storage-core/src/provider/interfaces/A.java"] },
    "to adapt",
    "title",
    "a change",
  ],
  [
    "a halt before everything",
    { paths: ["renovate.json", "ci-extra"], hunks: pom("<java.version>25<").hunks },
    "to rule",
    "halt",
    "ci-extra",
  ],
  [
    "Java before os-core-common",
    pom(common("10.0.0"), "<java.version>17</java.version>", "<java.version>25</java.version>"),
    "to upgrade",
    "java",
    "Java 25",
  ],
  [
    "os-core-common before the enforcer rule",
    pom("<RequireJavaVersion>", common("10.0.0")),
    "to upgrade",
    "library",
    "os-core-common 10.0.0",
  ],
  [
    "the enforcer rule",
    pom("<RequireJavaVersion>"),
    "to upgrade",
    "enforcer",
    "Java enforcer rule",
  ],
  [
    "the highest release of several",
    pom(common("9.9.0"), common("10.0.1"), common("10.0.0")),
    "to upgrade",
    "library",
    "os-core-common 10.0.1",
  ],
  [
    "a release beside a SNAPSHOT",
    pom(common("11.0.0-SNAPSHOT"), common("10.0.0")),
    "to upgrade",
    "library",
    "os-core-common 10.0.0",
  ],
  [
    "a final release beside its own pre-release",
    pom(common("10.0.0"), common("10.0.0-RC1")),
    "to upgrade",
    "library",
    "os-core-common 10.0.0",
  ],
  [
    "a pre-release before its final release",
    pom(common("10.0.0-RC1"), common("10.0.0")),
    "to upgrade",
    "library",
    "os-core-common 10.0.0",
  ],
  [
    "the next release's pre-release",
    pom(common("10.0.1-RC1"), common("10.0.0")),
    "to upgrade",
    "library",
    "os-core-common 10.0.1-RC1",
  ],
  [
    "the highest of several pre-releases",
    pom(common("10.0.0-RC9"), common("10.0.0-RC10")),
    "to upgrade",
    "library",
    "os-core-common 10.0.0-RC10",
  ],
  [
    "a pre-release beside its SNAPSHOT",
    pom(common("10.0.0-SNAPSHOT"), common("10.0.0-RC1")),
    "to upgrade",
    "library",
    "os-core-common 10.0.0-RC1",
  ],
  [
    "a SNAPSHOT alone",
    pom(common("feat-SNAPSHOT")),
    "to upgrade",
    "library",
    "os-core-common feat-SNAPSHOT",
  ],
  [
    "two SNAPSHOTs",
    pom(common("feat-SNAPSHOT"), common("fix-SNAPSHOT")),
    "to upgrade",
    "title",
    "a change",
  ],
] as const)("%s", (_, diff, effect, kind, value) => {
  const change = diff as Parameters<typeof effectOf>[1];
  expect(effectOf("Draft:  A   Change ", change, filter)).toEqual({ effect, key: { kind, value } });
  expect(effectOf("A change", change, undefined).effect).toBe("not read");
});

const record = (change: Partial<ReadRecord> = {}): ReadRecord => ({
  source: "osdu/a",
  object: "list",
  observedAt: "2026-11-17T00:38:12.901Z",
  completeness: { kind: "complete" },
  ...change,
});

const of = (records: readonly ReadRecord[] | undefined, held = true, objects = ["list"]) =>
  sourceRead(records, "osdu/a", objects, held);
const branch = (change?: Partial<ReadRecord>) => record({ object: BRANCH, ...change });
const compare = (change?: Partial<ReadRecord>) =>
  record({ object: "repository/compare?from=aaaa&to=bbbb", ...change });
const queue = (records: readonly ReadRecord[], change: Partial<UpstreamFact> = {}) =>
  queueRead(records, "osdu/a", {
    service: "a",
    head: { sha: "bbbb", at: "", url: "" },
    synced: "aaaa",
    lag: 1,
    commits: [],
    ...change,
  });
const diff = (change: Partial<ReadRecord> | undefined, fact: Parameters<typeof diffRead>[3]) =>
  diffRead(change && [record(change)], "osdu/a", "list", fact);
const PATHS = { paths: ["pom.xml"] };

it.each([
  ["a good record", of([record()]), "read"],
  ["an old record", of([record({ observedAt: "2026-01-01T00:00:00Z" })]), "read"],
  ["a cut record", of([record(CUT)]), "partial"],
  ["a failed record", of([record(FAILED)]), "not read"],
  ["a cut record that failed", of([record({ ...CUT, ...FAILED })]), "not read"],
  ["a retained record", of([record(RETAINED)]), "not read"],
  ["a cut record that was retained", of([record({ ...CUT, ...RETAINED })]), "not read"],
  ["an inferred record", of([record(INFERRED)]), "not read"],
  ["no records", of(undefined), "not read"],
  ["another object's record", of([record({ object: "filter" })]), "not read"],
  ["another source's record", of([record({ source: "osdu/b" })]), "not read"],
  ["another object's failure", of([record(), record({ object: "filter", ...FAILED })]), "read"],
  ["another source's cut", of([record(), record({ source: "osdu/b", ...CUT })]), "read"],
  ["a good record beside a failed one", of([record(), record(FAILED)]), "not read"],
  ["a good record beside a cut one", of([record(CUT), record()]), "partial"],
  ["a good record of nothing held", of([record()], false), "not read"],
  ["a queue", queue([branch(), compare()]), "read"],
  ["a queue, compare cut", queue([branch(), compare(CUT)]), "partial"],
  [
    "a queue, compare cut and no lag",
    queue([branch(), compare(CUT)], { lag: undefined }),
    "partial",
  ],
  ["a queue, compare cut, branch retained", queue([branch(RETAINED), compare(CUT)]), "not read"],
  ["a queue, no compare", queue([branch()]), "not read"],
  ["a queue, no branch", queue([compare()]), "not read"],
  ["a queue, another compare", queue([branch(), compare()], { synced: "cccc" }), "not read"],
  ["a queue, nothing synced", queue([branch()], { synced: undefined, lag: undefined }), "not read"],
  ["a queue, no lag held", queue([branch(), compare()], { lag: undefined }), "not read"],
  ["a queue, no branch held", queue([branch(), compare()], { head: undefined }), "not read"],
  ["a branch at what was synced", queue([branch()], { synced: "bbbb0", lag: 0 }), "read"],
  ["a branch at what was evaluated", queue([branch()], { evaluated: "bb", lag: 0 }), "read"],
  ["a diff", diff({}, PATHS), "read"],
  ["a diff, its record cut", diff(CUT, PATHS), "partial"],
  ["a diff, its record failed", diff(FAILED, PATHS), "not read"],
  ["a diff, its record retained", diff(RETAINED, PATHS), "not read"],
  ["a diff, no record", diff(undefined, PATHS), "not read"],
  ["a diff, its fact cut", diff({}, { ...PATHS, cut: true }), "partial"],
  ["a diff, no paths", diff({}, {}), "not read"],
  ["a diff of nothing held", diff({}, undefined), "not read"],
] as const)("%s proves what its own records do", (_, proven, read) => {
  expect(proven).toBe(read);
});

describe("what was not read", () => {
  const open = (place: ReturnType<typeof upstreamPlace>) => place.stages.open;

  it("keeps a failed list's rows out of every count and marks only that fork", () => {
    const place = upstreamPlace(source(sweep1116Facts(), failing("radar", STORAGE, LIST)));
    const { value, more, sub, gaps } = open(place).cell;
    expect([value.count, more?.count, sub]).toEqual([
      { n: 71, atLeast: true },
      { n: 0, atLeast: true },
      [{ count: { n: 11, atLeast: true }, word: "forks" }],
    ]);
    expect(gaps[0]).toEqual({
      id: "upstream:storage:merge-requests",
      text: "storage's merge requests",
    });
    const rows = open(place).fork.sections.flatMap((section) => section.rows);
    expect(drawn(place).at(-1)).toEqual([
      "backlog",
      [
        ["11+ forks", "32+ open", undefined, "storage's merge requests"],
        ["8+ forks", "27+ open", undefined, "storage's merge requests"],
      ],
    ]);
    expect(rows.filter((row) => where(row) === "storage").map((row) => pairs(row.status))).toEqual([
      "0+ open",
    ]);
  });

  it("keeps a queue whose fork's merge request list failed, and drops one whose compare did", () => {
    const list = classifyUpstream(source(sweep1116Facts(), failing("radar", SEARCH, LIST)));
    expect(perFork(list.members, "queued").search).toBe(10);
    expect(perFork(list.members, "open").search).toBeUndefined();

    const compare = (change: Partial<ReadRecord>) => {
      const { forks, members } = classifyUpstream(
        source(sweep1116Facts(), reading("upstream", SEARCH, SEARCH_COMPARE, change)),
      );
      return [
        forks.find(({ id }) => id === "search")?.read,
        perFork(members, "queued").search,
        perFork(members, "open").search,
      ];
    };
    const rest = { list: "read", filter: "read", prs: "read", issues: "read", runs: "read" };
    expect(compare(FAILED)).toEqual([{ ...rest, queue: "not read" }, undefined, 12]);
    expect(compare(CUT)).toEqual([{ ...rest, queue: "partial" }, 10, 12]);
  });

  it("leaves Open upstream as it is when GitHub was not read", () => {
    const facts = sweep1116Facts();
    for (const area of ["github", "runs", "details"] as const) facts[area].error = "HTTP 502";
    expect(open(upstreamPlace(source(facts)))).toEqual(open(upstreamPlace(source())));
  });

  it("says one row when no list was read", () => {
    const facts = sweep1116Facts();
    facts.radar = { error: "HTTP 502" };
    const place = upstreamPlace(source(facts));
    expect(open(place).cell.value.count).toEqual({ n: 0, atLeast: true });
    expect(drawn(place).map(([id, rows]) => [id, rows?.length])).toEqual([["review", 1]]);
    expect(where(open(place).fork.sections[0]?.rows[0] as UpstreamRow)).toBe("13 forks");
  });

  it("reads no effect without the fork's whole filter, and keys by title", () => {
    const { members } = classifyUpstream(
      source(sweep1116Facts(), reading("radar", repoOf("search"), FILTER, CUT)),
    );
    const of = (fork: string) =>
      new Set(
        members.flatMap((m) => (m.fork === fork ? [`${m.read} ${m.effect} ${m.key.kind}`] : [])),
      );
    expect([...of("search")]).toEqual(["true not read title"]);
    expect(of("unit").has("true to upgrade library")).toBe(true);
  });
});

const STATUS_GAPS = ["legal", "schema", "storage", "indexer", "search", "crs-conversion"].map(
  (fork) => `${fork}'s merge status`,
);
const EXACT = ["87 open", "1+ near merge", "12 forks"];
const BACKLOG = [
  ["backlog", "12 forks", "39 open", undefined, undefined],
  ["backlog", "9 forks", "32 open", undefined, undefined],
];

const none = () => {};
const schema =
  (...given: (string | undefined)[]) =>
  (facts: Facts) => {
    const mrs = facts.radar.data?.services.schema?.mrs ?? [];
    for (const [at, iid] of [893, 895, 889].entries()) {
      const found = mrs.find((m) => m.iid === iid);
      if (found && given[at]) found.mergeStatus = given[at];
    }
  };
const everyStatus = (facts: Facts) => {
  for (const { mrs } of Object.values(facts.radar.data?.services ?? {}))
    for (const m of mrs) m.mergeStatus ??= "not_approved";
};

it.each([
  [
    "the constructed overlay",
    recorded,
    none,
    EXACT,
    STATUS_GAPS,
    undefined,
    [
      ["near", "storage", "1+ near merge, 1 to upgrade", "MR !1252", "storage's merge status"],
      ["review", "schema", "3 open", "MR !893", "schema's merge status"],
      [
        "review",
        "indexer",
        "1+ in conflict, 1+ to upgrade",
        "MR !1036",
        "indexer's merge status, indexer's merge request diffs",
      ],
      ["review", "file", "1 in review, 1 to upgrade", "MR !767", undefined],
      ["review", "search", "2 open", "MR !910", "search's merge status"],
      ["review", "legal", "1 open", "MR !796", "legal's merge status"],
      ["review", "crs-conversion", "2 open", "MR !568", "crs-conversion's merge status"],
      ...BACKLOG,
    ],
  ],
  [
    "storage's list cut",
    reading("radar", STORAGE, LIST, CUT),
    none,
    ["87+ open", "1+ near merge", "12 forks"],
    ["storage's merge requests", ...STATUS_GAPS],
    "storage",
    [
      [
        "near",
        "storage",
        "1+ near merge, 1+ to upgrade",
        "MR !1252",
        "storage's merge requests, storage's merge status",
      ],
      ["backlog", "12 forks", "39+ open", undefined, "storage's merge requests"],
      ["backlog", "9 forks", "32+ open", undefined, "storage's merge requests"],
    ],
  ],
  [
    "schema's list cut, every status unread",
    reading("radar", SCHEMA, LIST, CUT),
    none,
    ["87+ open", "1+ near merge", "12 forks"],
    ["schema's merge requests", ...STATUS_GAPS],
    "schema",
    [
      ["review", "schema", "3+ open", "MR !893", "schema's merge requests, schema's merge status"],
      ["backlog", "12 forks", "39+ open", undefined, "schema's merge requests"],
      ["backlog", "9 forks", "32+ open", undefined, "schema's merge requests"],
    ],
  ],
  [
    "a cut list that gave only a draft",
    reading("radar", UNIT, LIST, CUT),
    none,
    ["87+ open", "1+ near merge", "12 forks"],
    ["unit's merge requests", ...STATUS_GAPS],
    "unit",
    [
      ["review", "unit", "0+ open", undefined, "unit's merge requests"],
      ["backlog", "12 forks", "39+ open", undefined, "unit's merge requests"],
      ["backlog", "9+ forks", "32+ open", undefined, "unit's merge requests"],
    ],
  ],
  [
    "a cut list that gave none",
    reading("radar", INDEXER_QUEUE, LIST, CUT),
    none,
    ["87+ open", "1+ near merge", "12+ forks"],
    ["indexer-queue's merge requests", ...STATUS_GAPS],
    "indexer-queue",
    [
      ["review", "indexer-queue", "0+ open", undefined, "indexer-queue's merge requests"],
      ["backlog", "12+ forks", "39+ open", undefined, "indexer-queue's merge requests"],
      ["backlog", "9+ forks", "32+ open", undefined, "indexer-queue's merge requests"],
    ],
  ],
  [
    "file's diff failed",
    reading("radar", FILE, "merge_requests/767/diffs", FAILED),
    none,
    EXACT,
    STATUS_GAPS,
    "file",
    [["review", "file", "1 in review", "MR !767", "file's merge request diffs"], ...BACKLOG],
  ],
  [
    "file's filter failed, every status read",
    reading("radar", repoOf("file"), FILTER, FAILED),
    everyStatus,
    ["87 open", "1 near merge", "12 forks"],
    ["file's filter"],
    "file",
    [["review", "file", "1 in review", "MR !767", "file's filter"], ...BACKLOG],
  ],
  [
    "a filter whose fork draws no second pair",
    reading("radar", repoOf("unit"), FILTER, FAILED),
    none,
    EXACT,
    STATUS_GAPS,
    "unit",
    BACKLOG,
  ],
  [
    "read and unread statuses with no effect",
    recorded,
    schema("not_approved", undefined, "conflict"),
    EXACT,
    STATUS_GAPS,
    "schema",
    [["review", "schema", "1+ in review", "MR !893", "schema's merge status"], ...BACKLOG],
  ],
  [
    "every status read and no effect",
    recorded,
    schema("not_approved", "not_approved", "conflict"),
    EXACT,
    STATUS_GAPS.filter((gap) => gap !== "schema's merge status"),
    "schema",
    [["review", "schema", "2 in review, 1 in conflict", "MR !893", undefined], ...BACKLOG],
  ],
] as const)("draws Open upstream by fork from %s", (_, reads, change, cell, gaps, fork, rows) => {
  const facts = upstream1116Overlay();
  change(facts);
  const place = upstreamPlace(source(facts, reads));
  const { value, more, sub, gaps: marks, tone } = place.stages.open.cell;
  expect([
    `${text(value.count)} ${value.word}`,
    `${text(more?.count as UpstreamCount)} ${more?.word}`,
    ...sub.map((part) => ("word" in part ? `${text(part.count)} ${part.word}` : part.text)),
  ]).toEqual(cell);
  expect(tone).toBeUndefined();
  expect(marks.map((gap) => gap.text)).toEqual(gaps);
  expect(place.gaps.map((gap) => gap.text)).toEqual(expect.arrayContaining([...gaps]));
  expect(
    drawn(place).flatMap(([id, of]) =>
      (of as unknown[][]).flatMap((row) =>
        !fork || id === "backlog" || row[0] === fork ? [[id, ...row]] : [],
      ),
    ),
  ).toEqual(rows);
});

it("opens an Open upstream row on each shown change, then counts its drafts and quiet ones", () => {
  const rows = (reads: SweepReads, change: (facts: Facts) => void = () => {}) => {
    const facts = upstream1116Overlay();
    change(facts);
    const { sections } = upstreamPlace(source(facts, reads)).stages.open.fork;
    return sections.flatMap((section) => section.rows);
  };
  const opened = (row: UpstreamRow | undefined) => [
    row?.groups?.flatMap(({ items }) =>
      items.map(({ link, detail }) => `${link?.label} ${detail}`),
    ),
    row?.rest,
  ];
  const of = (fork: string, ...args: Parameters<typeof rows>) =>
    opened(rows(...args).find((row) => where(row) === fork));
  expect(of("storage", recorded)).toEqual([
    [
      "MR !1252 near merge · to upgrade",
      "MR !1249 merge status not read",
      "MR !1245 merge status not read",
      "MR !1227 merge status not read",
    ],
    "7 drafts · 5 quiet",
  ]);
  expect(of("file", recorded)).toEqual([["MR !767 in review · to upgrade"], "2 drafts"]);
  expect(of("file", reading("radar", FILE, LIST, CUT))[1]).toBe("2+ drafts");
  expect(of("file", reading("radar", FILE, "merge_requests/767/diffs", FAILED))[0]).toEqual([
    "MR !767 in review · effect not read",
  ]);
  expect(
    rows(recorded).flatMap((row) => ("figure" in row.where ? [[row.what, row.at]] : [])),
  ).toEqual([
    ["Drafts", "2026-01-07T16:22:36.096Z"],
    ["Quiet merge requests", "2025-12-04T15:12:10.429Z"],
  ]);
});

describe("a stage from its section", () => {
  const section = (
    tone: UpstreamCell["tone"],
    complete: boolean,
    status: UpstreamPair[] = [],
  ): UpstreamSectionResult => ({
    cell: { tone, value: { count: { n: 0, atLeast: false }, word: "behind" }, sub: [], gaps: [] },
    complete,
    fork: {
      sections: [
        {
          id: "blocked",
          label: "Blocked",
          rows: [{ id: "row", icon: "upstream", where: { text: "x" }, what: "x", status }],
        },
      ],
    },
  });
  const stage = (...args: Parameters<typeof section>) =>
    upstreamStage("queued", section(...args), { sections: [] });

  it.each([
    ["ok", true, "ok"],
    ["ok", false, undefined],
    ["bad", false, "bad"],
    ["warn", false, "warn"],
    ["work", false, "work"],
    [undefined, true, undefined],
  ] as const)("tone %s on a read that is complete: %s draws %s", (tone, complete, drawnTone) => {
    expect(stage(tone, complete).cell.tone).toBe(drawnTone);
  });

  it.each([
    [0, false, "0"],
    [0, true, "0+"],
    [13, true, "13+"],
  ])("prints %d behind, its own source unread: %s, as %s", (n, unread, value) => {
    const result = section("ok", false);
    result.cell.value.count.n = n;
    const { cell } = upstreamStage("queued", { ...result, unread }, { sections: [] });
    expect([text(cell.value.count), cell.tone]).toEqual([value, undefined]);
  });

  it("sums the chips by each pair's own section, at least on a partial read", () => {
    const status: UpstreamPair[] = [
      { count: { n: 1, atLeast: false }, word: "halted", section: "blocked" },
      { count: { n: 2, atLeast: false }, word: "to review", section: "waiting" },
    ];
    expect(stage("bad", true, status).chips).toEqual({
      blocked: { n: 1, atLeast: false },
      todo: { n: 2, atLeast: false },
    });
    expect(stage("bad", false, status).chips).toEqual({
      blocked: { n: 1, atLeast: true },
      todo: { n: 2, atLeast: true },
    });
    const settled = { ...section("bad", false, status), settled: true };
    expect(upstreamStage("queued", settled, { sections: [] }).chips).toEqual({
      blocked: { n: 1, atLeast: false },
      todo: { n: 2, atLeast: true },
    });
  });

  it.each([
    ["bad", "warn", "queued"],
    ["warn", "bad", "queued"],
    ["work", "warn", "synced"],
    [undefined, "bad", "synced"],
    ["ok", "ok", "open"],
    ["work", undefined, "open"],
  ] as const)("opens by queued %s and synced %s on %s", (queued, synced, opens) => {
    const of = (tone: UpstreamCell["tone"]) => stage(tone, true);
    expect(openingStage({ open: of(undefined), queued: of(queued), synced: of(synced) })).toBe(
      opens,
    );
  });
});
