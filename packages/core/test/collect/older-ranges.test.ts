// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import {
  type OlderRangeInput,
  readOlderRanges,
  type UpstreamCompares,
} from "../../src/collect/upstream.js";
import { fleetOf, PAST_PR_PAGE } from "../../src/config.js";
import { type CoreContext, createContext } from "../../src/context.js";
import type { ReadRecord } from "../../src/evidence/index.js";
import { RecordingExec } from "../../src/exec/recording.js";
import type { Facts, PastPrFact, RepoFact, SyncRangeRead } from "../../src/facts.js";
import { Glab } from "../../src/forge.js";
import sweep1106 from "../fixtures/upstream-1106.json";
import recorded from "../fixtures/upstream-1116-ranges.json";
import { FIXTURE_NOW } from "../harness.js";
import { sweep1116Context, sweep1116Facts } from "../sweep-1116.js";

type Compare = { commits: object[]; compare_timeout?: boolean };
const complete = { kind: "complete" as const };
const github = (repo: string, edit: Partial<ReadRecord> = {}): ReadRecord => ({
  source: "github",
  object: repo,
  observedAt: FIXTURE_NOW.toISOString(),
  completeness: complete,
  ...edit,
});

async function older(
  ctx: CoreContext,
  input: Pick<OlderRangeInput, "repos"> & Partial<OlderRangeInput>,
  answer: (path: string) => Compare | undefined,
) {
  const calls: string[] = [];
  const exec = new RecordingExec(
    async (_cmd, args) => {
      const path = args.at(-1) ?? "";
      calls.push(path);
      const data = answer(path);
      return data
        ? { stdout: JSON.stringify(data), stderr: "", exit: 0 }
        : { stdout: "", stderr: "compare unavailable", exit: 1 };
    },
    () => {},
  );
  const ranges = await readOlderRanges(
    new Glab(exec),
    {
      githubReads: Object.keys(input.repos).map((repo) => github(repo)),
      githubFailed: false,
      compares: {},
      kept: undefined,
      asks: () => true,
      ...input,
    },
    ctx,
  );
  return { ranges, calls };
}

const answers = new Map(
  Object.entries(recorded).map(([key, compare]) => {
    const [fork, range] = key.split(":");
    const [from, to] = range?.split("...") ?? [];
    const upstream = sweep1116Context.fleet.forks.find(({ id }) => id === fork)?.upstream ?? "";
    const path = `projects/${encodeURIComponent(upstream)}/repository/compare?from=${from}&to=${to}`;
    return [path, compare];
  }),
);

test("16 Nov reads each older sync's own commits in seven calls, and none again", async () => {
  const repos = sweep1116Facts().github.data?.repos ?? {};
  const first = await older(sweep1116Context, { repos }, (path) => answers.get(path));
  expect(first.calls.sort()).toEqual([...answers.keys()].sort());
  expect(first.calls).toHaveLength(7);
  const said = Object.entries(first.ranges).flatMap(([fork, ranges]) =>
    ranges.map(({ pr, fromSha, toSha, commits }) => [
      `${fork} #${pr}`,
      commits?.map(({ sha }) => sha),
      fromSha === toSha
        ? []
        : recorded[`${fork}:${fromSha}...${toSha}` as keyof typeof recorded].commits.map(
            ({ id }) => id,
          ),
    ]),
  );
  expect(said.map(([name]) => name).sort()).toEqual([
    "entitlements #126",
    "file #88",
    "file #96",
    "legal #69",
    "partition #225",
    "partition #229",
    "schema #84",
    "search #52",
    "search #56",
    "storage #58",
  ]);
  for (const [name, commits, own] of said) expect(commits, String(name)).toEqual(own);
  const second = await older(sweep1116Context, { repos, kept: first.ranges }, () => undefined);
  expect(second.calls).toEqual([]);
  expect(second.ranges).toEqual(first.ranges);
});

test("6 Nov asks thirteen times, and none again", async () => {
  const facts = sweep1106 as unknown as Facts;
  const repos = facts.github.data?.repos ?? {};
  const ctx = createContext({
    fleet: sweep1116Context.fleet,
    clock: { now: () => new Date(facts.sweep?.at ?? "") },
  });
  const first = await older(ctx, { repos }, () => ({ commits: [] }));
  expect(first.calls).toHaveLength(13);
  const second = await older(ctx, { repos, kept: first.ranges }, () => undefined);
  expect(second.calls).toEqual([]);
});

