// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import {
  matchingSyncRange,
  readUpstream,
  type UpstreamCompares,
  verifiedLatestSync,
} from "../../src/collect/upstream.js";
import { fleetOf, PAST_PR_PAGE } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import type { ReadRecord } from "../../src/evidence/index.js";
import type { Exec } from "../../src/exec/index.js";
import { RecordingExec, ReplayExec } from "../../src/exec/recording.js";
import { emptyFacts, type PastPrFact, type RepoFact } from "../../src/facts.js";
import { Glab } from "../../src/forge.js";
import { cacheSchema, emptyCache, pruneCache } from "../../src/sweep/cache.js";
import { queueRead } from "../../src/upstream/source-read.js";
import { rangeRead } from "../../src/upstream/synced.js";
import fixture from "../fixtures/upstream.json";
import { FIXTURE_NOW } from "../harness.js";

const fork = {
  id: "partition",
  repo: "Azure/osdu-spi-partition",
  upstream: "osdu/partition",
} as const;
const ctx = createContext({ fleet: fleetOf([fork]), clock: { now: () => FIXTURE_NOW } });
const recordedFact = fixture.upstream.data.partition;
const expected = {
  ...recordedFact,
  branch: "master",
  commits: recordedFact.commits.map((commit, index) => ({
    ...commit,
    merge: index === 1,
    parents: index === 1 ? ["first", "second"] : ["first"],
  })),
};
const repos = fixture.github.data.repos;

function recording(timeout = false, failCompare = false, malformed = false) {
  let log = "";
  const calls: string[] = [];
  const exec = new RecordingExec(
    async (_cmd, args) => {
      const path = args.at(-1) ?? "";
      calls.push(path);
      if (path.startsWith("query=")) {
        return {
          stdout: JSON.stringify({
            data: {
              p0: { repository: { rootRef: "master" } },
              ...(args.some((arg) => arg.includes('"osdu/broken"')) ? { p1: null } : {}),
            },
          }),
          stderr: "",
          exit: 0,
        };
      }
      if (path.includes("broken")) return { stdout: "", stderr: "project unavailable", exit: 1 };
      if (failCompare && path.includes("/compare?"))
        return { stdout: "", stderr: "compare unavailable", exit: 1 };
      const data = path.includes("/compare?")
        ? {
            commits: expected.commits.map((c) => ({
              id: c.sha,
              ...(malformed ? {} : { title: c.title }),
              created_at: c.at,
              web_url: c.url,
              parent_ids: c.parents,
            })),
            compare_timeout: timeout,
          }
        : {
            commit: {
              id: expected.head.sha,
              committed_date: expected.head.at,
              web_url: expected.head.url,
            },
          };
      return { stdout: JSON.stringify(data), stderr: "", exit: 0 };
    },
    (line) => {
      log += line;
    },
  );
  return { exec, calls, replay: () => new ReplayExec(log) };
}

test("a glab compare replay reproduces fixture commits and caches the fixed SHA pair", async () => {
  const recorded = recording();
  const scenario = async (exec: Exec) => {
    const compares: UpstreamCompares = {};
    const result = await readUpstream(new Glab(exec), repos, compares, ctx);
    expect(result.upstream.partition).toEqual(expected);
    expect(result.reads).toHaveLength(3);
    expect(result.reads.every((r) => r.observedAt === FIXTURE_NOW.toISOString())).toBe(true);
    expect(Object.values(compares)).toEqual([
      { commits: expected.commits, usedAt: FIXTURE_NOW.toISOString() },
    ]);
    const warm = await readUpstream(new Glab(exec), repos, compares, ctx);
    expect(warm.upstream.partition?.commits).toEqual(expected.commits);
  };
  await scenario(recorded.exec);
  expect(recorded.calls.filter((path) => path.includes("/compare?"))).toHaveLength(1);
  const replay = recorded.replay();
  await scenario(replay);
  replay.assertExhausted();
});

test("one failed project records its own failure without losing another project's facts", async () => {
  const other = { ...fork, id: "broken", upstream: "osdu/broken", repo: "owner/broken" };
  const context = createContext({ fleet: fleetOf([fork, other]), clock: ctx.clock });
  const result = await readUpstream(new Glab(recording().exec), repos, {}, context);
  expect(result.upstream.partition).toEqual(expected);
  expect(result.upstream.broken).toBeUndefined();
  expect(result.reads.filter((r) => r.failure)).toEqual([
    expect.objectContaining({
      source: "osdu/broken",
      failure: expect.stringContaining("default branch"),
    }),
  ]);
});

