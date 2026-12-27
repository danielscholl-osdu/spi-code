// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import type { UpstreamCount, UpstreamRow } from "@spi-code/contracts";
import { describe, expect, it } from "vitest";
import { type TodayLine, type TodayMember, todayLines } from "../src/brief/lines";
import type { ReadRecord } from "../src/evidence/index";
import type { Facts, PastPrFact, RepoFact } from "../src/facts";
import type { SweepReads } from "../src/sweep/index";
import { upstreamStage } from "../src/upstream/cells";
import { classifyUpstream, type UpstreamSource } from "../src/upstream/classify";
import { syncedSection } from "../src/upstream/synced";
import { upstream1116Overlay } from "./fixtures/upstream-1116-overlay";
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
const FAILED = { failure: "HTTP 502" };
const RETAINED = { retainedFrom: "2026-11-16T12:00:00.000Z" };
const cut = (reason: string) =>
  ({ completeness: { kind: "cut", reason, read: 1, total: 2 } }) as const;
const SEARCH = "Azure/osdu-spi-search";
const PARTITION = "osdu/platform/system/partition";
const RANGE =
  "projects/osdu%2Fplatform%2Fsystem%2Fpartition/repository/compare?from=62df5bab&to=f5cfc2df";

const changing = (
  area: "github" | "runs" | "upstream",
  match: (read: ReadRecord) => boolean,
  change: Partial<ReadRecord>,
): SweepReads => ({
  ...recorded,
  [area]: recorded[area]?.map((read) => (match(read) ? { ...read, ...change } : read)),
});
const github = (change: Partial<ReadRecord>) =>
  changing("github", ({ object }) => object === SEARCH, change);
const ranged = (change: Partial<ReadRecord>): SweepReads => ({
  ...recorded,
  upstream: [
    ...(recorded.upstream ?? []),
    {
      source: "sync-range",
      object: RANGE,
      observedAt: "2026-11-17T01:06:12.682Z",
      completeness: { kind: "complete" },
      ...change,
    },
  ],
});

function source(facts: Facts, reads: SweepReads = recorded): UpstreamSource {
  return {
    model: sweep1116Model(facts),
    facts,
    reads,
    context: sweep1116Context,
    now: SWEEP_1116_NOW,
    lines: [],
  };
}
const section = (given: UpstreamSource) => syncedSection(classifyUpstream(given));
const stage = (given: UpstreamSource) => upstreamStage("synced", section(given), { sections: [] });

const text = ({ n, atLeast }: UpstreamCount) => `${n}${atLeast ? "+" : ""}`;
const whatOf = ({ what }: UpstreamRow) =>
  typeof what === "string" ? what : `${text(what.count)} ${what.word}`;
const drawn = (given: UpstreamSource) =>
  section(given).fork.sections.flatMap(({ id, rows }) =>
    rows.map((row) => [
      id,
      "fork" in row.where
        ? row.where.fork
        : "figure" in row.where
          ? `${text(row.where.figure.count)} ${row.where.figure.word}`
          : row.where.text,
      whatOf(row),
      row.status.map(({ count, word }) => `${text(count)} ${word}`).join(", "),
      row.gaps?.map((gap) => gap.text).join(", "),
    ]),
  );
const cellOf = (given: UpstreamSource) => {
  const { cell } = stage(given);
  return [
    cell.tone,
    `${text(cell.value.count)} ${cell.value.word}`,
    cell.sub
      .map((part) => ("text" in part ? part.text : `${text(part.count)} ${part.word}`))
      .join(" · "),
    cell.gaps.map((gap) => gap.text).join(", "),
  ];
};

const past = (facts: Facts, repo: string): PastPrFact[] =>
  facts.github.data?.repos[repo]?.pastPrs ?? [];