const repo = "Azure/osdu-spi-partition";
const ctx = createContext({
  fleet: fleetOf([{ id: "partition", repo, upstream: "osdu/partition" }]),
  clock: { now: () => FIXTURE_NOW },
});
const sync = (number: number, sha: string, mergedAt: string): PastPrFact => ({
  number,
  title: `⬆️ Sync with upstream ${sha}`,
  url: `https://github.test/pull/${number}`,
  head: `sync/upstream-${number}`,
  base: "fork_upstream",
  createdAt: mergedAt,
  updatedAt: mergedAt,
  mergedAt,
});
const NEWEST = sync(30, "cccccccc", "2026-10-10T12:00:00Z");
const OLDER = sync(20, "bbbbbbbb", "2026-10-08T12:00:00Z");
const BASE = sync(10, "aaaaaaaa", "2026-09-20T12:00:00Z");
const path = "projects/osdu%2Fpartition/repository/compare?from=aaaaaaaa&to=bbbbbbbb";
const cacheKey = "osdu%2Fpartition:aaaaaaaa...bbbbbbbb";
const raw = {
  id: "bbbbbbbb01",
  title: "Fix cursor paging",
  created_at: "2026-10-07T00:00:00Z",
  web_url: "https://gitlab.test/c",
  parent_ids: ["one"],
};
const commit = {
  sha: raw.id,
  title: raw.title,
  at: raw.created_at,
  url: raw.web_url,
  merge: false,
  parents: raw.parent_ids,
};
const key = {
  pr: 20,
  mergedAt: "2026-10-08T12:00:00Z",
  fromSha: "aaaaaaaa",
  toSha: "bbbbbbbb",
};
const read: ReadRecord = {
  source: "sync-range",
  object: path,
  observedAt: FIXTURE_NOW.toISOString(),
  completeness: complete,
};
const good: SyncRangeRead = { ...key, commits: [commit], read };
const failed: SyncRangeRead = { ...key, read: { ...read, failure: "HTTP 504" } };
const elsewhere: ReadRecord = { ...read, object: path.replace("partition", "former") };
const unnamed = { past: [NEWEST, { ...OLDER, title: "Sync" }, BASE] };
const expired = { mergedAt: "2026-09-20T00:00:00Z" };
const marker = { sha: "cccccccc".padEnd(40, "0"), at: "" };
const filler = (updatedAt: string): PastPrFact[] =>
  Array.from({ length: PAST_PR_PAGE - 3 }, (_row, at) => {
    const { mergedAt: _merged, ...row } = sync(900 + at, "dddddddd", updatedAt);
    return { ...row, title: "Other", base: "main", head: "other" };
  });

