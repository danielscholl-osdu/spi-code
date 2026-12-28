// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { parseGithub } from "../../src/collect/github-parse.js";
import {
  buildQueries,
  cutsOf,
  GITHUB_LIST_SOURCE,
  GITHUB_READS_AT_ONCE,
  readGithub,
  readRolloutFork,
  SPLIT_QUERIES_PER_SWEEP,
} from "../../src/collect/github-read.js";
import { fleetOf, MARKER_PATH, plannedRepo, STACK_REPO, TEMPLATE_REPO } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import { envelopeOf, type ReadRecord } from "../../src/evidence/index.js";
import { type Exec, RecordingExec, ReplayExec } from "../../src/exec/index.js";
import { emptyFacts, type GithubFacts } from "../../src/facts.js";
import { factsSchema } from "../../src/facts-schema.js";
import { GATEWAY_RETRY_WAIT_MS, Gh, type GqlError, GraphqlBudget } from "../../src/forge.js";
import { buildModel, type Model } from "../../src/model/index.js";
import { sweepReadProgress } from "../../src/sweep/sweeper.js";
import deploymentsCapture from "../fixtures/deployments-inactive-1223.json";
import rolloutCapture from "../fixtures/rollout-fork-missing-marker.json";

const now = "2026-11-05T07:00:00.000Z";
const resetAt = "2026-11-05T08:00:00Z";
const clock = { now: () => new Date(now) };
const context = (forks: number) =>
  createContext({
    clock,
    fleet: fleetOf([
      ...Array.from({ length: forks }, (_, i) => ({
        id: `fork${i}`,
        repo: `example/fork${i}`,
        upstream: `upstream/fork${i}`,
      })),
      { id: "planned", upstream: "upstream/planned" },
    ]),
  });
const ctx = context(5);
const base = {
  r_template: { nameWithOwner: TEMPLATE_REPO },
  r_stack: { nameWithOwner: STACK_REPO },
  p_0: null,
};
const forks = (start: number, end: number) =>
  Object.fromEntries(
    Array.from({ length: end - start }, (_, offset) => {
      const i = start + offset;
      return [`r_fork${i}`, { nameWithOwner: `example/fork${i}` }];
    }),
  );
const response = (
  data: Record<string, unknown>,
  cost: number,
  remaining: number,
  errors: GqlError[] = [],
) => ({
  stdout: JSON.stringify({
    data: { ...data, spicodeBudget: { cost, remaining, resetAt } },
    errors,
  }),
  stderr: "",
  exit: errors.length ? 1 : 0,
});
const parse = (data: Record<string, unknown>) => data;
const repoRecords = (records: readonly ReadRecord[]) =>
  records.filter((record) => record.source !== GITHUB_LIST_SOURCE);
const missingMarker = {
  type: "NOT_FOUND",
  message: `Could not resolve file for path '${MARKER_PATH}'.`,
};
const headMarkerPath = ["pullRequests", "nodes", 0, "headRef", "target", "file"];
const pastMarkerPath = ["pastPrs", "nodes", 0, "mergeCommit", "file"];