describe("Synced on the 16 Nov sweep", () => {
  const facts = sweep1116Facts();
  const given = source(facts);
  const lines = todayLines(
    given.model,
    sweep1116Items(given.model),
    SWEEP_1116_NOW,
    sweep1116Context,
    {
      facts,
      reads: recorded,
    },
  );

  it("draws Today's Integration members by id and Status, then the other forks' syncs", () => {
    const { fork } = section({ ...given, lines });
    expect(
      fork.sections[0]?.rows.map((row) => [
        row.id,
        whatOf(row),
        row.status.map(({ count, word, section }) => [text(count), word, section]),
        row.members,
        row.link?.label,
      ]),
    ).toEqual([
      [
        "gate2:indexer-queue",
        "Deploy lane",
        [["1", "failing", "waiting"]],
        ["gate2:indexer-queue"],
        "PR #67",
      ],
      ["gate2:legal", "Deploy lane", [["1", "failing", "waiting"]], ["gate2:legal"], "PR #90"],
      [
        "gate2:entitlements",
        "Deploy lane",
        [["1", "failing", "waiting"]],
        ["gate2:entitlements"],
        "PR #152",
      ],
      ["gate2:schema", "Deploy lane", [["1", "failing", "waiting"]], ["gate2:schema"], "PR #104"],
      ["gate2:indexer", "Deploy lane", [["1", "failing", "waiting"]], ["gate2:indexer"], "PR #73"],
      [
        "gate2:storage",
        "Validation Summary",
        [["1", "failing", "waiting"]],
        ["gate2:storage"],
        "PR #83",
      ],
      [
        "lane-deploy:partition",
        "Environment lane",
        [["1", "failed", "waiting"]],
        ["lane-deploy:partition"],
        "deployment FAILURE",
      ],
      [
        "gate2:search",
        "Integration PR",
        [["1", "to approve", "waiting"]],
        ["gate2:search"],
        "PR #76",
      ],
    ]);
    expect(drawn({ ...given, lines }).slice(8)).toEqual([
      ["history", "file", "range not read", "1 synced", "file's sync range"],
      ["history", "crs-catalog", "range not read", "1 synced", "crs-catalog's sync range"],
      ["history", "unit", "range not read", "1 synced", "unit's sync range"],
      ["history", "2 forks", "Upstream sync", "0 synced", undefined],
    ]);
    expect(cellOf({ ...given, lines })).toEqual([
      "warn",
      "6 failing",
      "1 to approve · 1 failed",
      "",
    ]);
    expect(stage({ ...given, lines }).chips).toEqual({
      blocked: { n: 0, atLeast: false },
      todo: { n: 8, atLeast: false },
    });
    expect(JSON.stringify(fork)).not.toContain("on main");
  });

  it("counts every sync the history proves, whatever was read of its range", () => {
    expect(cellOf(given)).toEqual(["ok", "11 synced", "last 14d", ""]);
    expect(section(given).fork.calm).toBe("clear");
    expect(drawn(given).map(([, fork]) => fork)).toEqual([
      "indexer",
      "schema",
      "entitlements",
      "legal",
      "partition",
      "storage",
      "file",
      "search",
      "indexer-queue",
      "crs-catalog",
      "unit",
      "2 forks",
    ]);
  });
});

/** Search's history as a full page that reaches back only to 8 November. */
const shortHistory = (facts: Facts) => {
  const list = past(facts, SEARCH);
  const filler = list.find(({ head }) => !head.startsWith("sync/")) as PastPrFact;
  const kept = list.filter((pr) => Date.parse(pr.updatedAt ?? "") > Date.parse("2026-11-08"));
  while (kept.length < 99)
    kept.push({ ...filler, number: 10_000 + kept.length, updatedAt: "2026-11-12T00:00:00Z" });
  kept.push({ ...filler, number: 20_000, updatedAt: "2026-11-08T12:00:00Z" });
  list.splice(0, list.length, ...kept);
};
const deployed = (...states: string[]) =>
  states.map((state) => ({ createdAt: "2026-11-16T00:00:00Z", state }));
const none = (_: ReturnType<typeof sweep1116Facts>) => {};

