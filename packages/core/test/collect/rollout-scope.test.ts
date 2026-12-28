// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import {
  checksEnded,
  type RawCheck,
  type RawPr,
  type RawRepo,
} from "../../src/collect/github-parse.js";
import { GITHUB_LIST_SOURCE, githubListKey } from "../../src/collect/github-read.js";
import { readRolloutScope } from "../../src/collect/rollout-scope.js";
import { fleetOf, MARKER_PATH, TEMPLATE_REPO } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import type { Exec } from "../../src/exec/index.js";
import { emptyFacts, type GithubLists } from "../../src/facts.js";
import { factsSchema } from "../../src/facts-schema.js";
import { BUDGET_KEY } from "../../src/forge.js";
import { buildModel } from "../../src/model/index.js";
import { planRolloutPhase } from "../../src/model/phase-plan.js";
import { projectTemplateMerges } from "../../src/model/template-merge.js";
import { emptyCache } from "../../src/sweep/cache.js";
import { readRecordSchema } from "../../src/sweep/record.js";
import type { SweepReads } from "../../src/sweep/sweeper.js";
import captures from "../fixtures/template-merge-1219.json";
import capturedMergeSweep from "../fixtures/template-merge-sweep-1219.json";
import {
  capturedLiveFacts,
  githubEvidence,
  LIVE_NOW,
  liveContext,
  liveServices,
  required,
  templateEvidence,
} from "../live-template.js";

const repo = "Azure/osdu-spi-crs-catalog";
const pr = structuredClone(captures["crs-catalog-94"].pr) as RawPr;
const now = new Date("2026-12-20T02:00:00.000Z");
const complete = { kind: "complete" as const };

function rawRun(status = "completed") {
  const run = capturedLiveFacts().runs.data?.[repo]?.template[0];
  if (!run) throw new Error("The live capture needs a template run");
  return {
    id: run.id,
    name: run.name,
    path: run.path,
    event: "schedule",
    status,
    conclusion: status === "completed" ? "success" : null,
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    head_branch: run.branch ?? "main",
    head_sha: run.sha,
    display_title: run.title,
    html_url: run.url,
    run_attempt: run.attempt,
  };
}

function rollupOf(raw: RawPr) {
  const rollup = raw.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  if (rollup === null || rollup === undefined || !rollup.contexts) {
    throw new Error("The captured PR needs a check rollup");
  }
  return rollup;
}

const RUN_AT: Record<string, string> = {
  sync: "2026-12-20T00:10:00.000Z",
  main: "2026-12-20T00:20:00.000Z",
};

interface ExecOptions {
  pulls?: RawPr[];
  openPrs?: number;
  scheduled?: "completed" | "running" | "none";
  afterScheduled?: RawPr[];
  failRun?: "scheduled" | "sync" | "main";
  /** How many runs GitHub holds past those each of the sync and main lists returns. */
  older?: { sync: number; main: number };
  mainRuns?: object[];
  /** What the fork's own answer says in place of the usual one. */
  fork?: object;
  errors?: object[];
}

type RawPast = NonNullable<NonNullable<NonNullable<RawRepo["pastPrs"]>["nodes"]>[number]>;

function rawPast(overrides: Partial<RawPast> = {}): RawPast {
  return {
    number: 93,
    title: "chore: sync template",
    url: `https://github.com/${repo}/pull/93`,
    headRefName: "template-sync/previous",
    baseRefName: "main",
    createdAt: "2026-12-18T08:00:00Z",
    updatedAt: "2026-12-18T09:00:20Z",
    mergedAt: "2026-12-18T09:00:00Z",
    closedAt: "2026-12-18T09:00:00Z",
    mergeCommit: { oid: "merge-93", file: { object: { text: "marker-93\n" } } },
    ...overrides,
  };
}

function exec(fail: () => boolean, options: ExecOptions = {}): Exec {
  let pulls = structuredClone(options.pulls ?? [pr]);
  return {
    runJSON: async <T>(_cmd: string, args: string[]) => {
      const endpoint = args[1] ?? "";
      const scheduled = endpoint.includes("event=schedule");
      const kind = scheduled ? "scheduled" : endpoint.includes("/sync.yml/") ? "sync" : "main";
      if (scheduled && options.afterScheduled) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        pulls = structuredClone(options.afterScheduled);
      }
      if (fail() || options.failRun === kind)
        return { ok: false, code: 1, error: `${kind} offline` };
      const older = kind === "scheduled" ? undefined : options.older?.[kind];
      if (older !== undefined) {
        const size = older ? Number(/per_page=(\d+)/.exec(endpoint)?.[1]) : 1;
        const runs = Array.from({ length: size }, (_, id) => ({
          ...rawRun(),
          id,
          event: "push",
          created_at: RUN_AT[kind],
        }));
        return { ok: true, data: { total: size + older, runs } as T };
      }
      if (kind === "main" && options.mainRuns)
        return {
          ok: true,
          data: { total: options.mainRuns.length, runs: options.mainRuns } as T,
        };
      const hasScheduled = options.scheduled !== "none";
      return {
        ok: true,
        data: {
          total: scheduled && hasScheduled ? 1 : 0,
          runs:
            scheduled && hasScheduled
              ? [rawRun(options.scheduled === "running" ? "in_progress" : "completed")]
              : [],
        } as T,
      };
    },
    runText: async (_cmd, args) => {
      if (fail()) return { ok: false, code: 1, error: "offline", stderr: "" };
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      const data = query.includes("template: repository")
        ? {
            template: {
              nameWithOwner: TEMPLATE_REPO,
              main: { target: { oid: "template-main" } },
            },
          }
        : {
            fork: {
              nameWithOwner: repo,
              url: `https://github.com/${repo}`,
              main: {
                target: {
                  oid: pulls[0]?.baseRefOid ?? pr.baseRefOid,
                  committedDate: "2026-12-20T01:00:00Z",
                },
              },
              pullRequests: {
                totalCount: options.openPrs ?? pulls.length,
                nodes: pulls,
              },
              marker: { text: "marker-93\n" },
              pastPrs: { nodes: [rawPast()] },
              ...options.fork,
            },
          };
      return {
        ok: true,
        data: JSON.stringify({
          data: {
            ...data,
            [BUDGET_KEY]: {
              cost: 1,
              remaining: 500,
              resetAt: "2026-12-20T03:00:00Z",
            },
          },
          ...(options.errors && "fork" in data ? { errors: options.errors } : {}),
        }),
        stderr: "",
      };
    },
  };
}

