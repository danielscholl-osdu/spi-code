// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ReadRecord } from "../src/evidence/index";
import type { Facts } from "../src/facts";
import type { SweepReads } from "../src/sweep/index";
import { byChange } from "../src/upstream/by-change";
import {
  classifyUpstream,
  titleKey,
  type UpstreamInput,
  type UpstreamMember,
} from "../src/upstream/classify";
import type { UpstreamCount, UpstreamRow, UpstreamStageId } from "../src/upstream/contract";
import { upstream1116Overlay } from "./fixtures/upstream-1116-overlay";
import { SWEEP_1116_NOW, sweep1116Context, sweep1116Facts, sweep1116Model } from "./sweep-1116";

const recorded: SweepReads = JSON.parse(
  readFileSync(new URL("./fixtures/upstream-1116-reads.json", import.meta.url), "utf8"),
);
const failing = (area: "radar" | "upstream", match: (read: ReadRecord) => boolean): SweepReads => ({
  ...recorded,
  [area]: recorded[area]?.map((read) => (match(read) ? { ...read, failure: "HTTP 502" } : read)),
});
const LIST = "merge_requests?state=opened&target_branch=master";
const SEARCH = "osdu/platform/system/search-service";

function input(facts: Facts = sweep1116Facts(), reads: SweepReads = recorded): UpstreamInput {
  return classifyUpstream({
    model: sweep1116Model(facts),
    facts,
    reads,
    context: sweep1116Context,
    now: SWEEP_1116_NOW,
    lines: [],
  });
}
const text = ({ n, atLeast }: UpstreamCount) => `${n}${atLeast ? "+" : ""}`;
const drawnRow = (row: UpstreamRow) => [
  "fork" in row.where
    ? row.where.fork
    : "figure" in row.where
      ? `${text(row.where.figure.count)} ${row.where.figure.word}`
      : row.where.text,
  typeof row.what === "string" ? row.what : `${text(row.what.count)} ${row.what.word}`,
  row.status.map(({ count, word }) => `${text(count)} ${word}`).join(", "),
  row.gaps?.map((gap) => gap.text).join(", "),
];
const rowsOf = (given: UpstreamInput, stage: UpstreamStageId) =>
  byChange(given, stage).sections.flatMap(({ rows }) => rows);
const drawn = (given: UpstreamInput, stage: UpstreamStageId) =>
  byChange(given, stage).sections.flatMap(({ id, rows }) =>
    rows.map((row) => [id, ...drawnRow(row)]),
  );
const named = (given: UpstreamInput, stage: UpstreamStageId, what: string) =>
  drawn(given, stage).find((row) => row[2] === what);
const everyParent = (facts = sweep1116Facts()) => {
  for (const fact of Object.values(facts.upstream.data ?? {}))
    for (const commit of fact.commits) commit.merge = commit.title.startsWith("Merge branch ");
  return facts;
};
const everyStatus = (facts = sweep1116Facts()) => {
  for (const { mrs } of Object.values(facts.radar.data?.services ?? {}))
    for (const mr of mrs) mr.mergeStatus ??= "not_approved";
  return facts;
};