it.each([
  [
    "search's GitHub read failed",
    github(FAILED),
    none,
    [undefined, "10+ synced", "last 14d", "search's pull requests, search's issues"],
    ["? ", "search's pull requests"],
  ],
  [
    "it was retained",
    github(RETAINED),
    none,
    [undefined, "10+ synced", "last 14d", "search's pull requests, search's issues"],
    ["? ", "search's pull requests"],
  ],
  [
    "it was inferred",
    github({ inferred: true }),
    none,
    [undefined, "10+ synced", "last 14d", "search's pull requests, search's issues"],
    ["? ", "search's pull requests"],
  ],
  [
    "its record is missing",
    { ...recorded, github: recorded.github?.filter(({ object }) => object !== SEARCH) },
    none,
    [undefined, "10+ synced", "last 14d", "search's pull requests, search's issues"],
    ["? ", "search's pull requests"],
  ],
  [
    "a second record of it failed",
    {
      ...recorded,
      github: [
        ...(recorded.github ?? []),
        ...(recorded.github ?? [])
          .filter(({ object }) => object === SEARCH)
          .map((read) => ({ ...read, ...FAILED })),
      ],
    },
    none,
    [undefined, "10+ synced", "last 14d", "search's pull requests, search's issues"],
    ["? ", "search's pull requests"],
  ],
  [
    "its past pull requests were cut",
    github(cut("pastPrs page limit")),
    none,
    [undefined, "10+ synced", "last 14d", "search's sync history"],
    ["? ", "search's sync history"],
  ],
  [
    "its open pull requests were cut",
    github(cut("pullRequests page limit")),
    none,
    [undefined, "11 synced", "last 14d", "search's pull requests"],
    ["1", "search's sync range"],
  ],
  [
    "its open pull requests were not read",
    recorded,
    (facts: Facts) => Object.assign(facts.github.data?.repos[SEARCH] ?? {}, { prsUnread: true }),
    [undefined, "11 synced", "last 14d", "search's pull requests"],
    ["1", "search's sync range"],
  ],
  [
    "its issues were not read",
    recorded,
    (facts: Facts) => Object.assign(facts.github.data?.repos[SEARCH] ?? {}, { issuesUnread: true }),
    [undefined, "11 synced", "last 14d", "search's issues"],
    ["1", "search's sync range"],
  ],
  [
    "its runs failed",
    changing("runs", ({ source }) => source === SEARCH, FAILED),
    none,
    [undefined, "11 synced", "last 14d", "search's runs"],
    ["1", "search's sync range"],
  ],
  [
    "its history does not reach back 14 days",
    recorded,
    shortHistory,
    [undefined, "11+ synced", "last 14d", "search's sync history"],
    ["1+", "search's sync history, search's sync range"],
  ],
  ...(
    [
      ["its deployments were cut before any result", "capped", ["PENDING"], true],
      ["its deployments were cut after the latest result", "capped", ["PENDING", "SUCCESS"], false],
      ["its deployments were saved empty, with no read of them", undefined, [], true],
    ] as const
  ).map(
    ([name, deploymentRead, states, missed]) =>
      [
        name,
        recorded,
        (facts: Facts) =>
          Object.assign(facts.github.data?.repos[SEARCH] ?? {}, {
            deploymentRead,
            deployments: deployed(...states),
          }),
        [missed ? undefined : "ok", "11 synced", "last 14d", missed ? "search's deployments" : ""],
        ["1", "search's sync range"],
      ] as const,
  ),
  [
    "its open pull requests and its deployments were each not read",
    recorded,
    (facts: Facts) =>
      Object.assign(facts.github.data?.repos[SEARCH] ?? {}, {
        prsUnread: true,
        deploymentRead: "unread",
      }),
    [undefined, "11 synced", "last 14d", "search's pull requests, search's deployments"],
    ["1", "search's sync range"],
  ],
  [
    "GitLab failed",
    changing("upstream", () => true, FAILED),
    none,
    ["ok", "11 synced", "last 14d", ""],
    ["1", "search's sync range"],
  ],
] as const)("keeps the sync count honest when %s", (_, reads, change, cell, [n, gaps]) => {
  const facts = sweep1116Facts();
  change(facts);
  const given = source(facts, reads);
  expect(cellOf(given)).toEqual(cell);
  const row = drawn(given).find(([, fork]) => fork === "search");
  expect(row?.slice(3)).toEqual([n === "? " ? "0+ synced" : `${n} synced`, gaps]);
  expect(section(given).fork.calm).toBe(cell[0] === "ok" ? "clear" : "partial");
});

it("says once that no fork's syncs were read", () => {
  const facts = sweep1116Facts();
  facts.github.error = "HTTP 502";
  const given = source(
    facts,
    changing("github", () => true, FAILED),
  );
  expect(drawn(given).map((row) => row.slice(0, 4))).toEqual([
    ["history", "13 forks", "Upstream sync", "0+ synced"],
  ]);
  expect(cellOf(given).slice(0, 3)).toEqual([undefined, "0+ synced", "last 14d"]);
});