test("default branches drive GitLab heads, lag and synced range reads for main beside master", async () => {
  const other = { ...fork, id: "secret", upstream: "osdu/secret", repo: "owner/secret" };
  const context = createContext({ fleet: fleetOf([fork, other]), clock: ctx.clock });
  const heads = {
    "osdu/partition": "11111111",
    "osdu/secret": "22222222",
  } as const;
  const calls: string[] = [];
  const exec: Exec = {
    runText: async () => {
      throw new Error("Unexpected text command");
    },
    runJSON: async <T>(_cmd: string, args: string[]) => {
      const path = args.at(-1) ?? "";
      calls.push(path);
      if (path.startsWith("query=")) {
        return {
          ok: true,
          data: {
            data: {
              p0: { repository: { rootRef: "master" } },
              p1: { repository: { rootRef: "main" } },
            },
          } as T,
        };
      }
      const project = decodeURIComponent(/projects\/([^/]+)/.exec(path)?.[1] ?? "");
      if (path.includes("/repository/branches/")) {
        const id = heads[project as keyof typeof heads];
        return {
          ok: true,
          data: { commit: { id, committed_date: FIXTURE_NOW.toISOString() } } as T,
        };
      }
      const from = /from=([^&]+)/.exec(path)?.[1] ?? "";
      const to = /to=(.+)$/.exec(path)?.[1] ?? "";
      return {
        ok: true,
        data: {
          commits: [
            {
              id: to,
              title: `${project} changed`,
              created_at: FIXTURE_NOW.toISOString(),
              web_url: `https://gitlab/${to}`,
              parent_ids: [from],
            },
          ],
        } as T,
      };
    },
  };
  const repo = (sha: string): RepoFact => ({
    ...repos[fork.repo],
    upstreamSha: { sha, at: "" },
    pastPrs: [],
  });
  const result = await readUpstream(
    new Glab(exec),
    { [fork.repo]: repo("aaaaaaaa"), [other.repo]: repo("bbbbbbbb") },
    {},
    context,
  );
  expect(result.upstream.partition).toMatchObject({
    branch: "master",
    head: { sha: "11111111" },
    lag: 1,
  });
  expect(result.upstream.secret).toMatchObject({
    branch: "main",
    head: { sha: "22222222" },
    lag: 1,
  });
  expect(calls.filter((path) => path.startsWith("query="))).toHaveLength(1);
  expect(calls.filter((path) => path.includes("/repository/branches/"))).toEqual([
    expect.stringMatching(/partition\/repository\/branches\/master$/),
    expect.stringMatching(/secret\/repository\/branches\/main$/),
  ]);
  for (const [id, project] of [
    ["partition", fork.upstream],
    ["secret", other.upstream],
  ] as const) {
    const fact = result.upstream[id];
    expect(queueRead(result.reads, project, fact)).toBe("read");
    expect(
      rangeRead(
        { upstream: result.reads },
        project,
        fact?.syncRange ?? { pr: 1, fromSha: "aaaaaaaa", toSha: "bbbbbbbb", commits: [] },
      ),
    ).toBe("read");
  }
});

test("a timed-out compare is incomplete, is not cached, and never reports a measured lag", async () => {
  const compares: UpstreamCompares = {};
  const result = await readUpstream(new Glab(recording(true).exec), repos, compares, ctx);
  expect(result.reads.at(-1)?.completeness).toMatchObject({
    kind: "cut",
    read: expected.commits.length,
    total: expected.commits.length + 1,
  });

  expect(result.upstream.partition?.lag).toBeUndefined();
  expect(compares).toEqual({});
});

test.each([
  ["exception", recording(false, true), "compare unavailable"],
  ["without a commit's fields", recording(false, false, true), "commit without its fields"],
])("a compare %s omits the partial fact as in the pinned rib", async (_what, source, failure) => {
  const result = await readUpstream(new Glab(source.exec), repos, {}, ctx);
  expect(result.upstream.partition).toBeUndefined();
  expect(result.reads[0]?.failure).toBeUndefined();
  expect(result.reads[2]).toMatchObject({
    object: expect.stringContaining("repository/compare?"),
    failure: expect.stringContaining(failure),
  });
});

test("equal head and synced SHAs need no compare; a missing trailer leaves lag unmeasured", async () => {
  const repo = repos["Azure/osdu-spi-partition"];
  for (const upstreamSha of [undefined, { sha: expected.head.sha, at: "", url: "" }]) {
    const result = await readUpstream(
      new Glab(recording().exec),
      {
        [fork.repo]: { ...repo, upstreamSha },
      },
      {},
      ctx,
    );
    expect(result.reads).toHaveLength(2);
    expect(result.upstream.partition?.lag).toBe(upstreamSha ? 0 : undefined);
  }
});