describe("By change on the 16 Nov sweep", () => {
  it("gives every open merge request one row, and a listed one of one fork its own", () => {
    const given = input(everyStatus());
    expect(drawn(given, "open").map((row) => row.slice(0, 4))).toEqual([
      [
        "review",
        "schema",
        "feat(core-plus): package shared schemas as a versioned bundle and port the bootstrap to Python",
        "1 in review",
      ],
      [
        "review",
        "indexer",
        "indexer - delete api for development schemas",
        "1 in review, 1 to upgrade",
      ],
      ["review", "schema", "schema - delete api for development schemas", "1 in review"],
      ["review", "3 forks", "os-core-common 10.0.1", "3 in review, 3 to upgrade"],
      [
        "review",
        "indexer",
        "Require service.search.admin authorization on internal task-handler worker endpoints",
        "1 in review",
      ],
      ["review", "2 forks", "Use SHA-256 for the entitlements group cache key", "2 in review"],
      [
        "review",
        "search",
        "Use SHA-256 for the entitlements group cache key and check roles on core-plus cache hits",
        "1 in review",
      ],
      [
        "review",
        "crs-conversion",
        "docs: document record ID support for point conversion and drop duplicate v4 tag",
        "1 in review",
      ],
      [
        "review",
        "search",
        "[GONRG-15327] Remove Google Cloud provider and related configurations",
        "1 in review",
      ],
      ["review", "schema", "build(deps): bump pyasn1 to 0.6.5 in schema-cleaner", "1 in review"],
      [
        "review",
        "storage",
        "Check access before downloading record payloads and fix read-path bugs",
        "1 in review",
      ],
      [
        "review",
        "storage",
        "Fix legal-tag revival reactivating user-deleted records (Azure)",
        "1 in review",
      ],
      ["review", "crs-conversion", "Upgrade Apache SIS to 1.7", "1 in review"],
      [
        "backlog",
        "9 forks",
        "[TEST] CImpl modular deploy and cimpl-stack core acceptance (do not merge)",
        "9 draft",
      ],
      [
        "backlog",
        "3 forks",
        "TEST ONLY: CImpl acceptance with in-cluster tester credentials (do not merge)",
        "3 draft",
      ],
      ["backlog", "8 forks", "Added requirements.md and test-cases.md", "8 draft"],
      ["backlog", "2 forks", "os-core-common 5.4.1", "1 draft, 2 to upgrade"],
      ["backlog", "10 forks", "Single drafts", "18 draft"],
      ["backlog", "3 forks", "fix(azure): upgrade core-lib-azure to 3.0.1", "3 quiet"],
      ["backlog", "4 forks", "feat(cimpl): mirror Redis image", "4 quiet"],
      ["backlog", "5 forks", "Add cimpl-standby-* overrides for parallel env", "6 quiet"],
      ["backlog", "9 forks", "Single quiet merge requests", "18 open"],
    ]);
    const ids = rowsOf(given, "open").flatMap(
      (row) => row.groups?.flatMap(({ items }) => items.map(({ id }) => id)) ?? [],
    );
    expect([ids.length, new Set(ids).size]).toEqual([87, 87]);
  });

  it("joins os-core-common 10.0.1 over three titles and says each one's own state", () => {
    const row = rowsOf(input(upstream1116Overlay()), "open").find(
      ({ what }) => what === "os-core-common 10.0.1",
    );
    expect(row && drawnRow(row)).toEqual([
      "3 forks",
      "os-core-common 10.0.1",
      "1+ near merge, 3+ to upgrade",
      "indexer's merge request diffs, indexer's merge status",
    ]);
    expect(row?.names).toEqual(["storage", "indexer", "file"]);
    expect(
      row?.groups?.flatMap(({ items }) =>
        items.map(({ lead, link, title, detail }) => [lead, link?.label, title, detail]),
      ),
    ).toEqual([
      [
        "storage",
        "MR !1252",
        "Fix Storage Blocker and High Sonar findings",
        "near merge · to upgrade",
      ],
      [
        "indexer",
        "MR !1034",
        "Fix Indexer SonarCloud Blocker and High findings",
        "merge status not read · to upgrade",
      ],
      ["file", "MR !767", "Fix null dataset metadata responses", "in review · to upgrade"],
    ]);
  });

  it("counts queued look-alikes with merge commits outside, and one fork's changes as one row", () => {
    expect(drawn(input(everyParent()), "queued")).toEqual([
      ["waiting", "5 forks", "os-core-common 10.0.0", "5 to upgrade", undefined],
      ["waiting", "3 forks", "os-core-common 8.5.0", "3 to upgrade", undefined],
      ["moving", "2 forks", "Update NOTICE", "2 arriving", undefined],
      [
        "moving",
        "4 forks",
        "chore: remove Azure provider and Azure CI/CD",
        "4 arriving",
        undefined,
      ],
      [
        "moving",
        "3 forks",
        "Update NOTICE for Spring Boot 4 dependencies",
        "3 arriving",
        undefined,
      ],
      [
        "moving",
        "2 forks",
        "Update version of release branch to common: 0.30.4-SNAPSHOT",
        "2 arriving",
        undefined,
      ],
      ["moving", "5 forks", "Single changes", "20 queued", undefined],
    ]);
    const unread = named(input(), "queued", "os-core-common 8.5.0");
    expect(unread).toEqual([
      "moving",
      "3 forks",
      "os-core-common 8.5.0",
      "6 queued",
      "workflow's commit parents, crs-conversion's commit parents, unit's commit parents",
    ]);
  });
});