function emptyLists(at: string): GithubLists {
  return {
    pullRequests: {
      read: {
        source: GITHUB_LIST_SOURCE,
        object: githubListKey(repo, "pullRequests"),
        observedAt: at,
        completeness: complete,
      },
      data: { rows: [], total: 0 },
    },
    issues: {
      read: {
        source: GITHUB_LIST_SOURCE,
        object: githubListKey(repo, "issues"),
        observedAt: at,
        completeness: complete,
      },
      data: { rows: [], total: 0 },
    },
    pastPrs: {
      read: {
        source: GITHUB_LIST_SOURCE,
        object: githubListKey(repo, "pastPrs"),
        observedAt: at,
        completeness: complete,
      },
      data: { rows: [] },
    },
    closedIssues: {
      read: {
        source: GITHUB_LIST_SOURCE,
        object: githubListKey(repo, "closedIssues"),
        observedAt: at,
        completeness: complete,
      },
      data: { rows: [] },
    },
  };
}

function input(reader: Exec) {
  const context = createContext({
    fleet: fleetOf([
      {
        id: "crs-catalog",
        repo,
        upstream: "osdu/platform/system/reference/crs-catalog-service",
      },
    ]),
    clock: { now: () => now },
  });
  const oldAt = "2026-12-20T01:59:00.000Z";
  const facts = emptyFacts();
  facts.github = {
    data: {
      lists: { [repo]: emptyLists(oldAt) },
      repos: {
        [repo]: {
          repo,
          url: `https://github.com/${repo}`,
          prs: [],
          issues: [],
          deployments: [],
          syncCrons: ["0 1 * * *"],
        },
      },
      planned: {},
    },
  };
  return {
    ctx: context,
    exec: reader,
    clock: context.clock,
    force: false,
    facts,
    cache: emptyCache(),
    reads: {
      github: [
        {
          source: "github",
          object: repo,
          observedAt: oldAt,
          completeness: complete,
        },
      ],
      runs: [
        {
          source: repo,
          object: "fork-runs",
          observedAt: oldAt,
          completeness: complete,
        },
      ],
    } satisfies SweepReads,
  };
}

describe("checksEnded", () => {
  function currentValidation(raw: RawPr): RawCheck[] {
    return (
      rollupOf(raw).contexts?.nodes?.flatMap((node) =>
        node?.__typename === "CheckRun" &&
        node.checkSuite?.workflowRun?.workflow?.name === "Validation"
          ? [node]
          : [],
      ) ?? []
    );
  }

  it.each([
    [
      "null rollup",
      (raw: RawPr) => {
        required(required(raw.commits?.nodes?.[0]).commit).statusCheckRollup = null;
      },
    ],
    [
      "empty rollup",
      (raw: RawPr) => {
        const contexts = rollupOf(raw).contexts;
        if (contexts) {
          contexts.nodes = [];
          contexts.totalCount = 0;
        }
      },
    ],
    [
      "cut rollup",
      (raw: RawPr) => {
        const contexts = rollupOf(raw).contexts;
        if (contexts) contexts.totalCount = (contexts.nodes?.length ?? 0) + 1;
      },
    ],
    [
      "Validation not started",
      (raw: RawPr) => {
        const contexts = rollupOf(raw).contexts;
        if (contexts) {
          contexts.nodes = contexts.nodes?.filter(
            (node) => node?.checkSuite?.workflowRun?.workflow?.name !== "Validation",
          );
          contexts.totalCount = contexts.nodes?.length;
        }
      },
    ],
    [
      "Validation still running",
      (raw: RawPr) => {
        required(currentValidation(raw)[0]).status = "IN_PROGRESS";
      },
    ],
    [
      "newest Validation still running",
      (raw: RawPr) => {
        const newest = structuredClone(required(currentValidation(raw)[0]));
        newest.databaseId = 999_999_999;
        newest.status = "IN_PROGRESS";
        newest.conclusion = null;
        newest.checkSuite = {
          workflowRun: {
            databaseId: 999_999_999,
            workflow: { name: "Validation" },
          },
        };
        rollupOf(raw).contexts?.nodes?.push(newest);
        const contexts = rollupOf(raw).contexts;
        if (contexts) contexts.totalCount = contexts.nodes?.length;
      },
    ],
    [
      "another check still running",
      (raw: RawPr) => {
        const other = rollupOf(raw).contexts?.nodes?.find(
          (node) =>
            node?.__typename === "CheckRun" &&
            node.checkSuite?.workflowRun?.workflow?.name === "CodeQL Analysis",
        );
        if (other) other.status = "IN_PROGRESS";
      },
    ],
  ])("does not end for %s", (_name, change) => {
    const raw = structuredClone(pr);
    change(raw);
    expect(checksEnded(raw)).toBe(false);
  });

  it("sets aside only the queued CLA check that the noise rule permits", () => {
    expect(checksEnded(pr)).toBe(true);
    const person = structuredClone(pr);
    person.author = { __typename: "User", login: "octocat" };
    expect(checksEnded(person)).toBe(false);
  });

  it("ends when completed Validation failed because ended is not passed", () => {
    const raw = structuredClone(pr);
    required(currentValidation(raw)[0]).status = "COMPLETED";
    required(currentValidation(raw)[0]).conclusion = "FAILURE";
    expect(checksEnded(raw)).toBe(true);
  });

  it("requires the parsed commit to be the PR head", () => {
    const raw = structuredClone(pr);
    required(required(raw.commits?.nodes?.[0]).commit).oid = "old-head";
    expect(checksEnded(raw)).toBe(false);
  });
});