const overlay = (change: (facts: Facts) => void = none) => {
  const facts = upstream1116Overlay();
  change(facts);
  return facts;
};
const partitionRange = (facts: Facts) => {
  const range = facts.upstream.data?.partition?.syncRange;
  if (!range) throw new Error("The overlay gives partition a range");
  return range;
};
const branch = (change: Partial<ReadRecord>) =>
  changing("upstream", ({ source }) => source === PARTITION, change);

it.each<["github" | "upstream", what: string, synced: string, marks: string | undefined]>([
  ["github", "every count it could raise", "11+ synced", "partition's pull requests"],
  ["upstream", "nothing, as a range is between two fixed commits", "11 synced", undefined],
])("%s put off marks %s", (area, _, synced, marks) => {
  const reads: SweepReads = {
    ...ranged({}),
    [area]: [
      ...(ranged({})[area] ?? []),
      {
        source: area,
        object: area,
        observedAt: "2026-11-17T01:00:00.000Z",
        completeness: { kind: "complete" },
        failure: "Read deferred: insufficient budget",
      },
    ],
  };
  const whole = source(overlay(), ranged({}));
  const given = source(overlay(), reads);
  const figures = (rows: ReturnType<typeof drawn>) =>
    rows.map(([id, fork, what, status]) => [id, fork, what, status?.replaceAll("+", "")]);
  const rowOf = (of: UpstreamSource, name: string) => drawn(of).find(([, fork]) => fork === name);
  expect(cellOf(whole)[1]).toBe("11 synced");
  expect(cellOf(given)[1]).toBe(synced);
  expect(rowOf(given, "partition")?.[2]).toBe(rowOf(whole, "partition")?.[2]);
  expect(rowOf(given, "partition")?.[4]).toBe(marks);
  expect(figures(drawn(given)).slice(0, 11)).toEqual(figures(drawn(whole)).slice(0, 11));
});

it.each([
  ["its own record is read", ranged({}), overlay(), "1 commit", undefined],
  ["the sweep kept the fact and dropped the record", recorded, overlay(), "1 commit", undefined],
  ["its own record failed", ranged(FAILED), overlay(), "range not read", "partition's sync range"],
  [
    "its own record was cut",
    ranged(cut("timeout")),
    overlay(),
    "range not read",
    "partition's sync range",
  ],
  [
    "the fork's frame was retained",
    branch(RETAINED),
    overlay(),
    "range not read",
    "partition's sync range",
  ],
  [
    "it is another sync's",
    recorded,
    overlay((facts) => {
      partitionRange(facts).pr = 229;
    }),
    "range not read",
    "partition's sync range",
  ],
  [
    "its parents were not read",
    recorded,
    overlay((facts) => {
      for (const commit of partitionRange(facts).commits) delete commit.merge;
    }),
    "1 commit",
    "partition's commit parents",
  ],
  [
    "both syncs name one upstream commit",
    recorded,
    overlay((facts) => {
      const before = past(facts, "Azure/osdu-spi-partition").find(({ number }) => number === 229);
      if (before) before.title = "⬆️ Sync with upstream f5cfc2df";
      Object.assign(partitionRange(facts), { fromSha: "f5cfc2df", commits: [] });
    }),
    "0 commits",
    undefined,
  ],
] as const)("reads a sync's range when %s", (_, reads, facts, what, gaps) => {
  const given = source(facts, reads);
  expect(
    drawn(given)
      .find(([, fork]) => fork === "partition")
      ?.slice(2),
  ).toEqual([what, "1 synced", gaps]);
  expect(cellOf(given).slice(1)).toEqual(["11 synced", "last 14d", ""]);
});

it("opens a sync on its commits, newest first, and counts its merge commits apart", () => {
  const search = section(source(overlay())).fork.sections[0]?.rows.find(
    ({ id }) => id === "upstream:synced:search",
  );
  expect([search && whatOf(search), search?.detail]).toEqual([
    "2 commits",
    "Update os-core-common to 10.0.1",
  ]);
  expect(
    search?.groups?.map(({ label, count, items }) => [
      label,
      count && text(count),
      items.map(({ link, title, detail }) => [link?.label, title, detail]),
    ]),
  ).toEqual([
    [
      "Commits between sync targets",
      "1",
      [["c0de000", "Update os-core-common to 10.0.1", undefined]],
    ],
    ["Merge commits", "1", []],
  ]);
});