it.each([
  [
    "a fork's merge request list failed",
    () =>
      input(
        everyStatus(),
        failing("radar", ({ source, object }) => source === SEARCH && object === LIST),
      ),
    "open",
    [
      [
        "os-core-common 10.0.1",
        [
          "review",
          "3+ forks",
          "os-core-common 10.0.1",
          "3+ in review, 3+ to upgrade",
          "search's merge requests",
        ],
      ],
      [
        "Single drafts",
        ["backlog", "9+ forks", "Single drafts", "15+ draft", "search's merge requests"],
      ],
      [
        "Upgrade Apache SIS to 1.7",
        ["review", "crs-conversion", "Upgrade Apache SIS to 1.7", "1 in review", undefined],
      ],
    ],
  ],
  [
    "a fork's queue failed",
    () =>
      input(
        everyParent(),
        failing("upstream", ({ source }) => source === SEARCH),
      ),
    "queued",
    [
      [
        "os-core-common 10.0.0",
        [
          "waiting",
          "4+ forks",
          "os-core-common 10.0.0",
          "4+ to upgrade",
          "search's upstream queue",
        ],
      ],
      [
        "Single changes",
        ["moving", "4+ forks", "Single changes", "15+ queued", "search's upstream queue"],
      ],
    ],
  ],
  [
    "a fork's filter failed: only a named group could gain its changes",
    () =>
      input(
        everyParent(),
        failing(
          "radar",
          ({ source, object }) =>
            source === "Azure/osdu-spi-search" && object.endsWith("upstream-filter.yml"),
        ),
      ),
    "queued",
    [
      [
        "os-core-common 10.0.0",
        ["waiting", "4+ forks", "os-core-common 10.0.0", "4+ to upgrade", "search's filter"],
      ],
      ["Update NOTICE", ["moving", "2 forks", "Update NOTICE", "2 arriving", undefined]],
    ],
  ],
  [
    "a fork's sync range was not read",
    () => input(upstream1116Overlay()),
    "synced",
    [
      [
        "Update os-core-common to 10.0.1",
        [
          "history",
          "2+ forks",
          "Update os-core-common to 10.0.1",
          "2+ synced",
          "entitlements's sync range, legal's sync range, schema's sync range, file's sync range, storage's sync range, indexer's sync range, indexer-queue's sync range, unit's sync range, crs-catalog's sync range",
        ],
      ],
    ],
  ],
] as const)("a group is at least when %s", (_, given, stage, rows) => {
  const at = given();
  for (const [what, row] of rows) expect(named(at, stage, what)).toEqual(row);
});

const mr = (
  fork: string,
  title: string,
  readiness: UpstreamMember["readiness"],
  change: Partial<UpstreamMember> = {},
): UpstreamMember => ({
  id: `mr:${fork}:${title}`,
  fork,
  stage: "open",
  title,
  at: "2026-11-16T00:00:00Z",
  link: { kind: "mr", label: "MR !1", url: "https://example.test/1" },
  effect: "arrives",
  key: { kind: "title", value: title.toLowerCase() },
  read: true,
  diff: "read",
  ...(readiness ? { readiness } : {}),
  ...change,
});
const holding = (...members: UpstreamMember[]): UpstreamInput => ({ ...input(), members });
const library = (value: string) =>
  ({ key: { kind: "library", value }, effect: "to upgrade" }) as const;