it("refreshes captured PR and nightly-run evidence, then replaces it with not read on outage", async () => {
  let offline = false;
  const state = input(exec(() => offline));
  const previous = required(state.facts.github.data?.repos[repo]);
  previous.prsUnread = true;
  previous.issues = [
    {
      repo,
      number: 7,
      title: "kept issue",
      url: `https://github.com/${repo}/issues/7`,
      createdAt: "2026-12-19T00:00:00Z",
      updatedAt: "2026-12-19T00:00:00Z",
      labels: [],
      comments: 0,
    },
  ];
  previous.deployments = [
    {
      createdAt: "2026-12-19T00:00:00Z",
      sha: "deployment-head",
      state: "SUCCESS",
    },
  ];
  const oldLists = structuredClone(required(state.facts.github.data?.lists?.[repo]));
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: false });
  expect(state.facts.rolloutRead).toEqual({
    at: now.toISOString(),
    templateMain: "template-main",
    forks: {
      [repo]: {
        repo,
        slot: "2026-12-20T01:00:00.000Z",
        readAt: now.toISOString(),
        scheduledRun: "ended",
        checksEnded: true,
      },
    },
  });
  expect(state.facts.github.data?.repos[repo]).toMatchObject({
    prs: [{ number: pr.number, headSha: pr.headRefOid, reviewDecision: "APPROVED" }],
    openPrs: 1,
  });
  expect(state.facts.github.data?.repos[repo]?.prsUnread).toBeUndefined();
  expect(state.facts.github.data?.repos[repo]).toMatchObject({
    issues: previous.issues,
    deployments: previous.deployments,
    marker: "marker-93",
    pastPrs: [{ number: 93, mergeSha: "merge-93", templateCommit: "marker-93" }],
  });
  expect(state.facts.github.data?.lists?.[repo]?.pullRequests).toMatchObject({
    read: {
      source: GITHUB_LIST_SOURCE,
      object: githubListKey(repo, "pullRequests"),
      observedAt: now.toISOString(),
      completeness: complete,
    },
    data: { rows: [{ number: pr.number, reviewDecision: "APPROVED" }], total: 1 },
  });
  expect(state.facts.github.data?.lists?.[repo]?.issues).toEqual(oldLists.issues);
  expect(state.facts.github.data?.lists?.[repo]?.pastPrs).toEqual({
    read: { ...oldLists.pastPrs.read, observedAt: now.toISOString() },
    data: { rows: state.facts.github.data?.repos[repo]?.pastPrs, wholeSince: null },
  });
  expect(state.facts.github.data?.lists?.[repo]?.closedIssues).toEqual(oldLists.closedIssues);
  expect(state.facts.runs.data?.[repo]?.sync).toEqual([]);
  expect(state.facts.runs.data?.[repo]?.main).toEqual([]);

  offline = true;
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: true });
  expect(state.facts.rolloutRead).toEqual({
    at: now.toISOString(),
    templateMain: null,
    forks: {
      [repo]: {
        repo,
        slot: "2026-12-20T01:00:00.000Z",
        readAt: null,
        scheduledRun: "not read",
        checksEnded: false,
      },
    },
  });
});

const missing = (...path: (string | number)[]) => ({
  type: "NOT_FOUND",
  message: `Could not resolve file for path '${MARKER_PATH}'.`,
  path: ["fork", ...path],
});
const pastFile = ["pastPrs", "nodes", 0, "mergeCommit", "file"];
const failedPart = (field: string) => ({
  type: "INTERNAL",
  message: "Something went wrong",
  path: ["fork", field],
});

it.each<[string, Pick<ExecOptions, "fork" | "errors">]>([
  ["a marker GitHub failed to read", { fork: { marker: null }, errors: [failedPart("marker")] }],
  ["an answer with no marker field", { fork: { marker: undefined } }],
  ["a missing-marker error beside a marker", { errors: [missing("marker")] }],
  [
    "a past list GitHub failed to read",
    { fork: { pastPrs: null }, errors: [failedPart("pastPrs")] },
  ],
  ["a past list with no error and no rows", { fork: { pastPrs: null } }],
  ["an answer with no past list field", { fork: { pastPrs: undefined } }],
  ["a null row in the past list", { fork: { pastPrs: { nodes: [rawPast(), null] } } }],
  [
    "a null row in the open list, with no error",
    { fork: { pullRequests: { totalCount: 1, nodes: [null] } } },
  ],
  ["a past list with no nodes, with no error", { fork: { pastPrs: {} } }],
  ["a missing-marker error beside a past row's marker", { errors: [missing(...pastFile)] }],
])("replaces no marker, open list or past list for %s", async (_label, answer) => {
  const options: ExecOptions = {};
  const state = input(exec(() => false, options));
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: false });
  const before = structuredClone(required(state.facts.github.data));
  const failed = input(exec(() => false, { pulls: [], ...answer }));
  failed.facts = state.facts;
  await expect(readRolloutScope(failed)).resolves.toEqual({ failed: true });
  const after = required(failed.facts.github.data);
  expect(after.repos[repo]).toEqual(before.repos[repo]);
  expect(after.lists?.[repo]?.pastPrs).toEqual(before.lists?.[repo]?.pastPrs);
  expect(after.lists?.[repo]?.pullRequests.data).toEqual(before.lists?.[repo]?.pullRequests.data);
  expect(after.lists?.[repo]?.pullRequests.read.failure).toBeDefined();
  expect(failed.facts.rolloutRead?.forks[repo]?.readAt).toBeNull();
});

it("reads a fork whose main and past merge never carried a marker", async () => {
  const state = input(
    exec(() => false, {
      fork: {
        marker: null,
        pastPrs: { nodes: [rawPast({ mergeCommit: { oid: "merge-93", file: null } })] },
      },
      errors: [missing("marker"), missing(...pastFile)],
    }),
  );
  required(state.facts.github.data?.repos[repo]).marker = "old-marker";
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: false });
  const read = required(state.facts.github.data?.repos[repo]);
  expect(read.marker).toBeUndefined();
  expect(read.pastPrs?.[0]).toMatchObject({ number: 93, mergeSha: "merge-93" });
  expect(read.pastPrs?.[0]).not.toHaveProperty("templateCommit");
  expect(factsSchema.parse(JSON.parse(JSON.stringify(state.facts)))).toBeDefined();
});