test("an evaluated head is caught up without comparing the old trailer's commits", async () => {
  const commits = expected.commits.slice(-2);
  const calls: string[] = [];
  const exec: Exec = {
    runText: async () => {
      throw new Error("Unexpected text command");
    },
    runJSON: async <T>(_cmd: string, args: string[]) => {
      const path = args.at(-1) ?? "";
      calls.push(path);
      if (path.startsWith("query=")) {
        return {
          ok: true,
          data: { data: { p0: { repository: { rootRef: "master" } } } } as T,
        };
      }
      const data = path.includes("/compare?")
        ? {
            commits: commits.map((c) => ({
              id: c.sha,
              title: c.title,
              created_at: c.at,
              web_url: c.url,
            })),
          }
        : {
            commit: {
              id: expected.head.sha,
              committed_date: expected.head.at,
              web_url: expected.head.url,
            },
          };
      return { ok: true, data: data as T };
    },
  };
  const result = await readUpstream(new Glab(exec), repos, {}, ctx, {
    [fork.repo]: expected.head.sha,
  });
  expect(result.upstream.partition).toMatchObject({
    evaluated: expected.head.sha,
    lag: 0,
    commits: [],
  });
  expect(calls.some((path) => path.includes("/compare?"))).toBe(false);
});

test("an evaluated SHA in range counts and lists only the commits after it", async () => {
  const result = await readUpstream(new Glab(recording().exec), repos, {}, ctx, {
    [fork.repo]: expected.commits[2]?.sha,
  });
  expect(result.upstream.partition?.lag).toBe(expected.commits.length - 3);
  expect(result.upstream.partition?.commits).toEqual(expected.commits.slice(3));
});

test("an evaluated SHA outside the trailer-to-head range is ignored", async () => {
  const result = await readUpstream(new Glab(recording().exec), repos, {}, ctx, {
    [fork.repo]: "f".repeat(40),
  });
  expect(result.upstream.partition?.lag).toBe(expected.commits.length);
  expect(result.upstream.partition?.commits).toEqual(expected.commits);
});

test("pruning keeps a reused compare and evicts the least recently used, legacy entries first", async () => {
  const synced = repos["Azure/osdu-spi-partition"].upstreamSha?.sha;
  const live = `${synced}...${expected.head.sha}`;
  const stamp = (i: number) => `2026-01-01T00:${String(i).padStart(2, "0")}:00.000Z`;
  const fillers = Object.fromEntries(
    Array.from({ length: 45 }, (_, i) => [`old-${i}`, { commits: [], usedAt: stamp(i + 1) }]),
  );
  const cache = cacheSchema.parse({
    ...emptyCache(),
    upstream: { [live]: { commits: expected.commits, usedAt: stamp(0) }, ...fillers, legacy: [] },
  });
  expect(cache.upstream.legacy).toEqual({ commits: [] });
  const recorded = recording();
  const result = await readUpstream(new Glab(recorded.exec), repos, cache.upstream, ctx);
  expect(result.upstream.partition).toEqual(expected);
  expect(recorded.calls.some((path) => path.includes("/compare?"))).toBe(false);
  pruneCache(emptyFacts(), cache, ctx);
  const kept = Object.keys(cacheSchema.parse(JSON.parse(JSON.stringify(cache))).upstream);
  expect(kept).toHaveLength(40);
  expect(kept).toContain(live);
  expect(cache.upstream[live]?.usedAt).toBe(FIXTURE_NOW.toISOString());
  expect(kept).not.toContain("legacy");
  expect(kept.filter((k) => k.startsWith("old-"))).toEqual(
    Array.from({ length: 39 }, (_, i) => `old-${i + 6}`),
  );
});

test("a loaded compare without parent metadata is refreshed once, then reused", async () => {
  const key = `${repos[fork.repo].upstreamSha.sha}...${expected.head.sha}`;
  const cache = cacheSchema.parse({
    ...emptyCache(),
    upstream: { [key]: recordedFact.commits },
  });
  expect(cache.upstream[key]?.commits).toEqual(recordedFact.commits);

  const source = recording();
  for (let sweep = 0; sweep < 2; sweep++) {
    const read = await readUpstream(new Glab(source.exec), repos, cache.upstream, ctx);
    expect(read.upstream.partition?.commits).toEqual(expected.commits);
  }
  expect(source.calls.filter((path) => path.includes("/compare?"))).toHaveLength(1);
  expect(cache.upstream[key]?.commits).toEqual(expected.commits);
});

