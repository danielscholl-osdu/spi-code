// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import { serviceRuns } from "../../src/brief/service-runs.js";
import { readServiceRuns } from "../../src/collect/service-runs.js";
import { fleetOf } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import { factsSchema } from "../../src/facts-schema.js";
import type { ServiceRun, ServiceRunsFact } from "../../src/service-runs.js";
import {
  actionGh,
  actionPage,
  actionRun,
  actionWorkflow,
  serviceViewRepo,
  serviceViews1116Overlay,
  serviceViewsContext,
  serviceViewsForks,
  serviceViewsResponse,
} from "../fixtures/service-views-1116-overlay.js";
import { sweep1116Facts } from "../sweep-1116.js";

const repo = "test/search";
const now = "2026-11-16T09:00:00Z";
const at = Date.parse(now);
const listPath = `repos/${repo}/actions/workflows?per_page=100`;
const mainPath = `repos/${repo}/actions/workflows/1/runs?branch=main&per_page=30`;
const anyPath = `repos/${repo}/actions/workflows/1/runs?per_page=30`;
const branchPath = `${anyPath}&branch=release%2Fnext`;
const earlierPath = `repos/${repo}/actions/runs/1/attempts/1`;
const jobPath = `repos/${repo}/actions/runs/1/attempts/1/jobs?per_page=100&page=1`;
const run = (id: number, overrides: Partial<ServiceRun> = {}) => actionRun(repo, id, overrides);
const pass = run(1);
const red = { ...pass, conclusion: "failure" };
const later = "2026-11-16T08:00:00Z";
const empty = actionPage();
const jobs = {
  total: 1,
  jobs: [
    {
      id: 91,
      name: "Build",
      status: "completed",
      conclusion: "failure",
      started_at: "2026-11-16T03:02:00Z",
      completed_at: "2026-11-16T03:05:00Z",
      html_url: `${red.url}/job/91`,
      steps: [{ number: 1, name: "Run Maven", status: "completed", conclusion: "failure" }],
    },
  ],
};

async function sweep({
  recent = actionPage(pass),
  main = actionPage(pass),
  any = empty,
  branch = empty,
  earlier = new Error("HTTP 404 Not Found") as ServiceRun | Error,
  job = jobs as unknown,
  previous = {} as Record<string, ServiceRunsFact>,
  atMs = at,
}: {
  recent?: { total: number; runs: unknown[] } | Error;
  main?: ReturnType<typeof actionPage> | Error;
  any?: ReturnType<typeof actionPage> | Error;
  branch?: ReturnType<typeof actionPage> | Error;
  earlier?: ServiceRun | Error;
  job?: unknown;
  previous?: Record<string, ServiceRunsFact>;
  atMs?: number;
} = {}) {
  const paths: string[] = [];
  const gh = actionGh((path, jq) => {
    if (path === listPath) return { total: 1, workflows: [actionWorkflow(1)] };
    if (path === mainPath) return main;
    if (path === anyPath) return any;
    if (path === branchPath) return branch;
    if (path === earlierPath) return earlier;
    if (path.includes("/jobs?")) return typeof job === "function" ? job(path) : job;
    if (path.startsWith(`repos/${repo}/actions/runs?per_page=60&created=`)) {
      for (const field of [
        ".head_branch",
        "event",
        ".pull_requests[0].number",
        ".head_sha",
        ".display_title",
      ])
        expect(jq).toContain(field);
      return recent;
    }
    throw new Error(`Unexpected request ${path}`);
  }, paths);
  const ctx = createContext({
    fleet: fleetOf([{ id: "search", repo, upstream: "test/search" }]),
    clock: { now: () => new Date(atMs) },
  });
  const facts = await readServiceRuns(gh, ctx, previous);
  const fact = facts[repo];
  return {
    facts,
    fact,
    paths: paths.slice(1),
    workflow: fact?.history?.workflows?.[0],
    view: serviceRuns(fact),
  };
}