type Held = [id: string, fork: string, station?: TodayMember["station"], kind?: "pr" | "issue"];
const line = (
  held: TodayLine["section"],
  word: string,
  what: string,
  detail: string | undefined,
  ...members: Held[]
): TodayLine => ({
  id: `${held}:${members[0]?.[0]}`,
  section: held,
  subject: "",
  headline: what,
  what,
  ...(detail ? { detail } : {}),
  status: [{ n: members.length, word }],
  cause: "",
  effect: "",
  steps: [],
  members: members.map(([id, fork, station = "integration", kind = "pr"]) => ({
    id,
    ids: [id],
    fork,
    station,
    primary: { kind, label: "PR #1", url: "https://example.test/1" },
    cause: "",
    effect: "",
    steps: [],
    evidence: { links: [] } as unknown as TodayMember["evidence"],
  })),
});

it.each([
  [
    "a stopped cascade over a failing PR is one row, with each pair in its own section",
    [
      line("waiting", "failing", "Integration PR", "deploy lane", ["gate2:file", "file"]),
      line("blocked", "stopped", "Cascade", undefined, [
        "cascade:file",
        "file",
        "integration",
        "issue",
      ]),
    ],
    ["bad", "1 stopped", "1 failing"],
    [1, 1],
    [
      [
        "cascade:file",
        "Cascade",
        "1 stopped blocked, 1 failing waiting",
        "upstream:synced:file, gate2:file",
        undefined,
      ],
    ],
  ],
  [
    "a merge conflict is a stopped integration and keeps Today's word",
    [line("blocked", "failed", "Upstream sync", "merge conflict", ["conflict:file", "file"])],
    ["bad", "1 stopped", "11 synced · last 14d"],
    [1, 0],
    [["conflict:file", "Merge conflict", "1 failed blocked", "upstream:synced:file", undefined]],
  ],
  [
    "a PR failing on a blocked lane stays amber",
    [
      line(
        "blocked",
        "failing",
        "Integration PRs",
        "deploy lane",
        ["gate2:file", "file"],
        ["gate2:unit", "unit"],
      ),
    ],
    ["warn", "2 failing", "11 synced · last 14d"],
    [2, 0],
    [
      ["gate2:file", "deploy lane", "1 failing blocked", "upstream:synced:file", undefined],
      ["gate2:unit", "deploy lane", "1 failing blocked", "upstream:synced:unit", undefined],
    ],
  ],
  [
    "a cascade that did not start is stopped and not red",
    [
      line("waiting", "stopped", "Cascade", undefined, [
        "cascade-missed:file",
        "file",
        "integration",
        "issue",
      ]),
    ],
    ["warn", "1 stopped", "11 synced · last 14d"],
    [0, 1],
    [["cascade-missed:file", "Cascade", "1 stopped waiting", "upstream:synced:file", undefined]],
  ],
  [
    "a third member of one fork stays on its row, named on hover, and counts",
    [
      line("blocked", "stopped", "Cascade", undefined, [
        "cascade:file",
        "file",
        "integration",
        "issue",
      ]),
      line("blocked", "failed", "Upstream sync", "merge conflict", ["conflict:file", "file"]),
      line("waiting", "to approve", "Integration PR", undefined, ["gate2:file", "file"]),
    ],
    ["bad", "2 stopped", "1 to approve"],
    [2, 1],
    [
      [
        "cascade:file",
        "Cascade",
        "1 stopped blocked, 1 failed blocked",
        "upstream:synced:file, conflict:file, gate2:file",
        "1 stopped · 1 failed · 1 to approve",
      ],
    ],
  ],
  [
    "another station's member and one of no fork are not Synced's",
    [
      line("waiting", "to review", "Sync PR", undefined, ["gate1:file", "file", "sync"]),
      line("blocked", "failed", "Environment lane", undefined, ["stack:lanes", "Environment"]),
    ],
    ["ok", "11 synced", "last 14d"],
    [0, 0],
    [],
  ],
] as const)("%s", (_, lines, cell, [blocked, todo], rows) => {
  const given = { ...source(sweep1116Facts()), lines: lines as unknown as TodayLine[] };
  expect(cellOf(given).slice(0, 3)).toEqual(cell);
  expect(stage(given).chips).toEqual({
    blocked: { n: blocked, atLeast: false },
    todo: { n: todo, atLeast: false },
  });
  const { sections } = section(given).fork;
  expect(
    sections
      .filter(({ id }) => id !== "history")
      .flatMap((one) => one.rows)
      .map((row) => [
        row.id,
        whatOf(row),
        row.status
          .map(({ count, word, section }) => `${text(count)} ${word} ${section}`)
          .join(", "),
        (row.ids ?? []).join(", "),
        row.split,
      ]),
  ).toEqual(rows);
  const acting = new Set(
    lines
      .flatMap(({ members }) => members)
      .filter(({ station }) => station === "integration")
      .map(({ fork }) => fork),
  );
  for (const row of sections.filter(({ id }) => id !== "history").flatMap((one) => one.rows))
    expect(row.members, row.id).toEqual([row.id, ...(row.ids?.slice(1) ?? [])]);
  const synced = sections.find(({ id }) => id === "history")?.rows ?? [];
  expect(synced.filter(({ where }) => "fork" in where && acting.has(where.fork))).toEqual([]);
});