interface Row {
  what: string;
  past?: PastPrFact[] | null;
  read?: Partial<ReadRecord> | null;
  areaFailed?: boolean;
  compares?: UpstreamCompares;
  kept?: SyncRangeRead[];
  asks?: boolean;
  answer?: Compare;
  range?: SyncRangeRead | undefined;
  /** What stays beside the range the row asks about. */
  rest?: SyncRangeRead[];
  calls: 0 | 1;
}
const table: Row[] = [
  { what: "a complete compare", answer: { commits: [raw] }, range: good, calls: 1 },
  {
    what: "a compare without parents",
    answer: { commits: [{ ...raw, parent_ids: undefined }] },
    range: {
      ...good,
      commits: [{ sha: commit.sha, title: commit.title, at: commit.at, url: commit.url }],
    },
    calls: 1,
  },
  {
    what: "a compare that timed out",
    answer: { commits: [raw], compare_timeout: true },
    range: {
      ...key,
      read: {
        ...read,
        completeness: {
          kind: "cut",
          reason: "GitLab compare timed out; total is a lower bound",
          read: 1,
          total: 2,
        },
      },
    },
    calls: 1,
  },
  {
    what: "a failed compare",
    range: { ...key, read: { ...read, failure: expect.stringContaining("compare unavailable") } },
    calls: 1,
  },
  { what: "a read range", kept: [good], range: good, calls: 0 },
  {
    what: "a failed one, asked again",
    kept: [failed],
    answer: { commits: [raw] },
    range: good,
    calls: 1,
  },
  { what: "a failed one, not asked now", kept: [failed], asks: false, range: failed, calls: 0 },
  { what: "none kept, not asked now", asks: false, calls: 0 },
  { what: "a read range, not asked now", kept: [good], asks: false, range: good, calls: 0 },
  ...(["pr", "fromSha", "toSha"] as const).map((part): Row => {
    const other = { ...good, [part]: part === "pr" ? 21 : "eeeeeeee" };
    return {
      what: `a kept range with another ${part}`,
      kept: [other],
      answer: { commits: [raw] },
      range: good,
      rest: [other],
      calls: 1,
    };
  }),
  {
    what: "a range read from the fork's former project",
    kept: [{ ...good, read: elsewhere }],
    answer: { commits: [{ ...raw, title: "Now" }] },
    range: { ...good, commits: [{ ...commit, title: "Now" }] },
    rest: [{ ...good, read: elsewhere }],
    calls: 1,
  },
  {
    what: "a failed read of the fork's former project",
    kept: [{ ...key, read: { ...elsewhere, failure: "HTTP 504" } }],
    asks: false,
    calls: 0,
  },
  {
    what: "a range without its read",
    kept: [{ ...key, commits: [commit] }],
    answer: { commits: [raw] },
    range: good,
    rest: [{ ...key, commits: [commit] }],
    calls: 1,
  },
  ...(
    [
      ["without fields", { commits: [{ id: raw.id }] }, "commit without its fields"],
      ["of the wrong type", { commits: [{ ...raw, title: 5 }] }, "commit without its fields"],
      ["that is none", { commits: {}, compare_timeout: true }, "no commits"],
    ] as const
  ).map(
    ([what, answer, failure]): Row => ({
      what: `a compare with a commit ${what}`,
      answer: answer as unknown as Compare,
      range: { ...key, read: { ...read, failure: expect.stringContaining(failure) } },
      calls: 1,
    }),
  ),
  {
    what: "the same compare, read while it was the newest's",
    compares: { [cacheKey]: { commits: [commit], usedAt: "2026-10-09T00:00:00.000Z" } },
    asks: false,
    range: good,
    calls: 0,
  },
  {
    what: "that compare from before parents were read",
    compares: { [cacheKey]: { commits: [{ ...commit, parents: undefined }] } },
    answer: { commits: [raw] },
    range: good,
    calls: 1,
  },
  {
    what: "two syncs to one target",
    past: [NEWEST, OLDER, { ...BASE, title: OLDER.title }],
    range: { ...key, fromSha: "bbbbbbbb", commits: [] },
    calls: 0,
  },
  {
    what: "two syncs to one target, kept",
    past: [NEWEST, OLDER, { ...BASE, title: OLDER.title }],
    kept: [{ ...key, fromSha: "bbbbbbbb", commits: [] }],
    range: { ...key, fromSha: "bbbbbbbb", commits: [] },
    calls: 0,
  },
  {
    what: "a read range while its title has no sha",
    ...unnamed,
    kept: [good],
    range: good,
    calls: 0,
  },
  { what: "a failed one while its title has no sha", ...unnamed, kept: [failed], calls: 0 },
  {
    what: "a cut one while its title has no sha",
    ...unnamed,
    kept: [
      {
        ...key,
        read: { ...read, completeness: { kind: "cut", reason: "timed out", read: 1, total: 2 } },
      },
    ],
    calls: 0,
  },
  { what: "its title without a sha", past: [NEWEST, { ...OLDER, title: "Sync" }, BASE], calls: 0 },
  {
    what: "a tag in the title before it",
    past: [NEWEST, OLDER, { ...BASE, title: "Sync with upstream v9.99.0-ibm.1" }],
    calls: 0,
  },
  { what: "no sync before it", past: [NEWEST, OLDER], calls: 0 },
  {
    what: "a tie with the sync after it",
    past: [{ ...NEWEST, mergedAt: OLDER.mergedAt }, OLDER, BASE],
    calls: 0,
  },
  {
    what: "a tie with the sync before it",
    past: [
      NEWEST,
      OLDER,
      { ...BASE, mergedAt: OLDER.mergedAt },
      sync(9, "99999999", "2026-09-01T00:00:00Z"),
    ],
    calls: 0,
  },
  {
    what: "a tie below its base",
    past: [NEWEST, OLDER, BASE, { ...BASE, number: 9 }],
    calls: 0,
  },
  {
    what: "a merge before the window",
    past: [NEWEST, sync(20, "bbbbbbbb", "2026-09-25T12:00:00Z"), BASE],
    kept: [{ ...good, mergedAt: "2026-09-25T12:00:00Z" }],
    calls: 0,
  },
  { what: "the newest alone", past: [OLDER, BASE], calls: 0 },
  {
    what: "a full page that reaches its base",
    past: [NEWEST, OLDER, BASE, ...filler("2026-09-19T00:00:00Z")],
    answer: { commits: [raw] },
    range: good,
    calls: 1,
  },
  {
    what: "a full page that ends at its base",
    past: [NEWEST, OLDER, BASE, ...filler("2026-09-21T00:00:00Z")].map((row) => ({
      ...row,
      updatedAt: row.number === 10 ? "2026-09-20T12:00:00Z" : row.updatedAt,
    })),
    calls: 0,
  },
  { what: "past pull requests not read", past: null, kept: [failed], range: failed, calls: 0 },
  {
    what: "past pull requests not read, kept past the window",
    past: null,
    kept: [
      { ...failed, ...expired },
      { ...good, ...expired },
    ],
    calls: 0,
  },
  ...(
    [
      ["no read of the repository", null],
      ["a failed read", { failure: "HTTP 502" }],
      ["a retained read", { retainedFrom: FIXTURE_NOW.toISOString() }],
      ["an inferred read", { inferred: true }],
      ["another repository's read", { object: "Azure/other" }],
      [
        "a cut past list",
        { completeness: { kind: "cut", reason: "pastPrs 3/4", read: 3, total: 4 } },
      ],
    ] as const
  ).flatMap(([what, edit]): Row[] => [
    { what, read: edit, calls: 0 },
    { what: `${what}, one kept`, read: edit, kept: [failed], range: failed, calls: 0 },
  ]),
  { what: "a failed GitHub area", areaFailed: true, kept: [good], range: good, calls: 0 },
];