test.each(["pull_request", "pull_request_target", "pull_request_review"])(
  "a later %s pass on a branch called main never clears main's failure",
  async (event) => {
    const pr = run(2, { event, prNumber: 77, revision: "feed", createdAt: later });
    const { fact, view, workflow } = await sweep({
      recent: actionPage(pr, red),
      main: actionPage(pr, red),
    });
    expect(workflow).toMatchObject({ scope: "main", result: { id: 1, conclusion: "failure" } });
    expect(fact?.history?.runs).toContainEqual(pr);
    expect(view).toMatchObject({
      count: 1,
      workflows: [{ runs: [{ id: 1 }], label: { result: "failure", branch: "main" } }],
      failing: [{ run: { id: 1 }, job: "Build", step: "Run Maven" }],
    });
  },
);

test("a PR failure cannot stand on a working main, or make a fork branch called main into main", async () => {
  const pr = run(2, { event: "pull_request", conclusion: "failure", createdAt: later });
  const valid = await sweep({ recent: actionPage(pr), main: actionPage(pr, pass) });
  expect(valid.view).toMatchObject({
    count: 0,
    workflows: [{ runs: [{ id: 1 }], label: { result: "success" } }],
  });
  const onlyPr = await sweep({ recent: actionPage(pr), main: actionPage(pr) });
  expect(onlyPr.workflow?.scope).toBeUndefined();
  expect(onlyPr.workflow?.result).toBeUndefined();
  expect(onlyPr.paths).toEqual([listPath, mainPath]);
});

test("positive empty main history proves off main, but a Dependabot PR never decides", async () => {
  const pr = run(2, {
    event: "pull_request_target",
    branch: "dependabot/maven",
    conclusion: "failure",
  });
  const { workflow, view, paths } = await sweep({
    recent: actionPage(pr),
    main: empty,
    any: actionPage(pr),
  });
  expect(paths).toEqual([listPath, mainPath, anyPath]);
  expect(workflow).toMatchObject({ scope: "off-main", wholeSince: "2026-11-02T09:00:00.000Z" });
  expect(workflow?.result).toBeUndefined();
  expect(view).toMatchObject({ count: 0, workflows: [] });
});

test("an off-main failure is reread on its named branch, where a decisive pass clears it", async () => {
  const failed = { ...red, branch: "release/next" };
  const pr = run(3, { event: "pull_request", branch: "release/next", createdAt: later });
  const first = await sweep({ recent: actionPage(failed), main: empty, any: actionPage(failed) });
  expect(first.view).toMatchObject({
    count: 1,
    workflows: [{ label: { branch: "release/next" } }],
  });
  const unrelated = run(2, { branch: "develop", createdAt: later });
  const held = await sweep({
    previous: first.facts,
    recent: actionPage(pr, unrelated, failed),
    branch: actionPage(pr, failed),
  });
  expect(held.paths).toEqual([listPath, branchPath]);
  expect(held.view).toMatchObject({ count: 1 });
  const refreshed = await sweep({
    previous: held.facts,
    recent: actionPage(pr, unrelated, failed),
    main: empty,
    branch: actionPage(pr, failed),
    atMs: at + 6 * 60 * 60 * 1000,
  });
  expect(refreshed.paths).toEqual([listPath, mainPath, branchPath]);
  expect(refreshed.view).toMatchObject({ count: 1 });
  const cleared = await sweep({
    previous: held.facts,
    recent: actionPage(unrelated, failed),
    branch: actionPage({ ...unrelated, branch: "release/next" }),
  });
  expect(cleared.paths).toEqual([listPath, branchPath]);
  expect(cleared.view).toMatchObject({
    count: 0,
    workflows: [{ label: { result: "success", branch: "release/next" } }],
  });
});

test("an older failure outside the recent page and 14-day bars is found and kept until 404", async () => {
  const old = { ...red, createdAt: "2026-10-01T03:00:00Z" };
  const first = await sweep({ recent: empty, main: actionPage(old) });
  expect(first.paths).toEqual([listPath, mainPath, jobPath]);
  expect(first.view).toMatchObject({
    count: 1,
    workflows: [],
    failing: [{ run: { id: 1 }, job: "Build" }],
  });
  const gone = await sweep({
    previous: first.facts,
    recent: empty,
    main: new Error("gh: HTTP 404 Not Found"),
  });
  expect(gone.workflow).toBeUndefined();
  expect(gone.view).toMatchObject({ count: 0 });
});