it.each([
  [
    "two keys never join through a third member",
    [
      mr("file", "Upgrade to 10.0.1", "in review", library("os-core-common 10.0.1")),
      mr("unit", "Upgrade to 10.0.1", "in review"),
      mr("legal", "Other", "in review", library("os-core-common 10.0.1")),
    ],
    [
      ["review", "unit", "Upgrade to 10.0.1", "1 in review", undefined],
      ["review", "2 forks", "os-core-common 10.0.1", "2 in review, 2 to upgrade", undefined],
    ],
  ],
  [
    "titles without a toolchain value stay apart",
    [mr("file", "Upgrade Spring", "in review"), mr("unit", "Upgrade Spring Boot", "in review")],
    [
      ["review", "file", "Upgrade Spring", "1 in review", undefined],
      ["review", "unit", "Upgrade Spring Boot", "1 in review", undefined],
    ],
  ],
  [
    "two of one fork are no group",
    [mr("file", "A", "in review"), mr("file", "A", "in review", { id: "mr:file:2" })],
    [
      ["review", "file", "A", "1 in review", undefined],
      ["review", "file", "A", "1 in review", undefined],
    ],
  ],
  [
    "a group sits with its readiest member",
    [
      mr("file", "A", "quiet"),
      mr("unit", "A", "draft"),
      mr("legal", "A", "in conflict"),
      mr("search", "A", "near merge"),
    ],
    [["near", "4 forks", "A", "1 near merge", undefined]],
  ],
  [
    "an unread status could raise the readiest count",
    [mr("file", "A", "in review"), mr("unit", "A", "not read")],
    [["review", "2 forks", "A", "1+ in review", "unit's merge status"]],
  ],
  [
    "statuses all unread read open",
    [mr("file", "A", "not read"), mr("unit", "A", "not read")],
    [["review", "2 forks", "A", "2 open", "file's merge status, unit's merge status"]],
  ],
  [
    "an unread effect could raise the second pair",
    [
      mr("file", "A", "in review", { effect: "to adapt" }),
      mr("unit", "A", "in review", { effect: "not read", diff: "not read" }),
    ],
    [["review", "2 forks", "A", "2 in review, 1+ to adapt", "unit's merge request diffs"]],
  ],
  [
    "a draft's title drops its marks, and one without them joins it",
    [
      mr("file", "[DRAFT] Draft: A", "draft", { key: titleKey("[DRAFT] Draft: A") }),
      mr("unit", "A", "quiet", { key: titleKey("A"), at: "2026-10-01T00:00:00Z" }),
    ],
    [["backlog", "2 forks", "A", "1 draft", undefined]],
  ],
  [
    "a held member is outside every group",
    [mr("file", "A", "in review"), mr("unit", "A", "in review", { read: false })],
    [["review", "file", "A", "1 in review", undefined]],
  ],
] as const)("%s", (_, members, rows) => {
  expect(drawn(holding(...members), "open")).toEqual(rows);
});

it("names a halt group by its entry and dates a backlog group by its oldest", () => {
  const halt = { key: { kind: "halt", value: "renovate.json" }, effect: "to rule" } as const;
  const [near, draft] = rowsOf(
    holding(
      mr("file", "B", "near merge", halt),
      mr("unit", "C", "near merge", { ...halt, at: "2026-11-01T00:00:00Z" }),
      mr("file", "A", "draft"),
      mr("unit", "A", "draft", { at: "2026-10-01T00:00:00Z" }),
    ),
    "open",
  );
  expect([near?.what, near?.detail, near?.at]).toEqual([
    "renovate.json",
    "file, unit · no filter rule",
    "2026-11-16T00:00:00Z",
  ]);
  expect(draft?.at).toBe("2026-10-01T00:00:00Z");
});

const commit = (
  fork: string,
  title: string,
  effect: UpstreamMember["effect"],
  change: Partial<UpstreamMember> = {},
) => mr(fork, title, undefined, { stage: "queued", effect, merge: false, ...change });

