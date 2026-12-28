// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import { decideWorkflow, readServiceRuns, withAttempt } from "../../src/collect/service-runs.js";
import { fleetOf, TEMPLATE_REPO } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import { factsSchema } from "../../src/facts-schema.js";
import {
  readRunHistory,
  type ServiceRun,
  type ServiceRunsFact,
  type WorkflowHistory,
  workflowGroups,
} from "../../src/service-runs.js";
import {
  actionGh,
  actionPage,
  actionRun,
  actionWorkflow,
  serviceViewRepo,
  serviceViewsContext,
  serviceViewsForks,
  serviceViewsResponse,
} from "../fixtures/service-views-1116-overlay.js";
import { withWholeLists } from "../harness.js";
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

test.each(["read", "empty", "failed"] as const)(
  "reads osdu-spi's own run page in the %s state",
  async (state) => {
    const paths: string[] = [];
    const recent =
      state === "failed"
        ? new Error("offline")
        : actionPage(...(state === "read" ? [actionRun(TEMPLATE_REPO, 41)] : []));
    const gh = actionGh((path) => {
      if (path.startsWith(`repos/${TEMPLATE_REPO}/actions/runs?per_page=60&created=`))
        return recent;
      if (path === `repos/${TEMPLATE_REPO}/actions/workflows?per_page=100`)
        return { total: 0, workflows: [] };
      throw new Error(`Unexpected request ${path}`);
    }, paths);
    const ctx = createContext({
      fleet: fleetOf([]),
      clock: { now: () => new Date(now) },
    });
    const result = await readServiceRuns(gh, ctx, {}, {}, [TEMPLATE_REPO]);
    const fact = result[TEMPLATE_REPO];
    expect(fact).toBeDefined();
    expect(paths).toHaveLength(2);
    expect(fact?.read.source).toBe("runs");
    expect(fact?.read.object).toContain(`repos/${TEMPLATE_REPO}/actions/runs`);
    if (state === "failed") expect(fact?.read.failure).toContain("offline");
    else expect(fact?.read.failure).toBeUndefined();
    expect(fact?.history?.runs ?? []).toHaveLength(state === "read" ? 1 : 0);
  },
);

/** What one repository's history holds: its failures, and each drawn workflow's attempts and result. */
function seen(fact: ServiceRunsFact | undefined) {
  const history = readRunHistory(fact);
  if (!history) return { kind: "unread", count: null, workflows: [] } as const;
  const { cut, failures: failing, runs } = history;
  const workflows = workflowGroups(runs).map((group) => {
    const result = history.workflows?.find(({ id }) => id === group[0]?.workflowId)?.result;
    const label = { result: result?.conclusion ?? "unknown", branch: result?.branch };
    return { runs: group.sort((a, b) => a.id - b.id || a.attempt - b.attempt), label };
  });
  return { kind: "read", count: failing.length, cut, failing, workflows } as const;
}

async function sweep({
  list = { total: 1, workflows: [actionWorkflow(1)] },
  recent = actionPage(pass),
  main = actionPage(pass),
  any = empty,
  branch = empty,
  earlier = new Error("HTTP 404 Not Found") as ServiceRun | Error,
  job = jobs as unknown,
  previous = {} as Record<string, ServiceRunsFact>,
  atMs = at,
}: {
  list?: { total: number; workflows: ReturnType<typeof actionWorkflow>[] } | Error;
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
    if (path === listPath) return list;
    if (path === mainPath) return main;
    if (path === anyPath) return any;
    if (path === branchPath) return branch;
    if (/\/runs\/\d+\/attempts\/\d+$/.test(path)) return earlier;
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
    view: seen(fact),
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
      workflows: [{ runs: [{ id: 1 }, { id: 2 }], label: { result: "failure", branch: "main" } }],
      failing: [{ run: { id: 1 }, job: "Build", step: "Run Maven" }],
    });
  },
);