test("30 cancelled runs only prove coverage back to the oldest run and no decisive result", async () => {
  const cancelled = Array.from({ length: 30 }, (_, i) => run(i + 2, { conclusion: "cancelled" }));
  const { fact, view, workflow } = await sweep({
    recent: { total: 600, runs: cancelled },
    main: { total: 31, runs: cancelled },
  });
  expect(fact?.read.completeness).toMatchObject({ kind: "cut" });
  expect(workflow).toMatchObject({ scope: "main", wholeSince: "2026-11-16T03:00:00.000Z" });
  expect(workflow?.result).toBeUndefined();
  expect(view).toMatchObject({
    cut: true,
    count: 0,
    workflows: [{ label: { result: "unknown" } }],
  });
});

test("a failed main read keeps held history; on a cold read it never proves off main", async () => {
  const forbidden = new Error("HTTP 403 Forbidden");
  const cold = await sweep({ recent: empty, main: forbidden });
  expect(cold.paths).toEqual([listPath, mainPath]);
  expect(cold.workflow).toMatchObject({ unread: true });
  expect(cold.workflow?.scope).toBeUndefined();
  expect(cold.workflow?.result).toBeUndefined();
  const first = await sweep({ recent: empty, main: actionPage(red) });
  const held = await sweep({
    previous: first.facts,
    recent: empty,
    main: forbidden,
    atMs: at + 1000,
  });
  expect(held.workflow).toMatchObject({ unread: true, result: { id: 1 } });
  expect(held.fact?.workflowReads).toContainEqual(
    expect.objectContaining({
      object: mainPath,
      failure: expect.stringContaining("403"),
      retainedFrom: new Date(at).toISOString(),
    }),
  );
  expect(held.view).toMatchObject({ cut: true, count: 1, workflows: [{ runs: [{ id: 1 }] }] });
  const restored = await sweep({
    previous: held.facts,
    recent: empty,
    main: actionPage(pass),
    atMs: at + 2000,
  });
  expect(restored.workflow?.unread).toBeUndefined();
  expect(restored.view).toMatchObject({ count: 0 });
});

test("a standing failure is reread while the recent page overlaps and finds a retry on its old run", async () => {
  const first = await sweep({ recent: actionPage(red), main: actionPage(red) });
  const retry = { ...red, attempt: 2, status: "in_progress", conclusion: undefined };
  const overlap = { total: 2, runs: [run(2, { event: "pull_request", createdAt: later }), red] };
  const held = await sweep({
    previous: first.facts,
    recent: overlap,
    main: actionPage(retry),
    atMs: at + 1000,
  });
  expect(held.paths).toEqual([listPath, mainPath]);
  expect(held.view).toMatchObject({
    count: 1,
    workflows: [
      {
        runs: [
          { id: 1, attempt: 1, tone: "error" },
          { id: 1, attempt: 2, tone: "work" },
        ],
      },
    ],
  });
});

test.each([true, false])(
  "on a cold attempt 2, draws attempt 1 only if observed (%s)",
  async (found) => {
    const retry = { ...red, attempt: 2, status: "queued", conclusion: undefined };
    const first = await sweep({
      recent: actionPage(retry),
      main: actionPage(retry),
      earlier: found ? red : new Error("HTTP 404 Not Found"),
    });
    expect(first.paths).toEqual([listPath, mainPath, earlierPath, ...(found ? [jobPath] : [])]);
    expect(first.view).toMatchObject({ count: Number(found) });
    if (first.view.kind !== "read") throw new Error("Expected run history");
    expect(first.view.workflows[0]?.runs.map(({ attempt }) => attempt)).toEqual(
      found ? [1, 2] : [2],
    );
    const next = await sweep({
      previous: first.facts,
      recent: actionPage(retry),
      main: actionPage(retry),
    });
    expect(next.paths).toEqual([listPath, mainPath]);
  },
);