describe("rollout fork partial answers", () => {
  const raw = rolloutCapture.data.fork;
  const repo = raw.nameWithOwner;
  const [markerError] = rolloutCapture.errors;
  const missingRow = raw.pullRequests.nodes[2];
  if (!markerError || !missingRow) throw new Error("Missing the captured GraphQL error or PR");
  const withNode = (node: unknown) => ({
    ...raw,
    pullRequests: { ...raw.pullRequests, nodes: [...raw.pullRequests.nodes.slice(0, 2), node] },
  });

  it("reads the same PRs, markers and head as a full sweep of the captured answer", async () => {
    await replay(
      [
        response(base, 3, 97),
        response({ r_fork0: { ...raw, defaultBranchRef: raw.main } }, 2, 95, [
          { ...markerError, path: ["r_fork0", ...markerError.path.slice(1)] },
        ]),
        response({ fork: raw }, 2, 93, [markerError]),
      ],
      async (exec) => {
        const gh = new Gh(exec, undefined, new GraphqlBudget(clock));
        const sweep = await readGithub(gh, context(1), parseGithub);
        const rollout = await readRolloutFork(gh, repo, clock.now());
        expect(rollout.repo.prs.map(({ number, headMarker }) => [number, headMarker])).toEqual([
          [15, "c".repeat(40)],
          [12, "e".repeat(40)],
          [8, undefined],
        ]);
        expect(rollout.repo).toMatchObject({
          head: sweep.facts.repos[repo]?.head,
          openPrs: 3,
        });
        expect(rollout.repo.prs).toEqual(sweep.facts.repos[repo]?.prs);
        expect(rollout.pullRequests.read).toEqual(
          sweep.records.find(({ object }) => object === rollout.pullRequests.read.object),
        );
        expect(rollout.pullRequests.read).not.toHaveProperty("failure");
      },
    );
  });

  it.each([
    ["different error type", raw, [{ ...markerError, type: "FORBIDDEN" }]],
    ["different field", raw, [{ ...markerError, path: markerError.path.slice(0, -2) }]],
    ["different alias", raw, [{ ...markerError, path: ["other", ...markerError.path.slice(1)] }]],
    [
      "nonexistent node",
      raw,
      [{ ...markerError, path: ["fork", "pullRequests", "nodes", 3, "headRef", "target", "file"] }],
    ],
    [
      "marker present at the pointed node",
      raw,
      [{ ...markerError, path: ["fork", ...headMarkerPath] }],
    ],
    [
      "mixed errors",
      raw,
      [
        markerError,
        { type: "INTERNAL", message: "checks unavailable", path: ["fork", "pullRequests"] },
      ],
    ],
    ["null PR", withNode(null), [markerError]],
    ["null head ref", withNode({ ...missingRow, headRef: null }), [markerError]],
    ["null target", withNode({ ...missingRow, headRef: { target: null } }), [markerError]],
    ["missing file field", withNode({ ...missingRow, headRef: { target: {} } }), [markerError]],
  ] as const)("leaves the fork unread for %s", async (_label, fork, errors) => {
    await replay(
      [
        response(
          { fork },
          2,
          95,
          errors.map((error) => ({ ...error, path: [...error.path] })),
        ),
      ],
      async (exec) => {
        const gh = new Gh(exec, undefined, new GraphqlBudget(clock));
        await expect(readRolloutFork(gh, repo, clock.now())).rejects.toMatchObject({ kind: "cut" });
      },
    );
  });

  it("keeps a short page cut and rejects a total below the returned count", async () => {
    const anotherPull = raw.pullRequests.nodes[1];
    const nodes = [
      ...raw.pullRequests.nodes,
      ...Array.from({ length: 37 }, (_, i) => ({ ...anotherPull, number: 16 + i })),
    ];
    const withTotal = (totalCount: number) => ({
      fork: { ...raw, pullRequests: { totalCount, nodes } },
    });
    await replay(
      [
        response(withTotal(41), 2, 95, [markerError]),
        response(withTotal(39), 2, 93, [markerError]),
      ],
      async (exec) => {
        const gh = new Gh(exec, undefined, new GraphqlBudget(clock));
        const rollout = await readRolloutFork(gh, repo, clock.now());
        expect(rollout.repo).toMatchObject({ openPrs: 41, prsUnread: true });
        expect(rollout.pullRequests.read.completeness).toEqual({
          kind: "cut",
          reason: "pullRequests",
          read: 40,
          total: 41,
        });
        await expect(readRolloutFork(gh, repo, clock.now())).rejects.toThrow(
          "inconsistent rollout pull list",
        );
      },
    );
  });
});

async function replay(
  outputs: { stdout: string; stderr: string; exit: number }[],
  scenario: (exec: Exec) => Promise<void>,
) {
  let log = "";
  const pending = [...outputs];
  await scenario(
    new RecordingExec(
      async () => {
        const output = pending.shift();
        if (!output) throw new Error("unexpected command");
        return output;
      },
      (line) => {
        log += line;
      },
    ),
  );
  expect(pending).toEqual([]);
  const exec = new ReplayExec(log);
  await scenario(exec);
  exec.assertExhausted();
}