it("dates a full past page by its oldest update", async () => {
  const nodes = Array.from({ length: 100 }, (_, i) =>
    rawPast({ number: 200 - i, updatedAt: new Date(Date.UTC(2026, 11, 18, 0, -i)).toISOString() }),
  );
  const state = input(exec(() => false, { fork: { pastPrs: { nodes } } }));
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: false });
  expect(state.facts.github.data?.lists?.[repo]?.pastPrs.data?.wholeSince).toBe(
    "2026-12-17T22:21:00.000Z",
  );
});

it.each([
  { sync: 0, main: 40 },
  { sync: 40, main: 0 },
])(
  "stores each run list with its own bounds: $sync older sync, $main older main",
  async (older) => {
    const state = input(exec(() => false, { older }));
    const template = { from: "2026-12-01T00:00:00.000Z", complete: true };
    state.facts.runs = {
      data: {
        [repo]: {
          sync: [],
          template: [],
          cascade: [],
          main: [],
          history: { sync: { complete: true }, template, main: { complete: true } },
        },
      },
    };
    await expect(readRolloutScope(state)).resolves.toEqual({ failed: false });
    expect(state.facts.runs.data?.[repo]).toMatchObject({
      sync: expect.arrayContaining([expect.objectContaining({ createdAt: RUN_AT.sync })]),
      main: expect.arrayContaining([expect.objectContaining({ createdAt: RUN_AT.main })]),
      history: {
        sync: { from: RUN_AT.sync, complete: older.sync === 0 },
        template,
        main: { from: RUN_AT.main, complete: older.main === 0 },
      },
    });
  },
);

it("keeps the run lists and their bounds together when one list cannot be read", async () => {
  const state = input(exec(() => false, { older: { sync: 0, main: 40 }, failRun: "main" }));
  const kept = {
    sync: [],
    template: [],
    cascade: [],
    main: [],
    history: { sync: { complete: true }, template: { complete: true }, main: { complete: true } },
  };
  state.facts.runs = { data: { [repo]: structuredClone(kept) } };
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: true });
  expect(state.facts.runs.data?.[repo]).toEqual(kept);
});

it("defers the rollout once while a part fails, and not once all of it is read", async () => {
  let offline = true;
  const state = input(exec(() => offline));
  const security = { area: "security" as const, reason: "budget floor" };
  state.cache.budget.deferred = [security];
  const rollout = { area: "rollout", reason: "rollout read incomplete" };
  for (const _ of [1, 2]) {
    await readRolloutScope(state);
    expect(state.cache.budget.deferred).toEqual([security, rollout]);
  }
  offline = false;
  await readRolloutScope(state);
  expect(state.cache.budget.deferred).toEqual([security]);
});