const fromSha = "deadbee0";
const toSha = "f00dbabe";
const marker = { sha: toSha.padEnd(40, "0"), at: "" };
const sync = (number: number, sha: string, mergedAt: string): PastPrFact => ({
  number,
  title: `⬆️ Sync with upstream ${sha} (Updated)`,
  url: `https://github.test/pull/${number}`,
  head: `sync/upstream-${number}`,
  base: "fork_integration",
  createdAt: mergedAt,
  updatedAt: mergedAt,
  mergedAt,
});
const latest = sync(22, toSha, "2026-10-09T12:00:00Z");
const earlier = sync(18, fromSha, "2026-09-23T12:00:00Z");
const syncRepo: RepoFact = {
  ...repos[fork.repo],
  upstreamSha: marker,
  // GitHub returns recently updated PRs first. The older merge was updated more recently.
  pastPrs: [{ ...earlier, updatedAt: "2026-10-11T12:00:00Z" }, latest],
};
function capped(otherUpdate: string, prs: PastPrFact[] = syncRepo.pastPrs ?? []): PastPrFact[] {
  return [
    ...prs,
    ...Array.from({ length: PAST_PR_PAGE - prs.length }, (_, index) => ({
      ...latest,
      number: 100 + index,
      head: "change",
      updatedAt: otherUpdate,
      mergedAt: undefined,
    })),
  ];
}

const githubRead: ReadRecord = {
  source: "github",
  object: fork.repo,
  observedAt: FIXTURE_NOW.toISOString(),
  completeness: { kind: "complete" },
};
const cut: ReadRecord["completeness"] = { kind: "cut", reason: "pastPrs", read: 1, total: 2 };

test.each([
  { row: "current complete page", latest: 22, lowerBound: false },
  {
    row: "other repo",
    latest: undefined,
    lowerBound: true,
    read: { ...githubRead, object: "owner/other" },
  },
  {
    row: "failed read",
    latest: undefined,
    lowerBound: true,
    read: { ...githubRead, failure: "offline" },
  },
  {
    row: "retained read",
    latest: undefined,
    lowerBound: true,
    read: { ...githubRead, retainedFrom: earlier.createdAt },
  },
  {
    row: "cut history",
    latest: undefined,
    lowerBound: true,
    read: { ...githubRead, completeness: cut },
  },
  {
    row: "another list was cut",
    latest: 22,
    lowerBound: false,
    read: { ...githubRead, completeness: { ...cut, reason: "prs" } },
  },
  { row: "missing record", latest: undefined, lowerBound: true, read: undefined },
  { row: "failed area", latest: undefined, lowerBound: true, failed: true },
  { row: "unread page", latest: undefined, lowerBound: true, past: undefined },
  { row: "no sync on a short page", latest: undefined, lowerBound: false, past: [earlier] },
  {
    row: "no sync on a covering full page",
    latest: undefined,
    lowerBound: false,
    past: capped("2026-09-27T00:00:00Z", []),
  },
  {
    row: "no sync on a short history",
    latest: undefined,
    lowerBound: true,
    past: capped(latest.createdAt, []),
  },
  {
    row: "only the latest proven on a full page",
    latest: 22,
    lowerBound: true,
    past: capped("2026-10-06T00:00:00Z"),
  },
  {
    row: "a potentially newer merge is missing",
    latest: undefined,
    lowerBound: true,
    past: capped(latest.createdAt),
  },
  {
    row: "the latest merge cannot be ordered",
    latest: undefined,
    lowerBound: true,
    past: [latest, { ...earlier, mergedAt: latest.mergedAt }],
  },
])("verifies the latest sync and count coverage for $row", (row) => {
  const repo = "past" in row ? { ...syncRepo, pastPrs: row.past } : syncRepo;
  const read = "read" in row ? row.read : githubRead;
  const verified = verifiedLatestSync(
    repo,
    read,
    "failed" in row && row.failed === true,
    FIXTURE_NOW,
  );
  expect(verified.latest?.number).toBe(row.latest);
  expect(verified.lowerBound).toBe(row.lowerBound);
});