describe("GraphQL query", () => {
  it("reads template, stack, forks, planned probes and the original fields", () => {
    const q = buildQueries(ctx).join("\n");
    for (const repo of ctx.fleet.repos) expect(q).toContain(`name: "${repo.split("/")[1]}"`);
    for (const p of ctx.fleet.planned)
      expect(q).toContain(`name: "${plannedRepo(p).split("/")[1]}"`);
    for (const selection of [
      'environments: ["spi-stack"]',
      "main:.github/.template-sync-commit",
      "main:ops/environments/shared.yaml",
      "pastPrs: pullRequests(states: [MERGED, CLOSED]",
      "author { login }",
      `mergeCommit { oid file(path: "${MARKER_PATH}") { object { ... on Blob { text } } } }`,
      "isMergeQueueEnabled mergeQueueEntry { id }",
      'labels: ["sync-failed","conflict","cascade-blocked","cascade-failed"]',
      'wf_refresh: object(expression: "main:.github/workflows/env-refresh.yml")',
      'r_template: repository(owner: "Azure", name: "osdu-spi") { ...Base ...Template }',
      'syncTemplate: object(expression: "main:.github/workflows/sync-template.yml")',
    ])
      expect(q).toContain(selection);
    const templateQuery = buildQueries(ctx)[0] ?? "";
    const template = templateQuery.slice(
      templateQuery.indexOf("fragment Template"),
      templateQuery.indexOf("fragment Stack"),
    );
    expect(template).toContain("mergeCommit { oid }");
    expect(template).not.toContain(`file(path: "${MARKER_PATH}")`);
  });

  it("reads each fork in its own query with only the fragments it uses, leaving rate accounting to FORGE", () => {
    const queries = buildQueries(ctx);
    expect(queries).toHaveLength(6);
    expect(queries[0]).toContain("r_template:");
    expect(queries[0]).not.toContain("fragment Fork");
    for (const [i, q] of queries.slice(1).entries()) {
      expect([...q.matchAll(/(\w+): repository\(/g)].map((m) => m[1])).toEqual([`r_fork${i}`]);
      expect(q).toContain("fragment Base");
      expect(q).toContain("fragment Fork");
      expect(q).not.toContain("fragment Stack");
      expect(q).not.toContain("fragment Template");
    }
    expect(queries.join("")).not.toContain("rateLimit");
  });
});

it("replays one query per fork, merges repos and charges every cost only to the account", async () => {
  const perFork = Array.from({ length: 5 }, (_, i) => response(forks(i, i + 1), 3, 94 - 3 * i));
  await replay([response(base, 3, 97), ...perFork], async (exec) => {
    const gh = new Gh(exec, undefined, new GraphqlBudget(clock));
    const { facts, records } = await readGithub(gh, ctx, parse);
    expect(facts).toEqual({ ...base, ...forks(0, 5) });
    expect(repoRecords(records)).toHaveLength(8);
    expect(
      repoRecords(records).every((r) => !r.failure && r.completeness.kind === "complete"),
    ).toBe(true);
    expect(gh.budget.snapshot()).toMatchObject({ spent: 18, resetAt, calls: 6 });
  });
});

it("keeps at most GITHUB_READS_AT_ONCE requests in flight across a 13-fork fleet", async () => {
  let inFlight = 0;
  let most = 0;
  const sent: string[][] = [];
  const gh = {
    graphql: async <T>(query: string) => {
      const aliases = [...query.matchAll(/(\w+): repository\(/g)].map((m) => m[1] ?? "");
      sent.push(aliases);
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      const data = Object.fromEntries(aliases.map((alias) => [alias, { nameWithOwner: alias }]));
      return { data: data as T, errors: [] };
    },
  };
  const { records } = await readGithub(gh, context(13), parse);
  expect(most).toBe(GITHUB_READS_AT_ONCE);
  expect(sent).toEqual([
    ["r_template", "r_stack", "p_0"],
    ...Array.from({ length: 13 }, (_, i) => [`r_fork${i}`]),
  ]);
  expect(repoRecords(records).every((r) => !r.failure)).toBe(true);
});

it("keeps missing PR-head and main markers absent and the GitHub area fresh", async () => {
  const pr = {
    number: 7,
    title: "Update template",
    url: "https://github.com/example/fork0/pull/7",
    createdAt: now,
    updatedAt: now,
    isDraft: false,
    headRefName: "sync-template",
    baseRefName: "main",
    headRefOid: "head-sha",
    headRef: { target: { file: null } },
  };
  await replay(
    [
      response(
        {
          ...base,
          r_template: { ...base.r_template, pullRequests: { totalCount: 1, nodes: [pr] } },
        },
        3,
        97,
        [{ ...missingMarker, path: ["r_template", ...headMarkerPath] }],
      ),
      response(
        {
          r_fork0: {
            nameWithOwner: "example/fork0",
            marker: null,
            pastPrs: {
              nodes: [
                {
                  number: 9,
                  title: "Human change",
                  url: "https://github.com/example/fork0/pull/9",
                  createdAt: now,
                  headRefName: "feature/change",
                  baseRefName: "main",
                  mergeCommit: { oid: "merge-sha", file: null },
                },
              ],
            },
            pullRequests: {
              totalCount: 2,
              nodes: [
                pr,
                {
                  ...pr,
                  number: 8,
                  headRef: { target: { file: { object: { text: "adopted\n" } } } },
                },
              ],
            },
          },
        },
        2,
        95,
        [
          { ...missingMarker, path: ["r_fork0", "marker"] },
          { ...missingMarker, path: ["r_fork0", ...headMarkerPath] },
          { ...missingMarker, path: ["r_fork0", ...pastMarkerPath] },
        ],
      ),
    ],
    async (exec) => {
      const gh = new Gh(exec, undefined, new GraphqlBudget(clock));
      const { facts, records } = await readGithub(gh, context(1), parseGithub);
      expect(facts.repos[TEMPLATE_REPO]?.prs[0]?.headMarker).toBeUndefined();
      expect(facts.repos["example/fork0"]?.marker).toBeUndefined();
      expect(facts.repos["example/fork0"]?.pastPrs?.[0]).not.toHaveProperty("templateCommit");
      expect(facts.repos["example/fork0"]?.prs).toMatchObject([
        { number: 7, title: pr.title, headMarker: undefined },
        { number: 8, headMarker: "adopted" },
      ]);
      expect(repoRecords(records).every((r) => r.failure === undefined)).toBe(true);
      expect(
        envelopeOf(repoRecords(records), { intervalMs: 300_000, now: Date.parse(now) }).state,
      ).toBe("fresh");
      expect(gh.budget.snapshot()).toMatchObject({ calls: 2, spent: 5, remaining: 95 });
    },
  );
});

it.each(
  [
    [{ type: "FORBIDDEN", message: "marker denied", path: ["r_fork0", ...headMarkerPath] }],
    [{ ...missingMarker, path: ["r_fork0", "syncTemplate"] }],
    [{ ...missingMarker, path: ["r_fork0", "pullRequests", "nodes", 0, "headRef"] }],
    [{ ...missingMarker }],
    [
      { ...missingMarker, path: ["r_fork0", ...headMarkerPath] },
      { type: "INTERNAL", message: "checks unavailable", path: ["r_fork0", "pullRequests"] },
    ],
  ].map((errors) => [errors]),
)("still fails reads with other partial GraphQL errors: %j", async (errors) => {
  await replay([response(base, 3, 97), response(forks(0, 1), 2, 95, errors)], async (exec) => {
    const { records } = await readGithub(
      new Gh(exec, undefined, new GraphqlBudget(clock)),
      context(1),
      parseGithub,
    );
    const failures = repoRecords(records).filter((r) => r.failure);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      object: "example/fork0",
      failure: errors.at(-1)?.message,
    });
    const pullError = (errors as GqlError[]).find(
      (error) => error.path?.[1] === "pullRequests" && error.path.length !== 7,
    );
    if (pullError)
      expect(records).toContainEqual(
        expect.objectContaining({
          source: GITHUB_LIST_SOURCE,
          object: "example/fork0@pullRequests",
          failure: pullError.message,
        }),
      );
    expect(
      envelopeOf(repoRecords(records), { intervalMs: 300_000, now: Date.parse(now) }).state,
    ).toBe("failed");
  });
});