it("keeps out-of-order fork evidence and each fork's retained failure", async () => {
  const forkRepos = [
    "Azure/osdu-spi-read-one",
    "Azure/osdu-spi-read-two",
    "Azure/osdu-spi-read-three",
    "Azure/osdu-spi-read-four",
  ];
  const failedRepo = forkRepos[1] as string;
  const oldAt = "2026-12-20T01:59:00.000Z";
  const completed: string[] = [];
  const runGates = forkRepos.map(() => {
    let release = () => {};
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { ready, release };
  });
  let runRequests = 0;
  let finishStarting = () => {};
  const allRunsStarted = new Promise<void>((resolve) => {
    finishStarting = resolve;
  });
  const pulls = Object.fromEntries(
    forkRepos.map((forkRepo, index) => {
      const next = structuredClone(pr);
      next.number += index;
      return [forkRepo, next];
    }),
  );
  const reader: Exec = {
    runJSON: async <T>(_cmd: string, args: string[]) => {
      const endpoint = args[1] ?? "";
      const forkRepo = forkRepos.find((candidate) => endpoint.includes(`repos/${candidate}/`));
      if (!forkRepo) throw new Error(`Unexpected run request: ${endpoint}`);
      if (++runRequests === forkRepos.length * 3) finishStarting();
      await runGates[forkRepos.indexOf(forkRepo)]?.ready;
      if (forkRepo === failedRepo && endpoint.includes("/sync.yml/")) {
        return { ok: false, code: 1, error: `${forkRepo} sync offline` };
      }
      const index = forkRepos.indexOf(forkRepo);
      const run = rawRun();
      run.id += index + 1;
      return {
        ok: true,
        data: {
          total: endpoint.includes("/sync.yml/") || endpoint.includes("event=schedule") ? 1 : 0,
          runs: endpoint.includes("/sync.yml/")
            ? [run]
            : endpoint.includes("event=schedule")
              ? [{ ...run, id: run.id + 100, event: "schedule" }]
              : [],
        } as T,
      };
    },
    runText: async (_cmd, args) => {
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      if (query.includes("template: repository")) {
        return {
          ok: true,
          data: JSON.stringify({
            data: {
              template: {
                nameWithOwner: TEMPLATE_REPO,
                main: { target: { oid: "template-main" } },
              },
              [BUDGET_KEY]: {
                cost: 1,
                remaining: 500,
                resetAt: "2026-12-20T03:00:00Z",
              },
            },
          }),
          stderr: "",
        };
      }
      const forkRepo = forkRepos.find((candidate) =>
        query.includes(`name: ${JSON.stringify(candidate.split("/")[1])}`),
      );
      if (!forkRepo) throw new Error("Unexpected rollout fork query");
      completed.push(forkRepo);
      if (forkRepo === failedRepo) {
        return { ok: false, code: 1, error: `${forkRepo} pulls offline` };
      }
      return {
        ok: true,
        data: JSON.stringify({
          data: {
            fork: {
              nameWithOwner: forkRepo,
              url: `https://github.com/${forkRepo}`,
              main: {
                target: {
                  oid: pulls[forkRepo]?.baseRefOid ?? pr.baseRefOid,
                  committedDate: "2026-12-20T01:00:00Z",
                },
              },
              pullRequests: {
                totalCount: 1,
                nodes: [pulls[forkRepo]],
              },
              marker: { text: "marker-93\n" },
              pastPrs: { nodes: [rawPast()] },
            },
            [BUDGET_KEY]: {
              cost: 1,
              remaining: 500,
              resetAt: "2026-12-20T03:00:00Z",
            },
          },
        }),
        stderr: "",
      };
    },
  };
  const state = input(reader);
  state.ctx = createContext({
    fleet: fleetOf(
      forkRepos.map((forkRepo, index) => ({
        id: `read-${index + 1}`,
        repo: forkRepo,
        upstream: `osdu/platform/system/read-${index + 1}`,
      })),
    ),
    clock: { now: () => now },
  });
  state.clock = state.ctx.clock;
  const oldRepo = structuredClone(required(state.facts.github.data?.repos[repo]));
  const oldLists = structuredClone(required(state.facts.github.data?.lists?.[repo]));
  required(state.facts.github.data).repos = Object.fromEntries(
    forkRepos.map((forkRepo) => [
      forkRepo,
      { ...oldRepo, repo: forkRepo, url: `https://github.com/${forkRepo}` },
    ]),
  );
  required(state.facts.github.data).lists = Object.fromEntries(
    forkRepos.map((forkRepo) => [
      forkRepo,
      structuredClone({
        ...oldLists,
        pullRequests: {
          ...oldLists.pullRequests,
          read: {
            ...oldLists.pullRequests.read,
            object: githubListKey(forkRepo, "pullRequests"),
          },
        },
        issues: {
          ...oldLists.issues,
          read: { ...oldLists.issues.read, object: githubListKey(forkRepo, "issues") },
        },
        pastPrs: {
          ...oldLists.pastPrs,
          read: { ...oldLists.pastPrs.read, object: githubListKey(forkRepo, "pastPrs") },
        },
        closedIssues: {
          ...oldLists.closedIssues,
          read: {
            ...oldLists.closedIssues.read,
            object: githubListKey(forkRepo, "closedIssues"),
          },
        },
      }),
    ]),
  );
  state.facts.runs = {
    data: Object.fromEntries(
      forkRepos.map((forkRepo) => [forkRepo, { sync: [], template: [], cascade: [], main: [] }]),
    ),
  };
  state.reads.github = forkRepos.map((forkRepo) => ({
    source: "github",
    object: forkRepo,
    observedAt: oldAt,
    completeness: complete,
  }));
  state.reads.runs = forkRepos.map((forkRepo) => ({
    source: forkRepo,
    object: "fork-runs",
    observedAt: oldAt,
    completeness: complete,
  }));

  const reading = readRolloutScope(state);
  await allRunsStarted;
  for (const forkRepo of [...forkRepos].reverse()) {
    runGates[forkRepos.indexOf(forkRepo)]?.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await expect(reading).resolves.toEqual({ failed: true });

  expect(completed).toEqual([...forkRepos].reverse());
  for (const [index, forkRepo] of forkRepos.entries()) {
    const repoFact = required(state.facts.github.data?.repos[forkRepo]);
    const lists = required(state.facts.github.data?.lists?.[forkRepo]);
    if (forkRepo === failedRepo) {
      expect(repoFact).toEqual({
        ...oldRepo,
        repo: forkRepo,
        url: `https://github.com/${forkRepo}`,
      });
      expect(lists.pullRequests.read).toMatchObject({
        object: githubListKey(forkRepo, "pullRequests"),
        observedAt: now.toISOString(),
        failure: expect.stringContaining(`${forkRepo} pulls offline`),
        retainedFrom: oldAt,
      });
      expect(lists.issues.data).toEqual(oldLists.issues.data);
      expect(lists.pastPrs.data).toEqual(oldLists.pastPrs.data);
      expect(lists.closedIssues.data).toEqual(oldLists.closedIssues.data);
      expect(state.facts.runs.data?.[forkRepo]?.sync).toEqual([]);
      expect(state.facts.rolloutRead?.forks[forkRepo]).toMatchObject({
        readAt: null,
        scheduledRun: "ended",
      });
      continue;
    }
    expect(repoFact).toMatchObject({
      repo: forkRepo,
      prs: [{ number: pulls[forkRepo]?.number }],
      openPrs: 1,
    });
    expect(lists.pullRequests).toMatchObject({
      read: {
        object: githubListKey(forkRepo, "pullRequests"),
        observedAt: now.toISOString(),
        completeness: complete,
      },
      data: { rows: [{ number: pulls[forkRepo]?.number }], total: 1 },
    });
    expect(state.facts.runs.data?.[forkRepo]?.sync).toEqual([
      expect.objectContaining({ id: rawRun().id + index + 1 }),
    ]);
    expect(state.facts.rolloutRead?.forks[forkRepo]).toMatchObject({
      readAt: now.toISOString(),
      scheduledRun: "ended",
    });
  }
  expect(Object.keys(required(state.facts.github.data).repos).sort()).toEqual(
    [...forkRepos].sort(),
  );
  expect(Object.keys(required(state.facts.github.data).lists ?? {}).sort()).toEqual(
    [...forkRepos].sort(),
  );
  expect(state.reads.github).toHaveLength(forkRepos.length);
  expect(state.reads.github?.find((record) => record.object === failedRepo)).toMatchObject({
    observedAt: now.toISOString(),
    failure: expect.stringContaining(`${failedRepo} pulls offline`),
    retainedFrom: oldAt,
  });
  expect(state.reads.runs).toHaveLength(forkRepos.length);
  expect(state.reads.runs?.find((record) => record.source === failedRepo)).toMatchObject({
    observedAt: now.toISOString(),
    failure: expect.stringContaining(`${failedRepo} sync offline`),
    retainedFrom: oldAt,
  });
  expect(state.cache.budget.deferred).toEqual([
    { area: "rollout", reason: "rollout read incomplete" },
  ]);
});

it("waits for the scheduled run list before reading the rewritten PR head", async () => {
  const rewritten = structuredClone(pr);
  rewritten.headRefOid = "f".repeat(40);
  required(required(rewritten.commits?.nodes?.[0]).commit).oid = rewritten.headRefOid;
  const state = input(exec(() => false, { afterScheduled: [rewritten] }));
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: false });
  expect(state.facts.github.data?.repos[repo]?.prs[0]?.headSha).toBe(rewritten.headRefOid);
});