test.each([
  { row: "valid SHAs and a short page", range: true, compares: 1 },
  {
    row: "two earlier syncs merged at the same time",
    range: false,
    compares: 0,
    past: [latest, earlier, sync(17, "deadbee1", earlier.createdAt)],
  },
  { row: "equal SHAs", range: true, compares: 0, earlier: { ...earlier, title: latest.title } },
  {
    row: "latest title has no SHA",
    range: false,
    compares: 0,
    latest: { ...latest, title: "Sync with upstream" },
  },
  {
    row: "earlier title has no SHA",
    range: false,
    compares: 0,
    earlier: { ...earlier, title: "Sync with upstream" },
  },
  {
    row: "newest title does not match its marker",
    range: false,
    compares: 0,
    marker: { sha: "bad".repeat(13), at: "" },
  },
  {
    row: "only the marker would be a prefix",
    range: false,
    compares: 0,
    marker: { sha: toSha.slice(0, -1), at: "" },
  },
  {
    row: "latest is outside the window",
    range: false,
    compares: 0,
    latest: sync(22, toSha, "2026-09-27T00:00:00Z"),
  },
  { row: "cut compare", range: false, compares: 2, timeout: true },
  { row: "failed compare", range: false, compares: 2, failCompare: true },
  { row: "malformed compare", range: false, compares: 2, malformed: true },
  {
    row: "full page reaches before the earlier merge",
    range: true,
    compares: 1,
    past: capped("2026-09-22T00:00:00Z"),
  },
  {
    row: "full page ends at the earlier merge",
    range: false,
    compares: 0,
    past: capped(earlier.createdAt),
  },
])("collects a last-sync range for $row", async (row) => {
  const repo = {
    ...syncRepo,
    upstreamSha: row.marker ?? marker,
    pastPrs: row.past ?? [row.earlier ?? earlier, row.latest ?? latest],
  };
  const source = recording(row.timeout, row.failCompare, row.malformed);
  const cache: UpstreamCompares = {};
  const history = verifiedLatestSync(repo, githubRead, false, FIXTURE_NOW);
  const comparePath = `projects/osdu%2Fpartition/repository/compare?from=${fromSha}&to=${toSha}`;
  for (let sweep = 0; sweep < 2; sweep++) {
    const result = await readUpstream(new Glab(source.exec), { [fork.repo]: repo }, cache, ctx, {
      [fork.repo]: expected.head.sha,
    });
    const fact = result.upstream.partition;
    expect(fact?.lag).toBe(0);
    if (row.range) {
      expect(fact?.syncRange).toEqual({
        pr: 22,
        fromSha: row.compares ? fromSha : toSha,
        toSha,
        commits: row.compares ? expected.commits : [],
      });
      expect(matchingSyncRange(history, fact?.syncRange)).toEqual(fact?.syncRange);
    } else {
      expect(fact?.syncRange).toBeUndefined();
      expect(cache).toEqual({});
    }
    expect(result.reads.filter((read) => read.source === fork.upstream)).toEqual([
      {
        source: fork.upstream,
        object: "project default branch",
        observedAt: FIXTURE_NOW.toISOString(),
        completeness: { kind: "complete" },
      },
      {
        source: fork.upstream,
        object: "repository/branches/master",
        observedAt: FIXTURE_NOW.toISOString(),
        completeness: { kind: "complete" },
      },
    ]);
    if (row.compares > 0) {
      const read = result.reads.at(-1);
      expect(read).toMatchObject({
        source: "sync-range",
        object: comparePath,
        completeness: { kind: row.timeout ? "cut" : "complete" },
      });
      if (row.failCompare) expect(read?.failure).toContain("compare unavailable");
      else if (row.malformed) expect(read?.failure).toContain("commit without its fields");
      else expect(read?.failure).toBeUndefined();
    }
  }
  const comparePaths = source.calls.filter((path) => path.includes("/compare?"));
  expect(comparePaths).toEqual(Array(row.compares).fill(comparePath));
});

test.each([
  ["PR number", { pr: 23 }],
  ["earlier title SHA", { fromSha: "c0fefe00" }],
  ["latest title SHA", { toSha: "c0fefe00" }],
])("a stored range is hidden when the latest sync changes its %s", (_row, stale) => {
  const range = { pr: latest.number, fromSha, toSha, commits: expected.commits };
  const history = verifiedLatestSync(syncRepo, githubRead, false, FIXTURE_NOW);
  expect(matchingSyncRange(history, range)).toBe(range);
  expect(matchingSyncRange(history, { ...range, ...stale })).toBeUndefined();
  expect(
    matchingSyncRange(verifiedLatestSync(syncRepo, undefined, false, FIXTURE_NOW), range),
  ).toBeUndefined();
});

test("persisted upstream recency must be a timestamp", () => {
  const upstream = { key: { commits: [], usedAt: "yesterday" } };
  expect(cacheSchema.safeParse({ ...emptyCache(), upstream }).success).toBe(false);
});