it.each([undefined, null, { r_fork0: null }])(
  "does not excuse a missing marker when repository data is absent: %j",
  async (data) => {
    await replay(
      [
        response(base, 3, 97),
        {
          stdout: JSON.stringify({
            data,
            errors: [{ ...missingMarker, path: ["r_fork0", ...headMarkerPath] }],
          }),
          stderr: "",
          exit: 1,
        },
      ],
      async (exec) => {
        const { facts, records } = await readGithub(
          new Gh(exec, undefined, new GraphqlBudget(clock)),
          context(1),
          parseGithub,
        );
        expect(facts.repos["example/fork0"]).toBeUndefined();
        expect(records.find((r) => r.object === "example/fork0")?.failure).toBeTruthy();
        expect(
          envelopeOf(repoRecords(records), { intervalMs: 300_000, now: Date.parse(now) }).state,
        ).toBe("failed");
      },
    );
  },
);

it("passes the query fleet to the GitHub parser for planned aliases", async () => {
  const custom = createContext({
    clock,
    fleet: fleetOf([
      { id: "next-service", upstream: "upstream/next" },
      { id: "later-service", upstream: "upstream/later" },
    ]),
  });
  const raw = { ...base, p_0: { nameWithOwner: "Azure/osdu-spi-next-service" }, p_1: null };
  await replay([response(raw, 3, 97)], async (exec) => {
    const { facts } = await readGithub(
      new Gh(exec, undefined, new GraphqlBudget(clock)),
      custom,
      parseGithub,
    );
    expect(facts.planned).toEqual({ "next-service": true, "later-service": false });
  });
});

it("queries and reports the context stack rather than the default repository", async () => {
  const custom = createContext({ clock, fleet: fleetOf([]), stackRepo: "custom/environment" });
  const queries = buildQueries(custom).join("\n");
  expect(queries).toContain('r_stack: repository(owner: "custom", name: "environment")');
  expect(queries).not.toContain('name: "osdu-spi-stack"');
  await replay(
    [
      response(
        {
          r_template: base.r_template,
          r_stack: { nameWithOwner: "custom/environment" },
        },
        3,
        97,
      ),
    ],
    async (exec) => {
      const { facts, records } = await readGithub(new Gh(exec), custom, parseGithub);
      expect(facts.repos["custom/environment"]?.repo).toBe("custom/environment");
      expect(records.find((r) => r.object === "custom/environment")).toMatchObject({
        source: "github",
        completeness: { kind: "complete" },
      });
      expect(records.some((r) => r.object === STACK_REPO)).toBe(false);
    },
  );
});

it("marks a truncated pulls connection cut without affecting other repos", async () => {
  const cut = response({ r_fork0: { pullRequests: { totalCount: 41, nodes: [{}] } } }, 3, 94);
  const rest = Array.from({ length: 4 }, (_, i) => response(forks(i + 1, i + 2), 3, 91 - 3 * i));
  await replay([response(base, 3, 97), cut, ...rest], async (exec) => {
    const { records } = await readGithub(
      new Gh(exec, undefined, new GraphqlBudget(clock)),
      ctx,
      parse,
    );
    expect(records.find((r) => r.object === "example/fork0")?.completeness).toEqual({
      kind: "cut",
      reason: "pullRequests",
      read: 1,
      total: 41,
    });
    expect(repoRecords(records).filter((r) => r.completeness.kind === "complete")).toHaveLength(7);
    expect(
      envelopeOf(repoRecords(records), { intervalMs: 300_000, now: Date.parse(now) }).state,
    ).toBe("incomplete");
  });
});