test("an overlapping page carries whole history, a gap, newer run or six hours reads again", async () => {
  const first = await sweep({ recent: empty, main: actionPage(pass) });
  const pr = run(2, { event: "pull_request", createdAt: "2026-11-16T09:00:01Z" });
  const old = run(3, { event: "pull_request", createdAt: "2026-11-16T08:59:59Z" });
  const overlap = await sweep({
    previous: first.facts,
    atMs: at + 2000,
    recent: { total: 3, runs: [pr, old] },
  });
  expect(overlap.paths).toEqual([listPath]);
  expect(overlap.workflow).toEqual({ ...first.workflow, wholeSince: "2026-11-02T09:00:02.000Z" });
  for (const { recent, atMs } of [
    { recent: { total: 3, runs: [pr] }, atMs: at + 2000 },
    { recent: actionPage({ ...pr, event: "push" }), atMs: at + 2000 },
    { recent: empty, atMs: at + 6 * 60 * 60 * 1000 },
  ])
    expect((await sweep({ previous: first.facts, recent, atMs })).paths).toEqual([
      listPath,
      mainPath,
    ]);
  const idle = await sweep({ recent: empty, main: empty, any: empty });
  expect(idle.workflow).toMatchObject({
    scope: "off-main",
    wholeSince: "2026-11-02T09:00:00.000Z",
  });
  expect(idle.view).toMatchObject({ cut: false, workflows: [] });
});

test("a failed job read keeps the standing result without guessing the cause", async () => {
  const { fact, view } = await sweep({
    main: actionPage(red),
    job: new Error("HTTP 403 Forbidden"),
  });
  expect(view).toMatchObject({ count: 1, failing: [{ job: undefined, step: undefined }] });
  expect(fact?.jobs[0]?.failure).toContain("Forbidden");
});

test("the four-fork overlay pins list, per-workflow and retry requests across two sweeps", async () => {
  const firstPaths: string[] = [];
  const secondPaths: string[] = [];
  const first = await readServiceRuns(
    actionGh(serviceViewsResponse, firstPaths),
    serviceViewsContext,
  );
  const second = await readServiceRuns(
    actionGh(serviceViewsResponse, secondPaths),
    serviceViewsContext,
    first,
  );
  for (const [index, id] of serviceViewsForks.entries()) {
    const repo = serviceViewRepo(id);
    const local = (paths: string[]) => paths.filter((path) => path.startsWith(`repos/${repo}/`));
    expect(
      local(firstPaths).filter((path) => path.endsWith("/workflows?per_page=100")),
    ).toHaveLength(1);
    expect(local(firstPaths).filter((path) => path.includes("?branch=main"))).toHaveLength(8);
    expect(local(firstPaths).filter((path) => path.endsWith("runs?per_page=30"))).toHaveLength(1);
    expect(
      local(secondPaths).filter((path) => path.endsWith("/workflows?per_page=100")),
    ).toHaveLength(1);
    expect(local(secondPaths).filter((path) => path.includes("/actions/runs?"))).toHaveLength(1);
    expect(local(secondPaths).filter((path) => path.includes("/actions/workflows/"))).toHaveLength(
      index === 0 ? 0 : 1,
    );
    expect(local(secondPaths).filter((path) => path.includes("/attempts/"))).toEqual([]);
    expect(second[repo]?.history?.failures).toEqual(first[repo]?.history?.failures);
  }
  expect(serviceRuns(first[serviceViewRepo("search")])).toMatchObject({ cut: false, count: 0 });
  expect(serviceRuns(first[serviceViewRepo("indexer")])).toMatchObject({
    count: 1,
    failing: [{ run: { id: 101, attempt: 1 } }],
  });
  const retry = serviceRuns(first[serviceViewRepo("storage")]);
  expect(retry).toMatchObject({ count: 1 });
  expect(retry.kind === "read" && retry.workflows[0]?.runs).toMatchObject([
    { id: 201, attempt: 1 },
    { id: 201, attempt: 2 },
  ]);
  expect(
    first[serviceViewRepo("file")]?.history?.workflows?.find(({ id }) => id === 7),
  ).toMatchObject({ unread: true });
  expect(first[serviceViewRepo("file")]?.workflowReads).toContainEqual(
    expect.objectContaining({
      failure: expect.stringContaining("rate limit"),
    }),
  );
  const overlay = factsSchema.parse(await serviceViews1116Overlay());
  expect(
    Object.values(overlay.github.data?.lists ?? {}).flatMap((lists) =>
      Object.values(lists).filter(({ read }) => !!read.failure),
    ),
  ).toHaveLength(4);
  expect(factsSchema.parse(sweep1116Facts()).github.data?.lists).toBeUndefined();
});