test.each(table)("$what", async (row) => {
  const past = row.past === null ? undefined : (row.past ?? [NEWEST, OLDER, BASE]);
  const fact = { repo, upstreamSha: marker, ...(past ? { pastPrs: past } : {}) } as RepoFact;
  const compares = structuredClone(row.compares ?? {});
  const asked: unknown[] = [];
  const { ranges, calls } = await older(
    ctx,
    {
      repos: { [repo]: fact },
      githubReads: row.read === null ? [] : [github(repo, row.read)],
      githubFailed: row.areaFailed ?? false,
      compares,
      kept: row.kept && { partition: row.kept },
      asks: (fork, last) => {
        asked.push([fork.id, last]);
        return row.asks ?? true;
      },
    },
    () => row.answer,
  );
  const left = [row.range ?? [], row.rest ?? []].flat();
  expect(ranges).toEqual(left.length ? { partition: left } : {});
  expect(calls).toEqual(row.calls ? [path] : []);
  expect(compares).toEqual(row.compares ?? {});
  if (row.kept?.[0] === failed && row.calls) expect(asked).toEqual([["partition", failed.read]]);
});

test.each([
  [45_000, 2],
  [45_001, 1],
])("after a compare of %i ms, %i of two are asked for", async (took, asked) => {
  let time = FIXTURE_NOW.getTime();
  const slow = { ...ctx, clock: { now: () => new Date(time) } };
  const between = sync(25, "eeeeeeee", "2026-10-09T12:00:00Z");
  const { ranges, calls } = await older(
    slow,
    { repos: { [repo]: { repo, pastPrs: [NEWEST, between, OLDER, BASE] } as RepoFact } },
    () => {
      time += took;
      return { commits: [raw] };
    },
  );
  expect(calls).toHaveLength(asked);
  expect(ranges.partition?.map(({ pr }) => pr)).toEqual([25, 20].slice(0, asked));
});

test("an unknown repository keeps its ranges, and a fork that left does not", async () => {
  const kept = { partition: [good], gone: [good] };
  const { ranges, calls } = await older(ctx, { repos: {}, kept }, () => undefined);
  expect(ranges).toEqual({ partition: [good] });
  expect(calls).toEqual([]);
});

test("a range that failed keeps its failure through a throttle, until it is read", async () => {
  const repos = {
    [repo]: { repo, url: "", pastPrs: [NEWEST, OLDER, BASE] } as unknown as RepoFact,
  };
  const ask = async (kept: SyncRangeRead, reply: { error: string } | { commits: object[] }) => {
    const exec = new RecordingExec(
      async () =>
        "error" in reply
          ? { stdout: "", stderr: reply.error, exit: 1 }
          : { stdout: JSON.stringify(reply), stderr: "", exit: 0 },
      () => {},
    );
    const ranges = await readOlderRanges(
      new Glab(exec),
      {
        repos,
        githubReads: [github(repo)],
        githubFailed: false,
        compares: {},
        kept: { partition: [kept] },
        asks: () => true,
      },
      ctx,
    );
    return ranges.partition?.[0]?.read?.failure;
  };
  const LIMIT = "429 Too Many Requests";
  expect(await ask(failed, { error: LIMIT })).toBe("HTTP 504");
  expect(await ask({ ...key, read }, { error: LIMIT })).toContain(LIMIT);
  expect(await ask(failed, { commits: [raw] })).toBeUndefined();
});