it("a failed fork reports a failure only for itself and leaves the rest fresh", async () => {
  const failed = {
    stdout: JSON.stringify({ errors: [{ message: "fork unavailable" }] }),
    stderr: "",
    exit: 1,
  };
  const rest = Array.from({ length: 5 }, (_, i) => response(forks(i + 1, i + 2), 3, 94 - 3 * i));
  await replay([response(base, 3, 97), failed, ...rest], async (exec) => {
    const { facts, records } = await readGithub(
      new Gh(exec, undefined, new GraphqlBudget(clock)),
      context(6),
      parse,
    );
    expect(facts).toEqual({ ...base, ...forks(1, 6) });
    expect(
      repoRecords(records)
        .filter((r) => r.failure)
        .map((r) => r.object),
    ).toEqual(["example/fork0"]);
    const fresh = repoRecords(records).filter((r) => !r.failure);
    expect(fresh).toHaveLength(8);
    expect(envelopeOf(fresh, { intervalMs: 300_000, now: Date.parse(now) }).state).toBe("fresh");
  });
});

it("scopes partial GraphQL errors to their repo, ignores absent planned probes, and detects missing repos", async () => {
  const gh = {
    graphql: async <T>(query: string) => ({
      data: (query.includes("r_template:") ? base : { ...forks(0, 4), r_fork0: null }) as T,
      errors: query.includes("r_template:")
        ? [{ type: "NOT_FOUND", path: ["p_0"], message: "not yet created" }]
        : [{ path: ["r_fork0"], message: "forbidden" }],
    }),
  };
  const { records } = await readGithub(gh, ctx, parse);
  expect(repoRecords(records).filter((r) => r.failure)).toMatchObject([
    { object: "example/fork0", failure: "forbidden" },
    { object: "example/fork4", failure: "GraphQL did not return example/fork4" },
  ]);
});

it("detects nested and nullable-node cuts, not total-only counts or complete connections", () => {
  expect(
    cutsOf({
      issues: {
        totalCount: 1,
        nodes: [{ labels: { totalCount: 2, nodes: [null, {}] }, comments: { totalCount: 20 } }],
      },
      releases: { totalCount: 0, nodes: [] },
    }),
  ).toEqual([{ kind: "cut", reason: "issues.nodes[0].labels", read: 1, total: 2 }]);
  expect(cutsOf({ totalCount: 3, nodes: [{}] })).toEqual([
    { kind: "cut", reason: "root", read: 1, total: 3 },
  ]);
});

it("keeps recency windows out of cut detection so a healthy fork is complete", () => {
  const q = buildQueries(ctx).join("\n");
  for (const window of [
    "commits(last: 1) { nodes",
    "history(first: 10) { nodes",
    "first: 60, orderBy: {field: CREATED_AT, direction: DESC}) {",
    "pastPrs: pullRequests(states: [MERGED, CLOSED], first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes",
    "releases(first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { nodes",
    "releases(first: 40, orderBy: {field: CREATED_AT, direction: DESC}) { nodes",
  ])
    expect(q).toContain(window);
  const fork = {
    pullRequests: {
      totalCount: 2,
      nodes: [{ commits: { nodes: [{}] }, labels: { totalCount: 1, nodes: [{}] } }, {}],
    },
    issues: { totalCount: 0, nodes: [] },
    upstreamLog: { target: { history: { nodes: Array.from({ length: 10 }, () => ({})) } } },
    deployments: { nodes: Array.from({ length: 60 }, () => ({})) },
    pastPrs: { nodes: Array.from({ length: 100 }, () => ({})) },
  };
  expect(cutsOf(fork)).toEqual([]);
  expect(cutsOf({ ...fork, pullRequests: { totalCount: 41, nodes: [{}] } })).toEqual([
    { kind: "cut", reason: "pullRequests", read: 1, total: 41 },
  ]);
});

it("encodes repository names so a malformed repo cannot alter the query", () => {
  const evil = createContext({
    clock,
    fleet: fleetOf([{ id: "x", repo: 'a/b") { id } evil: repository(owner: "c', upstream: "u/x" }]),
  });
  const q = buildQueries(evil)[1] ?? "";
  expect(q).toContain('name: "b\\") { id } evil: repository(owner: \\"c"');
  expect(q).not.toContain('evil: repository(owner: "c');
});