const kept = (repo: string, list: "pullRequests" | "issues", change: Partial<ReadRecord>) => ({
  ...recorded,
  github: [
    ...(recorded.github ?? []),
    {
      source: "github-list",
      object: `${repo}@${list}`,
      observedAt: "2026-11-17T01:06:12.682Z",
      completeness: { kind: "complete" as const },
      ...change,
    },
  ],
});
const unread = (change: Partial<RepoFact>) => (facts: Facts) =>
  Object.assign(facts.github.data?.repos[SEARCH] ?? {}, change);
const runsOf = (repo: string, change: Partial<ReadRecord>) =>
  changing("runs", ({ source }) => source === repo, change);

/** file's integration PR fails and unit's deploy failed, with one source of another fork not read. */
it.each([
  ["nothing is unread", recorded, none, "1 failing", "1 failed", "0", "2"],
  [
    "search's pull requests",
    kept(SEARCH, "pullRequests", FAILED),
    none,
    "1+ failing",
    "1+ failed",
    "0+",
    "2+",
  ],
  ["search's issues", kept(SEARCH, "issues", FAILED), none, "1 failing", "1 failed", "0+", "2+"],
  [
    "search's issues, cut",
    kept(SEARCH, "issues", cut("issues")),
    none,
    "1 failing",
    "1 failed",
    "0+",
    "2+",
  ],
  ["search's runs", runsOf(SEARCH, FAILED), none, "1 failing", "1 failed", "0", "2+"],
  [
    "search's deployments",
    recorded,
    unread({ deploymentRead: "unread" }),
    "1 failing",
    "1+ failed",
    "0",
    "2+",
  ],
  [
    "search's deployments, cut before any result",
    recorded,
    unread({ deploymentRead: "capped", deployments: deployed("PENDING") }),
    "1 failing",
    "1+ failed",
    "0",
    "2+",
  ],
  ["search's sync history", recorded, shortHistory, "1 failing", "1 failed", "0", "2+"],
] as const)(
  "raises only what the source could hold: %s",
  (_, reads, change, value, sub, blocked, todo) => {
    const facts = sweep1116Facts();
    change(facts);
    const lines = [
      line("waiting", "failing", "Integration PR", "deploy lane", ["gate2:file", "file"]),
      line("waiting", "failed", "Environment lane", undefined, ["lane-deploy:unit", "unit"]),
    ];
    const given = { ...source(facts, reads), lines };
    expect(cellOf(given).slice(0, 3)).toEqual(["warn", value, sub]);
    const { chips } = stage(given);
    expect([text(chips.blocked), text(chips.todo)]).toEqual([blocked, todo]);
  },
);

it.each([
  ["read", recorded, "1 stopped", "1", undefined],
  ["cut", kept(SEARCH, "issues", cut("issues")), "1+ stopped", "1+", "search's issues"],
] as const)(
  "marks a conflict whose issue list was %s, and keeps its own count",
  (_, reads, value, chip, gaps) => {
    const lines = [
      line("blocked", "failed", "Upstream sync", "merge conflict", [
        "conflict:search",
        "search",
        "integration",
        "issue",
      ]),
    ];
    const given = { ...source(sweep1116Facts(), reads), lines };
    const [row] = section(given).fork.sections[0]?.rows ?? [];
    expect([
      row?.id,
      row?.status.map(({ count, word }) => `${text(count)} ${word}`).join(", "),
      row?.gaps?.map((gap) => gap.text).join(", "),
    ]).toEqual(["conflict:search", "1 failed", gaps]);
    expect([cellOf(given)[1], text(stage(given).chips.blocked)]).toEqual([value, chip]);
  },
);