it("counts every open template-sync PR and accepts a whole empty list", async () => {
  const other = structuredClone(pr);
  other.number += 1;
  const pending = rollupOf(other).contexts?.nodes?.find(
    (node) => node?.checkSuite?.workflowRun?.workflow?.name === "CodeQL Analysis",
  );
  if (pending) pending.status = "IN_PROGRESS";
  const pendingState = input(exec(() => false, { pulls: [pr, other] }));
  await readRolloutScope(pendingState);
  expect(pendingState.facts.rolloutRead?.forks[repo]?.checksEnded).toBe(false);

  const emptyState = input(exec(() => false, { pulls: [] }));
  await readRolloutScope(emptyState);
  expect(emptyState.facts.rolloutRead?.forks[repo]?.checksEnded).toBe(true);
});

it("does not end on a cut open PR list", async () => {
  const state = input(exec(() => false, { pulls: [pr], openPrs: 2 }));
  await readRolloutScope(state);
  expect(state.facts.rolloutRead?.forks[repo]?.checksEnded).toBe(false);
  expect(state.facts.github.data?.lists?.[repo]?.pullRequests.read.completeness).toEqual({
    kind: "cut",
    reason: "pullRequests",
    read: 1,
    total: 2,
  });
});

it("leaves GitHub and run facts alone when no previous fork sweep exists", async () => {
  const state = input(exec(() => false));
  required(state.facts.github.data).repos = {};
  required(state.facts.github.data).lists = {};
  const before = structuredClone(state.facts.github);
  const runsBefore = structuredClone(state.facts.runs);
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: true });
  expect(state.facts.github).toEqual(before);
  expect(state.facts.runs).toEqual(runsBefore);
  expect(state.facts.rolloutRead?.forks[repo]).toEqual({
    repo,
    slot: null,
    readAt: null,
    scheduledRun: "not read",
    checksEnded: false,
  });
});

it("projects an approval read after the last full sweep through the template merge row", async () => {
  const { reads: savedReads, ...saved } = structuredClone(capturedMergeSweep);
  const facts = factsSchema.parse({ ...emptyFacts(), ...saved });
  const scopeAt = new Date(required(facts.github.at));
  const context = createContext({
    fleet: fleetOf(liveServices.filter(({ repo: name }) => name === repo)),
    clock: { now: () => scopeAt },
  });
  const projectionContext = createContext({
    fleet: fleetOf(
      liveServices.filter(
        ({ repo: name }) => name === repo || name === "Azure/osdu-spi-crs-conversion",
      ),
    ),
    clock: { now: () => scopeAt },
  });
  const rolloutFacts = capturedLiveFacts();
  for (const entry of Object.values(required(rolloutFacts.github.data).repos)) entry.pastPrs ??= [];
  const model = buildModel(rolloutFacts, LIVE_NOW, {}, projectionContext);
  required(facts.fleet.data).rollout = null;
  required(facts.github.data?.repos[repo]).syncCrons = ["0 1 * * *"];
  const savedPull = required(
    required(required(facts.github.data?.lists?.[repo]).pullRequests.data).rows[0],
  );
  savedPull.reviewDecision = "REVIEW_REQUIRED";
  const reads: SweepReads = {
    github: savedReads.github.map((record) => readRecordSchema.parse(record)),
    template: savedReads.template.map((record) => readRecordSchema.parse(record)),
    fleet: savedReads.fleet.map((record) => readRecordSchema.parse(record)),
  };
  reads.github = [
    ...(reads.github ?? []),
    {
      source: "github",
      object: TEMPLATE_REPO,
      observedAt: scopeAt.toISOString(),
      completeness: complete,
    },
  ];
  reads.fleet = [
    ...(reads.fleet ?? []),
    {
      source: TEMPLATE_REPO,
      object: ".github/fleet/rollout.json",
      observedAt: scopeAt.toISOString(),
      completeness: complete,
    },
  ];
  const state = {
    ctx: context,
    exec: exec(() => false, {
      fork: { marker: { text: required(facts.github.data?.repos[repo]).marker } },
    }),
    clock: context.clock,
    force: false,
    facts,
    cache: emptyCache(),
    reads,
  };
  const row = () =>
    required(
      projectTemplateMerges(
        state.facts,
        projectionContext,
        state.reads,
        scopeAt.getTime(),
        model,
      ).pullRequests.find((candidate) => candidate.repo === repo && candidate.number === pr.number),
    );
  expect(row().heldReason).toContain("needs review");

  await readRolloutScope(state);
  expect(row().bindingHolds).toEqual([]);
  expect(row()).toMatchObject({
    eligible: true,
    evidence: { reviewDecision: "APPROVED", approvalAtHead: true },
  });
});

it("leaves the last sweep's failed whole-fork and whole-repository reads failed after a success", async () => {
  const state = input(exec(() => false));
  const failed = (source: string, object: string) => ({
    source,
    object,
    observedAt: "2026-12-20T01:59:00.000Z",
    completeness: complete,
    failure: "sweep 502",
    retainedFrom: "2026-12-20T01:00:00.000Z",
  });
  const runs = failed(repo, "fork-runs");
  const github = failed("github", repo);
  state.reads.runs = [runs];
  state.reads.github = [github];
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: false });
  expect(state.reads.runs).toEqual([runs]);
  expect(state.reads.github).toEqual([github]);
});

it("names the run list that failed, not the throttle another list met", async () => {
  const base = exec(() => false);
  const errors = Object.entries({
    schedule: "You have exceeded a secondary rate limit (HTTP 403)",
    "/sync.yml/": "Service Unavailable (HTTP 503)",
  });
  const state = input({
    ...base,
    runJSON: async (cmd, args, options) => {
      const error = errors.find(([part]) => args[1]?.includes(part))?.[1];
      return error ? { ok: false, code: 1, error } : base.runJSON(cmd, args, options);
    },
  });
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: true });
  const read = state.reads.runs?.find(({ object }) => object === "fork-runs");
  expect(read).toMatchObject({ failure: expect.stringContaining("HTTP 503") });
  expect(read).toMatchObject({ failure: expect.not.stringContaining("rate limit") });
});