describe("a request GitHub cuts short or answers with a gateway error", () => {
  const services = ["storage", "indexer", "search", "workflow", "queue"];
  const busy = (heavy: readonly string[]) =>
    createContext({
      clock,
      fleet: fleetOf(
        services.map((id) => ({
          id,
          repo: `example/${heavy.includes(id) ? "heavy-" : ""}${id}`,
          upstream: `upstream/${id}`,
        })),
      ),
    });
  const gatewayPage = (status: number) =>
    `<html><head><title>${status} Bad Gateway</title></head><body><h1>${status}</h1></body></html>`;
  const gatewayFailure = (status: number) =>
    `gh api graphql: GitHub answered HTTP ${status} twice (${gatewayPage(status).length} bytes of HTML, a gateway error rather than a GraphQL reply)`;
  const replies = [
    {
      shape: "cut empty",
      stdout: "",
      stderr: "",
      failure: "gh api graphql: GitHub cut the response short twice (exit 1, empty response)",
      waits: false,
    },
    {
      shape: "cut mid-body",
      stdout: "{".repeat(54881),
      stderr: "",
      failure:
        "gh api graphql: GitHub cut the response short twice (exit 1, 54881 bytes that were not JSON)",
      waits: false,
    },
    ...[502, 504].map((status) => ({
      shape: `HTTP ${status}`,
      stdout: gatewayPage(status),
      stderr: `gh: HTTP ${status}\n`,
      failure: gatewayFailure(status),
      waits: true,
    })),
    ...[502, 504].map((status) => ({
      shape: `HTTP ${status} with a JSON body`,
      stdout: JSON.stringify({
        data: null,
        errors: [{ message: "Something went wrong while executing your query." }],
      }),
      stderr: `gh: HTTP ${status}\n`,
      failure: `gh api graphql: GitHub answered HTTP ${status} twice (JSON with no data: "Something went wrong while executing your query.", a gateway error rather than a GraphQL reply)`,
      waits: true,
    })),
    {
      shape: "HTTP 502 with gh's JSON message",
      stdout: JSON.stringify({ message: "Bad Gateway" }),
      stderr: "gh: Bad Gateway (HTTP 502)\n",
      failure: `gh api graphql: GitHub answered HTTP 502 twice (JSON with no data: "Bad Gateway", a gateway error rather than a GraphQL reply)`,
      waits: true,
    },
  ];
  // Answers every repo in the query unless it names a heavy one, then fails the reply.
  function fixtureGh(fail: { stdout: string; stderr: string }) {
    const sent: string[][] = [];
    const sleeps: number[] = [];
    const exec = new RecordingExec(
      async (_cmd, args) => {
        const q = args.find((a) => a.startsWith("query=")) ?? "";
        const aliases = [...q.matchAll(/(\w+): repository\(owner: "\w+", name: "([^"]+)"/g)];
        sent.push(aliases.map((m) => m[2] ?? ""));
        if (aliases.some((m) => m[2]?.includes("heavy-"))) return { ...fail, exit: 1 };
        const data = Object.fromEntries(
          aliases.map((m) => [m[1], { nameWithOwner: `example/${m[2]}` }]),
        );
        return response(data, 1, 90);
      },
      () => {},
    );
    const budget = new GraphqlBudget(clock, async (ms) => {
      sleeps.push(ms);
    });
    return { gh: new Gh(exec, undefined, budget), sent, sleeps };
  }
  const sharedHeavy = (planned: readonly string[]) =>
    createContext({
      clock,
      stackRepo: "example/heavy-stack",
      fleet: fleetOf(planned.map((id) => ({ id, upstream: `upstream/${id}` }))),
    });

  it.each(replies)(
    "fails only the fork whose own request is $shape, and reads the others",
    async ({ stdout, stderr, failure, waits }) => {
      const ctx = busy(["search"]);
      const { gh, sent, sleeps } = fixtureGh({ stdout, stderr });
      const { facts, records } = await readGithub(gh, ctx, parse);
      expect(repoRecords(records).filter((r) => r.failure)).toEqual([
        expect.objectContaining({ object: "example/heavy-search", failure }),
      ]);
      for (const id of ["storage", "indexer", "workflow", "queue"])
        expect(Object.values(facts)).toContainEqual({ nameWithOwner: `example/${id}` });
      expect(sent.filter((names) => names.includes("heavy-search"))).toEqual([
        ["heavy-search"],
        ["heavy-search"],
      ]);
      expect(sleeps).toEqual(waits ? [GATEWAY_RETRY_WAIT_MS] : []);
      expect(
        sweepReadProgress("github", repoRecords(records), now, undefined, undefined, ctx.fleet),
      ).toMatchObject({ failed: { count: 1, services: ["search"] } });
    },
  );

  it.each(replies)(
    "splits the shared request around a heavy repo when it is $shape",
    async ({ stdout, stderr, failure, waits }) => {
      const { gh, sent, sleeps } = fixtureGh({ stdout, stderr });
      const { records } = await readGithub(gh, sharedHeavy(["a", "b", "c"]), parse);
      const shared = ["osdu-spi", "heavy-stack", "osdu-spi-a", "osdu-spi-b", "osdu-spi-c"];
      expect(sent).toEqual([
        shared,
        shared,
        ["osdu-spi", "heavy-stack", "osdu-spi-a"],
        ["osdu-spi", "heavy-stack"],
        ["osdu-spi"],
        ["heavy-stack"],
        ["heavy-stack"],
        ["osdu-spi-a"],
        ["osdu-spi-b", "osdu-spi-c"],
      ]);
      expect(repoRecords(records).filter((r) => r.failure)).toEqual([
        expect.objectContaining({ object: "example/heavy-stack", failure }),
      ]);
      expect(sleeps).toEqual(waits ? [GATEWAY_RETRY_WAIT_MS, GATEWAY_RETRY_WAIT_MS] : []);
    },
  );

  it.each(replies)(
    "names the first failure when a throttle meets the resend or the halves of a request that is $shape",
    async ({ stdout, stderr, failure }) => {
      let sends = 0;
      const exec = new RecordingExec(
        async () =>
          sends++ === 0
            ? { stdout, stderr, exit: 1 }
            : {
                stdout:
                  '{"message":"You have exceeded a secondary rate limit. Retry after 600 seconds."}',
                stderr: "gh: HTTP 403",
                exit: 1,
              },
        () => {},
      );
      const budget = new GraphqlBudget(clock, async () => {});
      const gh = new Gh(exec, undefined, budget);
      const { records } = await readGithub(gh, sharedHeavy(["a", "b", "c"]), parse);
      const first = failure.replace(" twice", "");
      expect(new Set(records.map((record) => record.failure))).toEqual(new Set([first]));
    },
  );

  it("names the first failure when another request's throttle refuses the resend", async () => {
    const budget = new GraphqlBudget(clock, async () => {});
    const exec = new RecordingExec(
      async () => {
        budget.hold(600_000, "secondary rate limit");
        return { stdout: "", stderr: "", exit: 1 };
      },
      () => {},
    );
    await expect(
      new Gh(exec, undefined, budget).graphql("query { viewer { login } }"),
    ).rejects.toThrow("cut the response short");
  });

  it.each(replies)(
    "stops splitting a request that is $shape at the sweep's limit",
    async ({ stdout, stderr }) => {
      const planned = Array.from({ length: 15 }, (_, i) => `heavy-${i}`);
      const { gh, sent } = fixtureGh({ stdout, stderr });
      const { records } = await readGithub(gh, sharedHeavy(planned), parse);
      expect(sent.length).toBeLessThanOrEqual(2 + SPLIT_QUERIES_PER_SWEEP * 2);
      const heavy = repoRecords(records).filter((r) => r.object.includes("heavy-"));
      expect(heavy).toHaveLength(16);
      expect(heavy.every((r) => r.failure)).toBe(true);
    },
  );
});

it("reads only the 20 most recent closed issues alongside the untouched halt history", async () => {
  const fork = { ...forks(0, 1).r_fork0, url: "https://github.com/example/fork0" };
  const issue = {
    number: 21,
    title: "Fix rollout",
    url: `${fork.url}/issues/21`,
    createdAt: now,
    updatedAt: now,
    closedAt: now,
    labels: { nodes: [{ name: "bug" }] },
  };
  const repo = {
    ...fork,
    issues: { totalCount: 1, nodes: [{ ...issue, number: 22 }] },
    closedIssues: { nodes: [issue] },
    pastIssues: { nodes: [{ ...issue, number: 13 }] },
  };
  const single = context(1);
  expect(buildQueries(single)[1]).toContain("closedIssues: issues(states: CLOSED, first: 20");
  for (const failClosed of [false, true]) {
    const { facts, records } = await readGithub(
      {
        graphql: async <T>(q: string) => ({
          data: (q.includes("r_fork0") ? { r_fork0: repo } : base) as T,
          errors:
            q.includes("r_fork0") && failClosed
              ? [
                  {
                    message: "Closed issue field failed",
                    path: ["r_fork0", "closedIssues", "nodes"],
                  },
                ]
              : [],
        }),
      },
      single,
      parseGithub,
    );
    const projected = facts.repos["example/fork0"];
    expect(projected?.openIssues).toBe(1);
    expect(projected?.issues[0]?.number).toBe(22);
    expect(projected?.pastIssues?.[0]?.number).toBe(13);
    expect(records.find(({ object }) => object === "example/fork0")?.failure).toBeUndefined();
    if (failClosed) expect(projected?.closedIssues).toBeUndefined();
    else
      expect(projected?.closedIssues?.[0]).toMatchObject({
        number: 21,
        title: "Fix rollout",
        closedAt: now,
      });
  }
});

it("parses requested and latest reviewers, preserving unknown and truncated reads", () => {
  const [repo] = Object.values(
    parseGithub(
      {
        r_fork0: {
          nameWithOwner: "example/fork0",
          url: "https://github.com/example/fork0",
          pullRequests: {
            nodes: [
              {
                number: 7,
                headRefOid: "sha",
                reviewRequests: {
                  totalCount: 1,
                  nodes: [{ requestedReviewer: { slug: "maintainers" } }],
                },
                latestReviews: {
                  totalCount: 1,
                  nodes: [{ author: { login: "jan" }, state: "APPROVED" }],
                },
              },
              {
                number: 8,
                headRefOid: "sha",
                reviewRequests: { totalCount: 6, nodes: [{ requestedReviewer: { login: "ren" } }] },
                latestReviews: { totalCount: 0, nodes: [] },
              },
              { number: 9, headRefOid: "sha" },
            ],
          },
        },
      },
      context(1),
    ).repos,
  );
  expect(repo?.prs.map(({ reviewers }) => reviewers)).toEqual([
    { requested: ["maintainers"], latest: [{ login: "jan", state: "APPROVED" }], cut: false },
    { requested: ["ren"], latest: [], cut: true },
    undefined,
  ]);
});

it("marks labels and checks GitHub held more of than the page read, and leaves whole ones unmarked", () => {
  const labels = (totalCount: number) => ({ totalCount, nodes: [{ name: "dependencies" }] });
  const contexts = (totalCount: number) => ({
    commits: {
      nodes: [
        { commit: { oid: "sha", statusCheckRollup: { contexts: { totalCount, nodes: [] } } } },
      ],
    },
  });
  const [repo] = Object.values(
    parseGithub(
      {
        r_template: {
          nameWithOwner: "example/template",
          url: "https://github.com/example/template",
          pullRequests: {
            nodes: [
              { number: 1, headRefOid: "sha", labels: labels(16), ...contexts(0) },
              { number: 2, headRefOid: "sha", labels: labels(1), ...contexts(81) },
            ],
          },
          issues: {
            nodes: [
              { number: 3, labels: labels(16) },
              { number: 4, labels: labels(1) },
            ],
          },
        },
      },
      context(1),
    ).repos,
  );
  expect(repo?.prs.map(({ labelsCut, checksCut }) => [labelsCut, checksCut])).toEqual([
    [true, undefined],
    [undefined, true],
  ]);
  expect(repo?.issues.map(({ labelsCut }) => labelsCut)).toEqual([true, undefined]);
});

/** One fork's deployment history, read by the collector, stored as Facts and put in the model. */
const readDeployments = (
  connection: unknown,
  check: (facts: GithubFacts, history: Model["forkDeployments"][number] | undefined) => void,
  one = context(1),
) => {
  const fork = {
    nameWithOwner: "example/fork0",
    url: "https://github.com/example/fork0",
    deployments: connection,
  };
  const repos = {
    ...base,
    r_template: { ...base.r_template, url: `https://github.com/${TEMPLATE_REPO}` },
    r_stack: { ...base.r_stack, url: `https://github.com/${STACK_REPO}` },
  };
  return replay([response(repos, 1, 99), response({ r_fork0: fork }, 1, 98)], async (exec) => {
    const gh = new Gh(exec, undefined, new GraphqlBudget(clock));
    const { facts } = await readGithub(gh, one, parseGithub);
    const decoded = factsSchema.parse({ ...emptyFacts(), github: { data: facts } });
    check(facts, buildModel(decoded, clock.now(), {}, one).forkDeployments[0]);
  });
};

it.each([
  { read: "unread", connection: undefined },
  { read: "complete", connection: { pageInfo: { hasNextPage: false }, nodes: [] } },
  {
    read: "capped",
    connection: {
      pageInfo: { hasNextPage: true },
      nodes: [
        {
          id: "DEP_7",
          databaseId: 7,
          createdAt: now,
          ref: { name: "main" },
          latestStatus: {
            state: "IN_PROGRESS",
            createdAt: now,
            logUrl: "https://github.com/example/fork0/actions/runs/12/job/34#step:1:8",
          },
        },
        {
          id: "DEP_8",
          createdAt: now,
          latestStatus: {
            state: "INACTIVE",
            logUrl: "https://github.com/example/other/actions/runs/12",
          },
        },
      ],
    },
  },
])(
  "replays a $read deployment history through the collector, Facts and model",
  async ({ read, connection }) => {
    const one = context(1);
    const query = buildQueries(one).at(-1);
    expect(query).toContain("pageInfo { hasNextPage }");
    expect(query).toContain(
      "nodes { id databaseId createdAt commitOid ref { name } latestStatus { state createdAt logUrl } statuses(first: 4) { nodes { state createdAt } } }",
    );
    await readDeployments(
      connection,
      (facts, history) => {
        expect(facts.repos["example/fork0"]?.deploymentRead).toBe(read);
        expect(history?.read).toBe(read);
        const deployments = history?.deployments;
        if (read === "capped") {
          expect(deployments).toMatchObject([
            {
              id: "DEP_7",
              ref: "main",
              runUrl: "https://github.com/example/fork0/actions/runs/12",
              jobId: 34,
              deploymentUrl: "https://github.com/example/fork0/deployments/spi-stack",
            },
            { id: "DEP_8" },
          ]);
          expect(deployments?.[1]).not.toHaveProperty("runUrl");
          expect(deployments?.[1]).not.toHaveProperty("jobId");
          expect(deployments?.[1]).not.toHaveProperty("deploymentUrl");
        } else {
          expect(deployments).toEqual([]);
        }
      },
      one,
    );
  },
);

it.each([
  { statuses: "read", connection: deploymentsCapture },
  {
    statuses: "missing",
    connection: {
      ...deploymentsCapture,
      nodes: deploymentsCapture.nodes.map((node) => ({ ...node, statuses: null })),
    },
  },
])(
  "reads an inactive deployment's end from its statuses when they are $statuses",
  async ({ statuses, connection }) => {
    await readDeployments(connection, (_facts, history) => {
      const deployments = history?.deployments ?? [];
      const ends = deployments.map(({ state, endState, endedAt }) => ({
        state,
        endState,
        endedAt,
      }));
      expect(ends).toEqual(
        statuses === "read"
          ? [
              { state: "SUCCESS", endState: undefined, endedAt: undefined },
              { state: "INACTIVE", endState: "SUCCESS", endedAt: "2026-12-22T20:21:18Z" },
              { state: "INACTIVE", endState: "SUCCESS", endedAt: "2026-12-18T15:39:06Z" },
            ]
          : deployments.map(({ state }) => ({ state, endState: undefined, endedAt: undefined })),
      );
    });
  },
);