test("a held unfinished run is reread even when the recent page now shows it completed", async () => {
  const completed = run(2, { conclusion: "failure", createdAt: later });
  const unfinished = { ...completed, status: "queued", conclusion: undefined };
  const first = await sweep({ recent: actionPage(unfinished), main: actionPage(unfinished, pass) });
  const next = await sweep({
    previous: first.facts,
    recent: actionPage(completed),
    main: actionPage(completed, pass),
    atMs: at + 1000,
  });
  expect(next.paths).toContain(mainPath);
  expect(next.workflow?.result).toMatchObject({ id: 2, conclusion: "failure" });
});

test("a newly observed completed retry can supersede the standing result despite its old run creation date", async () => {
  const first = await sweep();
  const retried = { ...red, attempt: 2, updatedAt: "2026-11-16T09:00:01Z" };
  const next = await sweep({
    previous: first.facts,
    recent: actionPage(retried),
    main: actionPage(retried),
    atMs: at + 1000,
  });
  expect(next.paths).toContain(mainPath);
  expect(next.workflow?.result).toMatchObject({ id: 1, attempt: 2, conclusion: "failure" });
});

test.each([
  ["forge failure", new Error("HTTP 403 Forbidden")],
  ["malformed page", { total: 1, runs: [{ ...pass, workflowId: null }] }],
  ["invalid date", actionPage({ ...pass, startedAt: "yesterday" })],
  ["duplicate run", actionPage(pass, pass)],
])("keeps a prior page but marks a recent %s unread", async (_label, recent) => {
  const first = await sweep();
  const held = await sweep({
    recent,
    main: new Error("HTTP 403 Forbidden"),
    previous: first.facts,
    atMs: at + 1000,
  });
  expect(held.fact?.read).toMatchObject({
    failure: expect.any(String),
    retainedFrom: new Date(at).toISOString(),
  });
  expect(held.view).toMatchObject({ cut: true, workflows: [{ runs: [{ id: 1 }] }] });
});

test("reads every page of a new standing attempt's jobs once and replaces it with a later failure", async () => {
  const first = await sweep({
    main: actionPage(red),
    job: (path: string) =>
      path.endsWith("&page=1")
        ? { total: 2, jobs: [{ ...jobs.jobs[0], id: 90, conclusion: "success", steps: [] }] }
        : { total: 2, jobs: jobs.jobs },
  });
  expect(first.paths.slice(2)).toEqual([jobPath, jobPath.replace("&page=1", "&page=2")]);
  expect(first.view).toMatchObject({ count: 1, failing: [{ run: { id: 1 }, step: "Run Maven" }] });
  const failed = run(2, { conclusion: "failure", createdAt: later });
  const next = await sweep({ previous: first.facts, recent: empty, main: actionPage(failed) });
  expect(next.paths).toEqual([listPath, mainPath, jobPath.replace("runs/1", "runs/2")]);
  expect(next.view).toMatchObject({ count: 1, failing: [{ run: { id: 2 }, step: "Run Maven" }] });
});

test("a later main pass does not clear an already carried failure on its named branch", async () => {
  const failed = { ...red, branch: "release/next" };
  const first = await sweep({ recent: actionPage(failed), main: empty, any: actionPage(failed) });
  const mainPass = run(3, { createdAt: "2026-11-16T09:00:01Z" });
  const promoted = await sweep({
    previous: first.facts,
    atMs: at + 2000,
    recent: actionPage(mainPass),
    main: actionPage(mainPass),
  });
  expect(promoted.workflow).toMatchObject({
    scope: "main",
    result: { branch: "release/next", conclusion: "failure" },
  });
  expect(promoted.view).toMatchObject({ count: 1 });
  const ownPass = run(4, { branch: "release/next", createdAt: "2026-11-16T09:00:03Z" });
  const cleared = await sweep({
    previous: promoted.facts,
    atMs: at + 4000,
    recent: actionPage(mainPass, ownPass),
    branch: actionPage(ownPass),
  });
  expect(cleared.paths).toEqual([listPath, branchPath]);
  expect(cleared.workflow?.result).toMatchObject({ branch: "main", conclusion: "success" });
  expect(cleared.view).toMatchObject({ count: 0 });
});