it.each([
  [
    "an action leads",
    [commit("file", "A", "arrives"), commit("unit", "A", "to rule")],
    ["waiting", "2 forks", "A", "1 to rule, 1 arriving", undefined],
  ],
  [
    "nothing to do",
    [commit("file", "A", "dropped"), commit("unit", "A", "arrives")],
    ["moving", "2 forks", "A", "1 arriving, 1 dropped", undefined],
  ],
  [
    "no effect read",
    [
      commit("file", "A", "not read", { diff: "not read" }),
      commit("unit", "A", "not read", { diff: "not read" }),
    ],
    ["moving", "2 forks", "A", "2 queued", "file's commit diffs, unit's commit diffs"],
  ],
  [
    "parents not read: it may be a merge, with no effect of its own",
    [commit("file", "A", "to rule"), commit("unit", "A", "to rule", { merge: undefined })],
    ["waiting", "2 forks", "A", "1+ to rule", "unit's commit parents"],
  ],
  [
    "one effect not read",
    [commit("file", "A", "arrives"), commit("unit", "A", "not read", { diff: "partial" })],
    ["moving", "2 forks", "A", "1+ arriving", "unit's commit diffs"],
  ],
  [
    "a known merge with an unread diff joins nothing",
    [
      commit("file", "A", "to upgrade", library("os-core-common 10.0.0")),
      commit("unit", "B", "to upgrade", library("os-core-common 10.0.0")),
      commit("search", "Merge branch", "not read", { diff: "not read", merge: true }),
    ],
    ["waiting", "2 forks", "os-core-common 10.0.0", "2 to upgrade", undefined],
  ],
] as const)("a queued group's Status: %s", (_, members, row) => {
  expect(drawn(holding(...members), "queued")).toEqual([row]);
});

it("groups synced commits by title, with merge commits outside", () => {
  const facts = upstream1116Overlay();
  const search = facts.upstream.data?.search?.syncRange?.commits;
  const merge = search?.find((one) => one.merge);
  if (!search || !merge) throw new Error("The overlay gives search a merge commit");
  facts.upstream.data?.partition?.syncRange?.commits.push({ ...merge, sha: "f00d" });
  search.push({ ...merge, sha: "beef", title: "Only search", merge: false });
  expect(drawn(input(facts), "synced").map((row) => row.slice(0, 4))).toEqual([
    ["history", "2+ forks", "Update os-core-common to 10.0.1", "2+ synced"],
    ["history", "1+ forks", "Single changes", "1+ synced"],
  ]);
  const [group] = rowsOf(input(facts), "synced");
  expect(
    group?.groups?.flatMap(({ items }) =>
      items.map(({ lead, title, link, at }) => [lead, title, link?.label, at]),
    ),
  ).toEqual([
    [undefined, "partition", "PR #244", "2026-11-16T23:19:44Z"],
    [undefined, "search", "PR #72", "2026-11-10T01:57:49Z"],
  ]);
});

it("a group of synced commits is at least when a fork's history was not read", () => {
  const facts = upstream1116Overlay();
  const reads = {
    ...recorded,
    github: recorded.github?.filter(({ object }) => object !== "Azure/osdu-spi-workflow"),
  };
  expect(named(input(facts, reads), "synced", "Update os-core-common to 10.0.1")?.[4]).toContain(
    "workflow's pull requests",
  );
});

it("says no calm line over a To do row", () => {
  const given = input(everyParent());
  expect(rowsOf(given, "queued")[0]?.status[0]?.word).toBe("to upgrade");
  expect(byChange(given, "queued").calm).toBeUndefined();
});

it("says By fork's passive rows when no change was read", () => {
  const given = input();
  const member = { id: "gate2:file", fork: "file", ids: [], station: "integration" };
  const lines = [{ section: "waiting", what: "Integration PR", status: [], members: [member] }];
  const acting = { ...given, lines: lines as unknown as UpstreamInput["lines"] };
  expect(byChange(acting, "synced").sections.map(({ id }) => id)).toEqual(["history"]);
  expect(drawn(given, "synced")).toHaveLength(12);
  expect(drawn(given, "synced")[0]).toEqual([
    "history",
    "indexer",
    "range not read",
    "1 synced",
    "indexer's sync range",
  ]);
  expect(
    drawn(
      input(
        sweep1116Facts(),
        failing("radar", ({ object }) => object === LIST),
      ),
      "open",
    ),
  ).toEqual([
    [
      "review",
      "13 forks",
      "Merge requests",
      "0+ open",
      expect.stringContaining("partition's merge requests"),
    ],
  ]);
});