it.each([
  ["failing", "deploy lane", "stack:lanes", "Deploy lane"],
  ["to approve", "branch to update first", undefined, "Branch to update first"],
  ["failing", "codeql", undefined, "codeql"],
  ["to upgrade", "os-core-common", undefined, "os-core-common"],
])("prints Today's %s detail %s in sentence case unless it is a name", (word, detail, by, what) => {
  const one = line("waiting", word, "Integration PR", detail, ["gate2:file", "file"]);
  const members = one.members.map((member) => ({ ...member, ...(by ? { blockedBy: by } : {}) }));
  const given = { ...source(sweep1116Facts()), lines: [{ ...one, members }] };
  expect(section(given).fork.sections[0]?.rows.map(whatOf)).toEqual([what]);
});

/** Search holds a member of each kind; only those whose own source was read count. */
it.each([
  [
    "all are read",
    recorded,
    none,
    "cascade:search",
    "1 stopped, 1 to approve",
    undefined,
    "1 stopped",
  ],
  [
    "its pull requests were kept",
    kept(SEARCH, "pullRequests", RETAINED),
    none,
    "cascade:search",
    "1 stopped, 1 failed",
    "search's pull requests",
    "1+ stopped",
  ],
  [
    "its issues were kept",
    kept(SEARCH, "issues", RETAINED),
    none,
    "gate2:search",
    "1 to approve, 1 failed",
    "search's issues",
    "1 to approve",
  ],
  [
    "its whole repository was kept",
    github(RETAINED),
    none,
    "upstream:synced:search",
    "0+ synced",
    "search's pull requests, search's issues",
    "10+ synced",
  ],
] as const)(
  "a kept Today member is in no count and keeps its id: %s",
  (_, reads, change, id, status, gaps, value) => {
    const facts = sweep1116Facts();
    change(facts);
    const lines = [
      line("blocked", "stopped", "Cascade", undefined, [
        "cascade:search",
        "search",
        "integration",
        "issue",
      ]),
      line("waiting", "to approve", "Integration PR", undefined, ["gate2:search", "search"]),
      line("waiting", "failed", "Environment lane", undefined, ["lane-deploy:search", "search"]),
    ];
    const given = { ...source(facts, reads), lines };
    const row = section(given)
      .fork.sections.flatMap(({ rows }) => rows)
      .find(({ where }) => "fork" in where && where.fork === "search");
    expect([
      row?.id,
      row?.status.map(({ count, word }) => `${text(count)} ${word}`).join(", "),
      row?.gaps?.map((gap) => gap.text).join(", "),
    ]).toEqual([id, status, gaps]);
    expect(cellOf(given)[1]).toBe(value);
    expect([row?.id, ...(row?.ids ?? [])]).toEqual(
      expect.arrayContaining(["cascade:search", "gate2:search", "lane-deploy:search"]),
    );
  },
);

it.each([
  ["search's sync waits", recorded, [], ["Waiting for cascade on search."]],
  [
    "its runs were not read",
    changing("runs", ({ source }) => source === SEARCH, FAILED),
    [],
    undefined,
  ],
  ["its pull requests were not read", github(FAILED), [], undefined],
  ["its past pull requests were cut", github(cut("pastPrs page limit")), [], undefined],
  ["the wait is an older sync's", recorded, [], undefined, 71 as number],
  [
    "Today already has its row",
    recorded,
    [
      line("waiting", "stopped", "Cascade", undefined, [
        "cascade-missed:search",
        "search",
        "integration",
        "issue",
      ]),
    ],
    undefined,
  ],
] as const)(
  "a passive cascade wait is a figure and no row: %s",
  (_, reads, lines, notes, number = 72) => {
    const given = { ...source(sweep1116Facts(), reads), lines };
    const fork = given.model.upstream.forks.find(({ service }) => service === "search");
    Object.assign(fork ?? {}, {
      phase: "merged",
      syncMerged: { number, url: "https://example.test/72", at: "2026-11-17T01:02:00Z" },
    });
    expect(section(given).notes).toEqual(notes);
    expect(drawn(given).filter(([, , what]) => /cascade/i.test(String(what))).length).toBe(
      lines.length,
    );
  },
);