it("marks a failed run list as unread instead of retaining its current fork-runs read", async () => {
  const state = input(exec(() => false, { failRun: "sync" }));
  state.facts.runs = {
    data: {
      [repo]: {
        sync: [],
        template: [],
        cascade: [],
        main: [],
      },
    },
  };
  const oldRuns = structuredClone(state.facts.runs.data?.[repo]);
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: true });
  expect(state.facts.runs.data?.[repo]).toEqual(oldRuns);
  const read = state.reads.runs?.find(
    ({ source, object }) => source === repo && object === "fork-runs",
  );
  expect(read).toMatchObject({
    observedAt: now.toISOString(),
    failure: expect.stringContaining("sync offline"),
    retainedFrom: "2026-12-20T01:59:00.000Z",
  });
  expect(state.facts.rolloutRead?.forks[repo]).toMatchObject({
    readAt: null,
    scheduledRun: "ended",
    checksEnded: true,
  });
});

it.each([
  ["running", "running"],
  ["none", "never started"],
] as const)("reports the night's scheduled run as %s", async (scheduled, expected) => {
  const state = input(exec(() => false, { scheduled }));
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: false });
  expect(state.facts.rolloutRead?.forks[repo]?.scheduledRun).toBe(expected);
});

describe("a template pull request merged by hand between sweeps", () => {
  const service = "storage";
  const storage = `Azure/osdu-spi-${service}`;
  const others = ["file", "search"].map((id) => `Azure/osdu-spi-${id}`);
  const mergeSha = "e".repeat(40);
  const mergedAt = new Date(LIVE_NOW.getTime() - 60_000).toISOString();

  function live() {
    const facts = capturedLiveFacts();
    const reads: SweepReads = {
      github: githubEvidence(facts),
      template: templateEvidence(facts),
      runs: liveServices.map(({ repo: name }) => ({
        source: name,
        object: "fork-runs",
        observedAt: LIVE_NOW.toISOString(),
        completeness: complete,
      })),
    };
    const github = required(facts.github.data);
    github.lists = Object.fromEntries(
      Object.values(github.repos).map(({ repo: name, prs, pastPrs }) => {
        const read = (field: keyof GithubLists) => ({
          source: GITHUB_LIST_SOURCE,
          object: githubListKey(name, field),
          observedAt: LIVE_NOW.toISOString(),
          completeness: complete,
        });
        return [
          name,
          {
            pullRequests: { read: read("pullRequests"), data: { rows: prs, total: prs.length } },
            issues: { read: read("issues"), data: { rows: [], total: 0 } },
            pastPrs: { read: read("pastPrs"), data: { rows: pastPrs ?? [], wholeSince: null } },
            closedIssues: { read: read("closedIssues"), data: { rows: [], wholeSince: null } },
          },
        ];
      }),
    );
    for (const name of others)
      required(required(github.repos[name]).prs[0]).reviewDecision = "APPROVED";
    return { facts, reads, pull: required(required(github.repos[storage]).prs[0]) };
  }

  const validation = (status: string, conclusion: string | null) => ({
    ...rawRun(),
    id: 41,
    name: "Validation",
    path: ".github/workflows/validate.yml",
    event: "push",
    status,
    conclusion,
    created_at: mergedAt,
    updated_at: LIVE_NOW.toISOString(),
    head_branch: "main",
    head_sha: mergeSha,
  });

  function read(state: ReturnType<typeof live>, options: ExecOptions) {
    const context = createContext({
      fleet: fleetOf(liveServices.filter(({ id }) => id === service)),
      clock: { now: () => LIVE_NOW },
    });
    return readRolloutScope({
      ctx: context,
      exec: exec(() => false, options),
      clock: context.clock,
      force: false,
      facts: state.facts,
      cache: emptyCache(),
      reads: state.reads,
    });
  }

  const merged = ({ pull }: ReturnType<typeof live>, mainRuns: object[] = []): ExecOptions => ({
    pulls: [],
    mainRuns,
    fork: {
      nameWithOwner: storage,
      url: `https://github.com/${storage}`,
      main: { target: { oid: mergeSha, committedDate: mergedAt } },
      marker: { text: `${pull.headMarker}\n` },
      pastPrs: {
        nodes: [
          rawPast({
            number: pull.number,
            url: pull.url,
            headRefName: pull.head,
            createdAt: pull.createdAt,
            updatedAt: mergedAt,
            mergedAt,
            mergeCommit: {
              oid: mergeSha,
              file: { object: { text: `${pull.headMarker}\n` } },
            },
          }),
        ],
      },
    },
  });

  function openOnTarget({ pull }: ReturnType<typeof live>): RawPr {
    const next = structuredClone(pr);
    next.number = pull.number + 1;
    next.headRefName = pull.head;
    required(required(next.headRef ?? undefined).target ?? undefined).file = {
      object: { text: required(pull.headMarker) },
    };
    return next;
  }

  function rolloutOf({ facts, reads }: ReturnType<typeof live>) {
    const rollout = required(
      buildModel(facts, LIVE_NOW, { reads, rolloutPhaseEvidence: true }, liveContext).rollout,
    );
    return {
      rollout,
      fork: required(rollout.forks.find(({ repo: name }) => name === storage)),
      offered: [...rollout.dispatchNext, ...rollout.dispatchWaits].some(
        ({ repo: name }) => name === storage,
      ),
    };
  }

  function planOf(state: ReturnType<typeof live>) {
    const { rollout } = rolloutOf(state);
    // Past its first merge, which is green, so only storage can hold file and search.
    rollout.forks = ["dataset", service, "file", "search"].map((id) =>
      required(rollout.forks.find((fork) => fork.service === id)),
    );
    rollout.ordering = [{ service: "search", after: [service] }];
    rollout.lanes = { ...rollout.lanes, cap: 5, busy: 0 };
    required(rollout.phaseEvidence).laneLoad = { cap: 5, inflight: [] };
    for (const { repo: name, phaseEvidence } of rollout.forks)
      if (others.includes(name)) required(phaseEvidence).autoMerge = false;
    return planRolloutPhase({
      model: rollout,
      targetRead: true,
      environment: "free",
      otherRollout: false,
      now: LIVE_NOW,
      schedule: { crons: [] },
      phase: {
        kind: "merge",
        state: "active",
        commit: rollout.target,
        targets: others.map((name) => {
          const pull = required(required(state.facts.github.data?.repos[name]).prs[0]);
          return {
            service: name.replace("Azure/osdu-spi-", ""),
            repo: name,
            number: pull.number,
            headSha: pull.headSha,
          };
        }),
        ledger: { file: { state: "pending" }, search: { state: "pending" } },
      },
    });
  }

  it("shows the fork as Verify and never offers it for Sync Template", async () => {
    const state = live();
    expect(rolloutOf(state).fork.stage).toBe("Review");
    await expect(read(state, merged(state))).resolves.toEqual({ failed: false });
    const { fork, offered } = rolloutOf(state);
    expect(fork).toMatchObject({
      stage: "Verify",
      unread: false,
      onTarget: true,
      settle: { state: "pending" },
      merged: { number: state.pull.number },
    });
    expect(offered).toBe(false);
  });

  it.each<[string, (state: ReturnType<typeof live>) => ExecOptions]>([
    [
      "main went back to its previous marker",
      (state) => {
        const answer = merged(state);
        const marker = { text: required(state.facts.github.data?.repos[storage]).marker };
        return { ...answer, fork: { ...answer.fork, marker } };
      },
    ],
    [
      "the merge carried an older marker",
      (state) => {
        const older = required(state.facts.github.data?.repos[storage]).marker;
        return merged({ ...state, pull: { ...state.pull, headMarker: required(older) } });
      },
    ],
    [
      "main went back and another pull request is open on the target",
      (state) => {
        const answer = merged(state);
        const marker = { text: required(state.facts.github.data?.repos[storage]).marker };
        return {
          ...answer,
          fork: {
            ...answer.fork,
            marker,
            pullRequests: { totalCount: 1, nodes: [openOnTarget(state)] },
          },
        };
      },
    ],
    [
      "another pull request is open on the target",
      (state) => {
        const answer = merged(state);
        return {
          ...answer,
          fork: { ...answer.fork, pullRequests: { totalCount: 1, nodes: [openOnTarget(state)] } },
        };
      },
    ],
    [
      "its open pull requests are read in part",
      (state) => {
        const answer = merged(state);
        return { ...answer, fork: { ...answer.fork, pullRequests: { totalCount: 1, nodes: [] } } };
      },
    ],
  ])("reads the fork as Not read and offers nothing when %s", async (_label, answer) => {
    const state = live();
    await expect(read(state, answer(state))).resolves.toEqual({ failed: false });
    const { fork, offered } = rolloutOf(state);
    expect(fork).toMatchObject({
      stage: "Not read",
      unread: true,
      onTarget: false,
      settle: { state: "pending" },
    });
    expect(offered).toBe(false);
    expect(planOf(state).send).toEqual([]);
  });

  it("does not read a fresh open list beside the marker of an older read as Deliver", async () => {
    const state = live();
    const old = structuredClone(required(state.facts.github.data?.repos[storage]));
    await read(state, merged(state));
    const row = required(state.facts.github.data?.repos[storage]);
    row.marker = old.marker as string;
    row.pastPrs = old.pastPrs ?? [];
    required(state.facts.github.data?.lists?.[storage]).pastPrs.data = {
      rows: row.pastPrs,
      wholeSince: null,
    };
    const { fork, offered } = rolloutOf(state);
    expect(fork).toMatchObject({ stage: "Not read", unread: true });
    expect(offered).toBe(false);
  });

  it.each<[string, object[], string, string[], string[]]>([
    ["not seen", [], "Verify", [], []],
    ["running", [validation("in_progress", null)], "Verify", [], []],
    ["red", [validation("completed", "failure")], "Not read", [], ["main-failed"]],
    ["green", [validation("completed", "success")], "Not read", ["file", "search"], []],
  ])(
    "judges the forks behind it by its main run when that is %s",
    async (_label, runs, stage, send, stops) => {
      const state = live();
      expect(planOf(state).send.map((target) => target.service)).toEqual(["file"]);
      await expect(read(state, merged(state, runs))).resolves.toEqual({ failed: false });
      expect(rolloutOf(state).fork.stage).toBe(stage);
      const plan = planOf(state);
      expect(plan.send.map((target) => target.service)).toEqual(send);
      expect(plan.stops.map(({ code }) => code)).toEqual(stops);
      expect(plan.waiting.some(({ target }) => target.service === "search")).toBe(
        !send.includes("search"),
      );
    },
  );

  it.each<[string, string, (options: ExecOptions) => ExecOptions]>([
    ["its main runs", "Verify", (options) => ({ ...options, failRun: "main" })],
    [
      "main's marker",
      "Not read",
      ({ fork, ...options }) => ({
        ...options,
        fork: { ...fork, marker: null },
        errors: [failedPart("marker")],
      }),
    ],
  ])("holds the forks behind it when GitHub fails to read %s", async (_label, stage, change) => {
    const state = live();
    await expect(read(state, change(merged(state)))).resolves.toEqual({ failed: true });
    const { fork, offered } = rolloutOf(state);
    expect(fork).toMatchObject({ stage, settle: { state: "held", atLeast: true } });
    expect(offered).toBe(false);
    expect(planOf(state)).toMatchObject({ send: [], stops: [], mergeBatch: [service] });
  });

  it("releases the ordered fork once a sweep proves nothing is left to take", async () => {
    const state = live();
    await read(state, merged(state, [validation("completed", "success")]));
    Object.assign(required(state.facts.template.data?.syncs?.[storage]), {
      forkHead: mergeSha,
      marker: state.pull.headMarker,
    });
    expect(rolloutOf(state).fork.stage).toBe("Current");
    expect(planOf(state).send.map((target) => target.service)).toEqual(["file", "search"]);
  });
});
