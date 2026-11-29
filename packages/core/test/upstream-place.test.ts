// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Facts, MrFact } from "../src/facts";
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

const failing = (area: "radar" | "upstream", at: string, object: string): SweepReads => ({
  ...recorded,
  [area]: recorded[area]?.map((read) =>
    read.source === at && read.object === object ? { ...read, failure: "HTTP 502" } : read,
  ),
});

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

    const object = recorded.upstream?.find(
      (read) => read.source === SEARCH && read.object.startsWith("repository/compare"),
    )?.object;
    const compare = classifyUpstream(
      source(sweep1116Facts(), failing("upstream", SEARCH, object ?? "missing")),
    );
    expect(perFork(compare.members, "queued").search).toBeUndefined();
    expect(perFork(compare.members, "open").search).toBe(12);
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

  it("reads no effect without the fork's filter", () => {
    const facts = sweep1116Facts();
    const repo = sweep1116Context.fleet.forks.find(({ id }) => id === "search")?.repo ?? "";
    const { members } = classifyUpstream(
      source(facts, failing("radar", repo, ".github/upstream-filter.yml")),
    );
    const effects = (fork: string) =>
      new Set(members.flatMap((m) => (m.fork === fork ? [m.effect] : [])));
    expect([...effects("search")]).toEqual(["not read"]);
    expect(effects("unit").has("to upgrade")).toBe(true);
  });
});

it("draws Open upstream by fork from the constructed overlay", () => {
  const place = upstreamPlace(source(upstream1116Overlay()));
  expect(drawn(place)).toEqual([
    ["near", [["storage", "1+ near merge, 1 to upgrade", "MR !1252", "storage's merge status"]]],
    [
      "review",
      [
        ["schema", "3 not read", "MR !893", "schema's merge status"],
        [
          "indexer",
          "1+ in conflict, 1+ to upgrade",
          "MR !1036",
          "indexer's merge status, indexer's merge request diffs",
        ],
        ["file", "1 in review, 1 to upgrade", "MR !767", undefined],
        ["search", "2 not read", "MR !910", "search's merge status"],
        ["legal", "1 not read", "MR !796", "legal's merge status"],
        ["crs-conversion", "2 not read", "MR !568", "crs-conversion's merge status"],
      ],
    ],
    [
      "backlog",
      [
        ["12 forks", "39 open", undefined, undefined],
        ["9 forks", "32 open", undefined, undefined],
      ],
    ],
  ]);
  expect(place.stages.open.cell.more).toEqual({
    count: { n: 1, atLeast: true },
    word: "near merge",
  });
  expect(place.stages.open.cell.tone).toBeUndefined();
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