test("a PR failure cannot stand on a working main, or make a fork branch called main into main", async () => {
  const pr = run(2, { event: "pull_request", conclusion: "failure", createdAt: later });
  const valid = await sweep({ recent: actionPage(pr), main: actionPage(pr, pass) });
  expect(valid.view).toMatchObject({
    count: 0,
    workflows: [{ runs: [{ id: 1 }, { id: 2 }], label: { result: "success" } }],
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
  expect(view).toMatchObject({
    count: 0,
    workflows: [{ runs: [{ id: 2 }], label: { result: "unknown" } }],
  });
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
          { id: 1, attempt: 1, conclusion: "failure" },
          { id: 1, attempt: 2, status: "in_progress" },
          { id: 2, attempt: 1, conclusion: "success" },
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

test("a failed job read keeps the standing result and retries the same attempt", async () => {
  const first = await sweep({ main: actionPage(red), job: new Error("HTTP 403 Forbidden") });
  expect(first.view).toMatchObject({ count: 1, failing: [{ job: undefined, step: undefined }] });
  expect(first.fact?.jobs[0]?.failure).toContain("Forbidden");
  const next = await sweep({ previous: first.facts, main: actionPage(red), atMs: at + 1000 });
  expect(next.paths).toEqual([listPath, mainPath, jobPath]);
  expect(next.fact?.jobs).toEqual([expect.objectContaining({ object: jobPath })]);
  expect(next.fact?.jobs[0]?.failure).toBeUndefined();
  expect(next.view).toMatchObject({ count: 1, failing: [{ job: "Build", step: "Run Maven" }] });
});

test("the run history's own reads keep a real failure through a throttle, until each is read", async () => {
  const wrong = new Error("HTTP 503 Service Unavailable");
  const limit = new Error("HTTP 403 secondary rate limit");
  const failures = ({ fact }: Awaited<ReturnType<typeof sweep>>) =>
    [fact?.read, ...(fact?.workflowReads ?? []), ...(fact?.jobs ?? [])].flatMap(
      (r) => r?.failure ?? [],
    );
  const good = { recent: actionPage(red), main: actionPage(red) };
  const first = await sweep({ ...good, job: wrong });
  const offline = { list: wrong, recent: wrong, main: wrong, job: wrong };
  const held = await sweep({ ...offline, previous: first.facts, atMs: at + 1000 });
  expect(failures(held)).toHaveLength(4);
  const slowed = { list: limit, recent: limit, main: limit, job: limit };
  const throttled = await sweep({ ...slowed, previous: held.facts, atMs: at + 2000 });
  expect(failures(throttled)).toHaveLength(4);
  for (const failure of failures(throttled)) expect(failure).toContain("503");
  const read = await sweep({ ...good, previous: throttled.facts, atMs: at + 3000 });
  expect(failures(read)).toEqual([]);
  const alone = await sweep({ ...slowed, previous: read.facts, atMs: at + 4000 });
  for (const failure of failures(alone)) expect(failure).toContain("rate limit");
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
  expect(seen(first[serviceViewRepo("search")])).toMatchObject({ cut: false, count: 0 });
  expect(seen(first[serviceViewRepo("indexer")])).toMatchObject({
    count: 1,
    failing: [{ run: { id: 101, attempt: 1 } }],
  });
  const retry = seen(first[serviceViewRepo("storage")]);
  expect(retry).toMatchObject({ count: 1 });
  expect(retry.workflows[0]?.runs).toMatchObject([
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
  const again = await readServiceRuns(actionGh(serviceViewsResponse), serviceViewsContext);
  expect(again).toEqual(first);
  expect(factsSchema.parse({ ...sweep1116Facts(), serviceRuns: again }).serviceRuns).toEqual(first);
});

test("stored lists parse as they were written, whole, failed or absent", () => {
  const whole = withWholeLists(sweep1116Facts());
  expect(factsSchema.parse(whole)).toEqual(whole);
  const failing = ["pullRequests", "issues", "pastPrs", "closedIssues"] as const;
  for (const [index, id] of serviceViewsForks.entries()) {
    const list = whole.github.data?.lists?.[serviceViewRepo(id)]?.[failing[index] ?? "issues"];
    if (!list) throw new Error(`Missing stored lists for ${id}`);
    Object.assign(list.read, { failure: "HTTP 502", retainedFrom: "2026-11-16T20:00:00Z" });
  }
  const lists = factsSchema.parse(whole).github.data?.lists;
  expect(lists).toEqual(whole.github.data?.lists);
  expect(
    Object.values(lists ?? {}).flatMap((held) =>
      Object.values(held).filter(({ read }) => !!read.failure),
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

const forbidden = new Error("HTTP 403 Forbidden");
const missing = new Error("HTTP 404 Not Found");
const laterRed = run(2, { conclusion: "failure", createdAt: later });
const nextPass = run(3, { createdAt: "2026-11-16T10:00:00Z" });
const cancelledRetry = { ...laterRed, attempt: 2, conclusion: "cancelled" };
const cancelled = run(4, { conclusion: "cancelled", createdAt: "2026-11-17T09:00:00Z" });
const gapPage = { total: 200, runs: [cancelled] };
const cutoff = Date.parse("2026-11-02T09:00:00Z");
const fullWindow = new Date(cutoff).toISOString();
const state: WorkflowHistory = {
  ...actionWorkflow(1),
  scope: "main",
  lastReadAt: now,
  wholeSince: fullWindow,
  result: pass,
};
const pageRead = (page: ReturnType<typeof actionPage>, branchOnly = false) => ({
  kind: "page" as const,
  page,
  branchOnly,
  observedAt: now,
});
const release = (value: ServiceRun) => ({ ...value, branch: "release/next" });

test.each<{
  label: string;
  prior?: Partial<WorkflowHistory>;
  runs: ServiceRun[];
  recent?: ReturnType<typeof actionPage>;
  read: Parameters<typeof decideWorkflow>[3];
  result?: ServiceRun;
  unread?: true;
  wholeSince?: string;
}>([
  {
    label: "a keeps a failure through an unrelated pass",
    prior: { scope: "off-main", result: release(red) },
    runs: [nextPass],
    read: pageRead(actionPage(nextPass)),
    result: release(red),
    wholeSince: fullWindow,
  },
  {
    label: "a lets a later pass on the failing branch clear it",
    prior: { scope: "off-main", result: release(red) },
    runs: [release(nextPass)],
    read: pageRead(actionPage(release(nextPass))),
    result: release(nextPass),
    wholeSince: fullWindow,
  },
  {
    label: "a lets a later failure in scope replace a failure",
    prior: { scope: "off-main", result: release(red) },
    runs: [laterRed],
    read: pageRead(actionPage(laterRed)),
    result: laterRed,
    wholeSince: fullWindow,
  },
  {
    label: "a keeps a failure through a gap",
    prior: { result: red },
    runs: [red, cancelled],
    read: pageRead(gapPage),
    result: red,
    wholeSince: new Date(cancelled.createdAt).toISOString(),
  },
  {
    label: "a removes a failure on 404",
    prior: { result: red },
    runs: [red],
    read: { kind: "missing" },
  },
  {
    label: "b drops both the prior and a distinct retained pass across a gap",
    runs: [pass, nextPass, cancelled],
    read: pageRead(gapPage),
    wholeSince: new Date(cancelled.createdAt).toISOString(),
  },
  {
    label: "b can use a pass in the new page across a gap",
    runs: [pass, cancelled, nextPass],
    read: pageRead({ total: 200, runs: [cancelled, nextPass] }),
    result: nextPass,
    wholeSince: new Date(nextPass.createdAt).toISOString(),
  },
  {
    label: "b keeps a held pass after the page overlaps",
    runs: [pass],
    read: pageRead(empty),
    result: pass,
    wholeSince: fullWindow,
  },
  {
    label: "b keeps a held pass when a skipped read overlaps",
    runs: [pass],
    recent: empty,
    read: { kind: "skipped" },
    result: pass,
    wholeSince: fullWindow,
  },
  {
    label: "c suppresses an older pass while a retry's earlier attempt is missing",
    runs: [pass, cancelledRetry],
    read: pageRead(actionPage(cancelledRetry, pass)),
    wholeSince: fullWindow,
  },
  {
    label: "c keeps a pass once the retry's earlier attempt is known",
    runs: [pass, { ...laterRed, conclusion: "cancelled" }, cancelledRetry],
    read: pageRead(actionPage(cancelledRetry, pass)),
    result: pass,
    wholeSince: fullWindow,
  },
  {
    label: "c suppresses an older pass while the retry's earlier attempt is held unfinished",
    runs: [pass, { ...laterRed, status: "in_progress", conclusion: undefined }, cancelledRetry],
    read: pageRead(actionPage(cancelledRetry, pass)),
    wholeSince: fullWindow,
  },
  {
    label:
      "c suppresses an older pass while the retry's earlier attempt is held with no known status",
    runs: [pass, { ...laterRed, status: "unknown", conclusion: undefined }, cancelledRetry],
    read: pageRead(actionPage(cancelledRetry, pass)),
    wholeSince: fullWindow,
  },
  {
    label: "c keeps a failed earlier attempt beside an older one with no known status",
    runs: [
      pass,
      { ...laterRed, status: "unknown", conclusion: undefined },
      { ...laterRed, attempt: 2 },
      { ...cancelledRetry, attempt: 3 },
    ],
    read: pageRead(actionPage({ ...cancelledRetry, attempt: 3 }, pass)),
    result: { ...laterRed, attempt: 2 },
    wholeSince: fullWindow,
  },
  {
    label: "c lets a decisive retry supersede an earlier attempt with no known status",
    runs: [
      pass,
      { ...laterRed, status: "unknown", conclusion: undefined },
      { ...laterRed, attempt: 2, conclusion: "success" },
    ],
    read: pageRead(actionPage({ ...laterRed, attempt: 2, conclusion: "success" }, pass)),
    result: { ...laterRed, attempt: 2, conclusion: "success" },
    wholeSince: fullWindow,
  },
  {
    label: "c keeps a standing failure through an unresolved retry",
    prior: { result: red },
    runs: [red, cancelledRetry],
    read: pageRead(actionPage(cancelledRetry)),
    result: red,
    wholeSince: fullWindow,
  },
  {
    label: "d promotes a held off-main failure on a skipped read",
    prior: { scope: "off-main", result: release(pass) },
    runs: [release(pass), release(laterRed)],
    recent: actionPage(release(laterRed)),
    read: { kind: "skipped" },
    result: release(laterRed),
    wholeSince: fullWindow,
  },
  {
    label: "d promotes a held main failure on a failed read",
    runs: [pass, laterRed],
    read: { kind: "failed" },
    result: laterRed,
    unread: true,
    wholeSince: fullWindow,
  },
  {
    label: "d keeps the held pass on a failed read",
    runs: [pass, nextPass],
    read: { kind: "failed" },
    result: pass,
    unread: true,
    wholeSince: fullWindow,
  },
  {
    label: "d keeps a whole read failure through an unread pass",
    prior: { result: red },
    runs: [red, nextPass],
    read: { kind: "failed" },
    result: red,
    unread: true,
    wholeSince: fullWindow,
  },
  {
    label: "d never creates a pass on a failed read",
    prior: { result: undefined },
    runs: [nextPass],
    read: { kind: "failed" },
    unread: true,
    wholeSince: fullWindow,
  },
  {
    label: "e joins a branch-only page through recent coverage",
    prior: { scope: "off-main", result: release(red) },
    runs: [release(red)],
    recent: empty,
    read: pageRead(actionPage(release(red)), true),
    result: release(red),
    wholeSince: fullWindow,
  },
  {
    label: "e cannot join a branch-only page through a recent gap",
    prior: { scope: "off-main", result: release(red) },
    runs: [release(red)],
    recent: gapPage,
    read: pageRead(actionPage(release(red)), true),
    result: release(red),
  },
  {
    label: "e cannot join a branch-only page without a recent read",
    prior: { scope: "off-main", result: release(red) },
    runs: [release(red)],
    read: pageRead(actionPage(release(red)), true),
    result: release(red),
  },
])("workflow decision $label", ({ prior, runs, recent, read, result, unread, wholeSince }) => {
  const decided = decideWorkflow({ ...state, ...prior }, runs, recent, read, cutoff);
  if (read.kind === "missing") expect(decided).toBeUndefined();
  else {
    expect(decided).toBeDefined();
    expect(decided?.result).toEqual(result);
    expect(decided?.unread).toBe(unread);
    expect(decided?.wholeSince).toBe(wholeSince);
  }
});

test.each([
  {
    label: "cold unfinished with a 403",
    retry: { ...cancelledRetry, status: "in_progress", conclusion: undefined },
    earlier: forbidden,
    warm: false,
    unread: true,
  },
  {
    label: "cold cancelled with a 403",
    retry: cancelledRetry,
    earlier: forbidden,
    warm: false,
    unread: true,
  },
  {
    label: "warm cancelled with a 403",
    retry: cancelledRetry,
    earlier: forbidden,
    warm: true,
    unread: true,
  },
  { label: "cold cancelled with a 404", retry: cancelledRetry, earlier: missing, warm: false },
  {
    label: "cold cancelled with attempt 1 still unobserved",
    retry: { ...cancelledRetry, attempt: 3 },
    earlier: cancelledRetry,
    warm: false,
  },
  {
    label: "cold cancelled with an earlier attempt of no known status",
    retry: cancelledRetry,
    earlier: { ...laterRed, status: "unknown", conclusion: undefined },
    warm: false,
    again: true,
  },
])(
  "an unread earlier attempt leaves an older pass unknown ($label)",
  async ({ retry, earlier, warm, unread, again }) => {
    const first = warm ? await sweep() : undefined;
    const page = actionPage(retry, pass);
    const result = await sweep({ recent: page, main: page, earlier, previous: first?.facts });
    const attempt = (n: number) => `repos/${repo}/actions/runs/2/attempts/${n}`;
    expect(result.paths).toEqual([listPath, mainPath, attempt(retry.attempt - 1)]);
    expect(result.workflow?.result).toBeUndefined();
    expect(result.workflow?.unread).toBe(unread);
    const record = result.fact?.workflowReads?.find(
      ({ object }) => object === attempt(retry.attempt - 1),
    );
    expect(record?.failure !== undefined).toBe(earlier === forbidden);
    expect(result.view).toMatchObject({ count: 0, workflows: [{ label: { result: "unknown" } }] });
    if (earlier === forbidden || retry.attempt === 3 || again) {
      const next = await sweep({
        previous: result.facts,
        recent: page,
        main: page,
        earlier: laterRed,
        atMs: at + (earlier !== forbidden ? 6 * 60 * 60_000 : 1000),
      });
      expect(next.paths).toContain(attempt(1));
      expect(next.view).toMatchObject({ count: 1, failing: [{ run: { id: 2, attempt: 1 } }] });
    }
  },
);

test.each([pass, red])(
  "a 2.7-day gap moves coverage forward and carries only a failure ($conclusion)",
  async (prior) => {
    const first = await sweep({ recent: actionPage(prior), main: actionPage(prior) });
    const runs = Array.from({ length: 30 }, (_, i) => ({ ...cancelled, id: i + 2 }));
    const page = { total: 200, runs };
    const next = await sweep({
      recent: page,
      main: page,
      previous: first.facts,
      atMs: at + 2.7 * 86_400_000,
    });
    expect(next.paths).toEqual([listPath, mainPath]);
    expect(next.workflow?.wholeSince).toBe(new Date(cancelled.createdAt).toISOString());
    expect(next.workflow?.result?.conclusion).toBe(prior === red ? "failure" : undefined);
    expect(next.view).toMatchObject({
      count: Number(prior === red),
      workflows: [{ label: { result: prior === red ? "failure" : "unknown" } }],
    });
  },
);

test.each([
  { label: "off-main history skips its read", onMain: false, unread: undefined },
  { label: "main history fails its read", onMain: true, unread: true },
])("a newer held failure becomes standing when $label", async ({ onMain, unread }) => {
  const initial = onMain ? pass : release(pass);
  const first = await sweep({
    recent: actionPage(initial),
    main: onMain ? actionPage(initial) : empty,
    any: actionPage(initial),
  });
  const failed = { ...(onMain ? laterRed : release(laterRed)), createdAt: nextPass.createdAt };
  const next = await sweep({
    previous: first.facts,
    recent: actionPage(failed, initial),
    main: forbidden,
    atMs: at + 2 * 60 * 60_000,
  });
  expect(next.paths).toEqual([
    listPath,
    ...(onMain ? [mainPath] : []),
    jobPath.replace("runs/1", "runs/2"),
  ]);
  expect(next.workflow?.unread).toBe(unread);
  expect(next.view).toMatchObject({ count: 1, failing: [{ run: { id: 2 } }] });
});

test.each([
  {
    label: "failed list",
    list: forbidden,
    recent: empty,
    main: empty,
    count: 1,
    read: "read",
    paths: [listPath],
  },
  {
    label: "failed workflow read",
    list: { total: 1, workflows: [actionWorkflow(1, "Cascade Monitor")] },
    recent: empty,
    main: forbidden,
    count: 1,
    read: "read",
    paths: [listPath, mainPath],
  },
  {
    label: "failed list and recent read",
    list: forbidden,
    recent: forbidden,
    main: empty,
    count: null,
    read: "unread",
    paths: [listPath],
  },
  {
    label: "complete list without the workflow",
    list: { total: 0, workflows: [] },
    recent: empty,
    main: empty,
    count: 0,
    read: "read",
    paths: [listPath],
  },
  {
    label: "workflow 404",
    list: undefined,
    recent: empty,
    main: missing,
    count: 0,
    read: "read",
    paths: [listPath, mainPath],
  },
  {
    label: "successful first workflow read",
    list: undefined,
    recent: empty,
    main: actionPage(nextPass),
    count: 0,
    read: "read",
    paths: [listPath, mainPath],
  },
])(
  "legacy failure survives only until read or removed ($label)",
  async ({ list, recent, main, count, read, paths }) => {
    const first = await sweep();
    const legacyRun = { ...red, event: undefined };
    if (!first.fact) throw new Error("Expected a prior read");
    const previous = {
      [repo]: {
        ...first.fact,
        history: {
          cut: false,
          runs: [legacyRun],
          failures: [{ run: legacyRun, job: "Build", step: "Run Maven" }],
        },
        workflowReads: undefined,
      },
    };
    const next = await sweep({ list, recent, main, previous });
    expect(next.paths).toEqual(paths);
    expect(next.view).toMatchObject({ kind: read, count });
    expect(next.fact?.history?.failures).toHaveLength(count === 0 ? 0 : 1);
    if (main === forbidden) {
      const held = await sweep({ list, recent, main, previous: next.facts, atMs: at + 1000 });
      expect(held.view).toMatchObject({
        count: 1,
        failing: [{ run: { id: 1 }, step: "Run Maven" }],
      });
    }
  },
);

test.each([60, 620])(
  "holds a full page of 60 as the tab's bound when total is %i",
  async (total) => {
    const runs = Array.from({ length: 60 }, (_, i) => run(i + 1));
    const { fact, view, paths } = await sweep({
      recent: { total, runs },
      main: { total, runs: runs.slice(30) },
    });
    expect(paths).toEqual([listPath, mainPath]);
    expect(fact?.read.completeness).toEqual({ kind: "complete" });
    expect(fact?.workflowReads?.find(({ object }) => object === mainPath)?.completeness).toEqual({
      kind: "complete",
    });
    expect(view).toMatchObject({ kind: "read", cut: true, count: 0 });
    expect(view.kind === "read" && view.workflows[0]?.runs).toHaveLength(60);
  },
);

test("reports a short page as cut and preserves the history cut", async () => {
  const short = { total: 1, runs: [] };
  const { fact, view } = await sweep({ recent: short, main: short });
  expect(fact?.read.completeness).toMatchObject({ kind: "cut", read: 0, total: 1 });
  expect(
    fact?.workflowReads?.find(({ object }) => object === mainPath)?.completeness,
  ).toMatchObject({ kind: "cut", read: 0, total: 1 });
  expect(view).toMatchObject({ kind: "read", cut: true, workflows: [] });
});

test("a branch-only read after a failed recent page cannot claim 14 days of coverage", async () => {
  const failed = release(red);
  const first = await sweep({ recent: actionPage(failed), main: empty, any: actionPage(failed) });
  const next = await sweep({
    previous: first.facts,
    recent: forbidden,
    main: empty,
    branch: actionPage(failed),
    atMs: at + 86_400_000,
  });
  expect(next.paths).toEqual([listPath, mainPath, branchPath]);
  expect(next.workflow?.wholeSince).toBeUndefined();
  expect(next.view).toMatchObject({ count: 1, cut: true });
});

test.each([
  actionWorkflow(1, "Cascade Monitor"),
  actionWorkflow(1, "OpenSSF Scorecard"),
  actionWorkflow(1, "Dependabot Validation"),
  { ...actionWorkflow(1, "CodeQL"), path: "dynamic/codeql.yml" },
])("$name stays in Failing now until its latest failure clears", async (workflow) => {
  const list = { total: 1, workflows: [workflow] };
  const failed = { ...red, name: workflow.name, path: workflow.path };
  const first = await sweep({ list, recent: actionPage(failed), main: actionPage(failed) });
  expect(first.paths).toEqual([listPath, mainPath, jobPath]);
  expect(first.view).toMatchObject({ count: 1, failing: [{ run: { id: 1 } }] });
  const passed = { ...failed, id: 2, conclusion: "success", createdAt: later };
  const hold = await sweep({
    list,
    previous: first.facts,
    recent: actionPage(passed),
    main: forbidden,
  });
  expect(hold.paths).toEqual([listPath, mainPath]);
  expect(hold.view).toMatchObject({ count: 1 });
  const clear = await sweep({
    list,
    previous: hold.facts,
    recent: actionPage(passed),
    main: actionPage(passed),
  });
  expect(clear.paths).toEqual([listPath, mainPath]);
  expect(clear.view).toMatchObject({ count: 0 });
  const pr = {
    ...failed,
    id: 3,
    event: "pull_request",
    branch: "pull-request",
    createdAt: nextPass.createdAt,
  };
  const idle = await sweep({ list, previous: clear.facts, recent: actionPage(pr, passed, failed) });
  expect(idle.paths).toEqual([listPath]);
  expect(idle.workflow).toBeUndefined();
  expect(idle.view).toMatchObject({ count: 0 });
});

test("a polled attempt moves alone in the history, by the sweep's own rule", async () => {
  const red = { ...run(2, { createdAt: "2026-11-16T05:00:00Z" }), conclusion: "failure" };
  const { conclusion: _, ...live } = run(3, { createdAt: later, status: "queued" });
  const page = actionPage(live, red, pass);
  const other = { ...run(9, { workflowId: 2 }), conclusion: "failure" };
  const { fact } = await sweep({ recent: page, main: page, job: new Error("offline") });
  const history = fact?.history;
  if (!fact || !history) throw new Error("no history");
  history.runs.push(other);
  history.failures.push({ run: other, job: "Test" });
  const poll = (edit: Partial<ServiceRun>) => {
    const whole = {
      ...live,
      ...{ path: ".github/workflows/workflow-1.yml", event: "push", title: "Bump", updatedAt: now },
      ...{ revision: "b".repeat(40), startedAt: now, prNumber: 7 },
      ...edit,
    };
    const { workflowId, startedAt, prNumber, revision: sha, ...own } = whole;
    const next = withAttempt(fact, { ...own, sha, polled: { workflowId, startedAt, prNumber } });
    const placed = next.history?.runs.find((r) => r.id === whole.id && r.revision === sha);
    if (placed) expect(placed).toEqual(whole);
    expect({ ...next, history: undefined }).toEqual({ ...fact, history: undefined });
    for (const { id, attempt } of [red, pass, other]) {
      const at = (from: ServiceRunsFact) =>
        from.history?.runs.find((r) => r.id === id && r.attempt === attempt);
      expect(at(next)).toBe(at(fact));
    }
    expect(next.history?.failures).toContainEqual({ run: other, job: "Test" });
    const [state] = next.history?.workflows ?? [];
    return {
      attempts: next.history?.runs.filter((r) => r.id === edit.id || r.id === 3).length,
      result: state?.result && `${state.result.id} ${state.result.conclusion}`,
      failing: next.history?.failures.flatMap((f) => (f.run.workflowId === 1 ? [f.run.id] : [])),
    };
  };
  const done = (conclusion: string) => ({ status: "completed", conclusion });
  const stands = { attempts: 1, result: "2 failure", failing: [2] };
  expect(poll({ status: "in_progress" })).toEqual(stands);
  expect(poll(done("cancelled"))).toEqual(stands);
  expect(poll(done("failure"))).toEqual({ attempts: 1, result: "3 failure", failing: [3] });
  expect(poll(done("success"))).toEqual({ attempts: 1, result: "3 success", failing: [] });
  expect(poll({ id: 4, ...done("failure"), createdAt: now })).toEqual({
    ...{ attempts: 2, result: "4 failure", failing: [4] },
  });
  expect(poll({ id: 5, createdAt: "2026-10-01T00:00:00Z", ...done("failure") })).toEqual(stands);
  expect(poll({ id: 2, status: "in_progress" }).result).toBe("2 failure");
});

test("a polled attempt brings back no pass the sweep did not take", async () => {
  const { conclusion: _, ...live } = run(3, { createdAt: later, status: "in_progress" });
  const page = actionPage(live, pass);
  const { fact } = await sweep({ recent: page, main: page });
  const [state] = fact?.history?.workflows ?? [];
  if (!fact || !state) throw new Error("no history");
  delete state.result;
  const { workflowId, revision: _sha, ...own } = { ...live, path: state.path };
  const polled = { ...own, event: "push", title: "", updatedAt: now, sha: "b".repeat(40) };
  const next = withAttempt(fact, {
    ...polled,
    ...{ status: "completed", conclusion: "cancelled", polled: { workflowId } },
  });
  expect(next.history?.workflows?.[0]?.result).toBeUndefined();
});
