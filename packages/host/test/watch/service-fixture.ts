// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ViewSnapshot } from "@spi-code/contracts";
import {
  AREAS,
  type AreaName,
  builtInFleet,
  createContext,
  type DependencyAlertFact,
  emptyFacts,
  type Facts,
  type ForkRuns,
  fleetOf,
  type GithubLists,
  parseRollout,
  type ReadRecord,
  type RepoFact,
  type RunFact,
} from "@spi-code/core";
import { projectWatch, type WatchInput } from "../../src/watch/project.js";
import {
  alertSources,
  appStyle,
  fixtureRoot,
  recordedRoot,
  withProgramReads,
} from "./snapshot-fixture.js";

const generated = (name: string) =>
  fileURLToPath(
    new URL(`../../../../fixtures/watch/generated/service/${name}.json`, import.meta.url),
  );
export const servicePath = generated("snapshot-1116");
export const serviceStatesPath = generated("states");

const NOW = "2026-11-17T01:06:12.682Z";
const MERGED_AT = "2026-11-16T23:20:00Z";

let raw1116: string | undefined;
let raw1116Reads: string | undefined;
let baseFleet: ReturnType<typeof fleetOf> | undefined;
let baseRollout: NonNullable<ReturnType<typeof parseRollout>["rollout"]> | undefined;

/** The 16 Nov sweep as the app would project it, given a reset listing that found none. */
export function sweep1116Input(now = NOW): WatchInput {
  raw1116 ??= readFileSync(`${recordedRoot}/upstream-1116.json`, "utf8");
  raw1116Reads ??= readFileSync(`${recordedRoot}/upstream-1116-reads.json`, "utf8");
  baseFleet ??= fleetOf(builtInFleet(join(recordedRoot, "upstream-services.json")));
  if (!baseRollout) {
    const { rollout } = parseRollout(readFileSync(join(fixtureRoot, "rollout.json"), "utf8"));
    if (!rollout) throw new Error("Pinned rollout must parse");
    baseRollout = rollout;
  }
  const facts = withProgramReads({ ...emptyFacts(), ...JSON.parse(raw1116) });
  if (facts.lifecycle.data) facts.lifecycle.data.reset = [];
  const { data: alerts, at: alertsAt } = facts.security;
  if (alerts && alertsAt)
    facts.securitySources = alertSources(alerts, () => ({ observedAt: alertsAt }));
  const reads = Object.fromEntries(
    AREAS.flatMap((area) => {
      const observedAt = facts[area].at;
      const completeness = { kind: "complete" as const };
      return observedAt
        ? [[area, [{ source: area, object: area, observedAt, completeness, inferred: true }]]]
        : [];
    }),
  );
  const { radar, upstream } = JSON.parse(raw1116Reads) as Record<
    "radar" | "upstream",
    ReadRecord[]
  >;
  const context = createContext({
    fleet: baseFleet,
    rollout: baseRollout,
    clock: { now: () => new Date(now) },
  });
  return appStyle({
    facts,
    releases: { releases: {}, created: {}, pins: {}, errors: {} },
    context,
    cursor: 1,
    appData: recordedRoot,
    doctor: { state: "clear", problems: [] },
    intervalMs: 300_000,
    reads: { ...reads, radar, upstream },
    releaseRecords: [],
  });
}

export interface Fork {
  input: WatchInput;
  fork: string;
  repo: string;
  github: RepoFact;
  runs: ForkRuns;
}

export function forkOf(input: WatchInput, fork: string): Fork {
  const repo = input.context.fleet.forks.find(({ id }) => id === fork)?.repo ?? "";
  const github = input.facts.github.data?.repos[repo];
  const runs = input.facts.runs.data?.[repo];
  if (!github || !runs) throw new Error(`The 16 Nov sweep lacks ${fork}`);
  return { input, fork, repo, github, runs };
}

/** Nothing open on the fork. */
export function clear({ github }: Fork): undefined {
  Object.assign(github, { prs: [], issues: [], openPrs: 0, openIssues: 0 });
}

export function headRun({ runs }: Fork, edit: Partial<RunFact>): RunFact {
  const [head, ...rest] = runs.main;
  if (!head) throw new Error("The 16 Nov sweep lacks a main run");
  const run = { ...head, ...edit };
  if (run.status !== "completed") delete run.conclusion;
  runs.main = [run, ...rest];
  return run;
}

/** Main failed on the environment, with the job that failed and the deployment it left. */
export function redMain(entry: Fork): undefined {
  const { github, runs, repo } = entry;
  const head = headRun(entry, { conclusion: "failure", updatedAt: "2026-11-17T00:46:00Z" });
  const jobs = runs.mainRunJobs?.[head.id] ?? [];
  for (const job of jobs) job.environment ??= [];
  const deploy = jobs.find(({ name }) => name === "Deploy and Test");
  const summary = jobs.find(({ name }) => name === "Validation Summary");
  if (!deploy || !summary) throw new Error(`${repo} main jobs missing`);
  Object.assign(deploy, {
    conclusion: "failure",
    failedStep: "Prove",
    environment: ["environment timeout"],
  });
  Object.assign(summary, { conclusion: "failure", environment: [] });
  github.deployments = [
    {
      createdAt: "2026-11-17T00:30:00Z",
      ref: "main",
      sha: head.sha,
      state: "FAILURE",
      statusAt: "2026-11-17T00:44:00Z",
      runUrl: head.url,
      jobId: deploy.id,
    },
  ];
}

/** Main re-running, named by the PR it covers, with a sync under way. */
export function running(entry: Fork): undefined {
  headRun(entry, { status: "in_progress" });
  const [sync] = entry.runs.sync;
  if (!sync) throw new Error("The 16 Nov sweep lacks a sync run");
  const started = "2026-11-17T00:58:00Z";
  const { conclusion: _, ...flying } = sync;
  entry.runs.sync = [
    { ...flying, id: sync.id + 1, status: "in_progress", createdAt: started },
    ...entry.runs.sync,
  ];
}

const complete = { kind: "complete" as const };
const failedRecord = (source: string, object: string): ReadRecord => ({
  source,
  object,
  observedAt: NOW,
  retainedFrom: "2026-11-17T00:52:00Z",
  completeness: complete,
  failure: "HTTP 504: Gateway Timeout",
});

/** One of the fork's sources was not read this sweep; what it held is kept from 00:52. */
export function unreadBy({ input, repo }: Fork, area: AreaName): WatchInput {
  const records = [...(input.reads[area] ?? []), failedRecord(area, repo)];
  const own = area === "security" ? input.facts.securitySources?.[repo] : undefined;
  const lists = own && {
    dependabot: { ...own.dependabot, read: failedRecord(repo, "dependabot alerts") },
    code: { ...own.code, read: failedRecord(repo, "code scanning alerts") },
  };
  const facts = lists
    ? { ...input.facts, securitySources: { ...input.facts.securitySources, [repo]: lists } }
    : input.facts;
  return { ...input, facts, reads: { ...input.reads, [area]: records } };
}

/** The fork's lists were not read this sweep; their rows are the ones kept from 00:52. */
export const keptLists = (entry: Fork) => unreadBy(entry, "github");

/** The fork's repository record is kept from 00:52, beside its lists, all read but the ones named. */
export function listsApart(
  entry: Fork,
  failed: readonly (keyof GithubLists)[],
  edit: (lists: GithubLists) => void = () => undefined,
): WatchInput {
  const { github, input, repo } = entry;
  const list = <T>(name: keyof GithubLists, rows: T[], total = rows.length) => ({
    read: failed.includes(name)
      ? failedRecord("github-list", `${repo}@${name}`)
      : {
          source: "github-list",
          object: `${repo}@${name}`,
          observedAt: NOW,
          completeness: complete,
        },
    data: { rows, total },
  });
  const lists = {
    pullRequests: list("pullRequests", github.prs, github.openPrs),
    issues: list("issues", github.issues, github.openIssues),
    pastPrs: list("pastPrs", github.pastPrs ?? []),
    closedIssues: list("closedIssues", github.closedIssues ?? []),
  };
  edit(lists);
  const { data } = input.facts.github;
  if (data) data.lists = { ...data.lists, [repo]: lists };
  return keptLists(entry);
}

/** The fork's radar was not read. */
export function radarUnread({ input, fork }: Fork): undefined {
  delete input.facts.radar.data?.services[fork];
}

/** A sync merged 40 minutes before its monitor, and no cascade has run since. */
export function merged(entry: Fork): undefined {
  const { github, runs, repo } = entry;
  clear(entry);
  const url = (path: string) => `https://github.com/${repo}/${path}`;
  github.issues = [
    {
      repo,
      number: 902,
      url: url("issues/902"),
      title: "Upstream Sync Ready for Review",
      labels: ["upstream-sync", "human-required"],
      comments: 0,
      createdAt: "2026-11-16T22:00:01Z",
      updatedAt: MERGED_AT,
    },
  ];
  github.openIssues = 1;
  github.pastPrs = [
    {
      number: 901,
      title: "Sync upstream",
      url: url("pull/901"),
      head: "sync/upstream-901",
      base: "fork_upstream",
      createdAt: "2026-11-16T22:00:00Z",
      mergedAt: MERGED_AT,
      updatedAt: MERGED_AT,
    },
  ];
  Object.assign(runs, { sync: [], cascade: [] });
}

/** One critical alert in code SPI ships, on each named fork. */
export function critical(input: WatchInput, forks: readonly string[]): undefined {
  for (const fork of forks) {
    const { repo } = forkOf(input, fork);
    const alert: DependencyAlertFact = {
      number: 900,
      severity: "critical",
      package: "org.asynchttpclient:async-http-client",
      ecosystem: "maven",
      manifest: `provider/${fork}-azure/pom.xml`,
      scope: "runtime",
      advisory: "GHSA-0000-0000-0001",
      summary: "async-http-client leaks credentials on redirect",
      url: `https://github.com/${repo}/security/dependabot/900`,
      createdAt: "2026-10-01T00:00:00Z",
    };
    input.facts.security.data?.[repo]?.dependabot?.push(alert);
  }
}

export type RunsFact = NonNullable<Facts["serviceRuns"]>[string];
export type History = NonNullable<RunsFact["history"]>;
type Attempt = History["runs"][number];

export const NAMES = {
  1: "Validation",
  2: "Sync Upstream",
  3: "Sync Template",
  4: "Cascade Integration",
  5: "CodeQL Analysis",
  6: "Release Management",
} as const;
const PATHS = ["", "validate", "sync", "sync-template", "cascade", "codeql", "release"];
const HOUSEKEEPING = ["Cascade Monitor", "GHCR Retention", "OpenSSF Scorecard", "Settings Apply"];
const DAY_MS = 86_400_000;
const before = (ms: number) => new Date(Date.parse(NOW) - ms).toISOString();

/** One attempt of a workflow, passed on main unless edited. */
export function attempt(
  { repo }: Pick<Fork, "repo">,
  workflowId: number,
  id: number,
  edit: Partial<Attempt> = {},
): Attempt {
  const run = {
    id,
    workflowId,
    name: NAMES[workflowId as keyof typeof NAMES] ?? `Workflow ${workflowId}`,
    path: `.github/workflows/${PATHS[workflowId] ?? `workflow-${workflowId}`}.yml`,
    branch: "main",
    event: "push",
    attempt: 1,
    status: "completed",
    conclusion: "success",
    createdAt: before(DAY_MS),
    url: `https://github.com/${repo}/actions/runs/${id}`,
    ...edit,
  };
  if (run.status !== "completed") delete (run as Partial<Attempt>).conclusion;
  return run;
}

const decided = ({ status, conclusion }: Attempt) =>
  status === "completed" && ["success", "failure"].includes(conclusion ?? "");

/** The fork's run history: each workflow read whole this sweep, its result the last decided on main. */
export function runsFact(
  { repo }: Pick<Fork, "repo">,
  runs: Attempt[],
  edit: (fact: RunsFact, history: History) => void = () => undefined,
): RunsFact {
  const record = (path: string): ReadRecord => ({
    source: "runs",
    object: `repos/${repo}/actions/${path}`,
    observedAt: NOW,
    completeness: complete,
  });
  const wholeSince = before(14 * DAY_MS);
  const workflows = Object.entries(NAMES).map(([key, name]) => {
    const id = Number(key);
    const result = runs
      .filter((run) => run.workflowId === id && run.event === "push" && run.branch === "main")
      .filter(decided)
      .at(-1);
    const path = `.github/workflows/${PATHS[id]}.yml`;
    return {
      ...{ id, name, path, state: "active", scope: "main" as const },
      ...{ mainReadAt: NOW, lastReadAt: NOW, wholeSince },
      ...(result ? { result } : {}),
    };
  });
  const failures = workflows.flatMap(({ result }) =>
    result?.conclusion === "failure"
      ? [{ run: result, job: "sync-upstream", step: "Merge upstream" }]
      : [],
  );
  const history: History = { cut: false, runs, failures, workflows };
  const fact: RunsFact = {
    history,
    read: record("runs?per_page=60"),
    jobs: [],
    workflowReads: [record("workflows?per_page=100")],
  };
  edit(fact, history);
  return fact;
}

/** The recorded runs as Actions lists them, CodeQL and releases beside them, and housekeeping. */
export function recordedRuns(entry: Fork): Attempt[] {
  const { runs, repo } = entry;
  const lists = { 1: runs.main, 2: runs.sync, 3: runs.template, 4: runs.cascade };
  const since = Date.parse(before(14 * DAY_MS));
  const recorded = Object.entries(lists).flatMap(([id, list]) =>
    list.flatMap(({ sha: _sha, title: _title, path: _path, ...run }) =>
      Date.parse(run.createdAt) < since
        ? []
        : [attempt({ repo }, Number(id), run.id, { ...run, branch: "main", event: "push" })],
    ),
  );
  const each = (workflowId: number, count: number, days: number) =>
    Array.from({ length: count }, (_, at) => {
      const updatedAt = before(((count - at) * days - 0.5) * DAY_MS);
      return attempt({ repo }, workflowId, workflowId * 1000 + at, {
        createdAt: updatedAt,
        updatedAt,
        ...(workflowId === 5 && at === 2 ? { conclusion: "skipped" } : {}),
      });
    });
  const other = HOUSEKEEPING.map((name, at) =>
    attempt({ repo }, 20 + at, 20_000 + at, { name, updatedAt: before(at * 3_600_000) }),
  );
  return [...recorded, ...each(5, 12, 1), ...each(6, 3, 4), ...other].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
}

/** The fork's recorded run history laid into the sweep, after an edit to its runs or its fact. */
export function withRuns(
  entry: Fork,
  runs = recordedRuns(entry),
  edit?: Parameters<typeof runsFact>[2],
): undefined {
  entry.input.facts.serviceRuns = { [entry.repo]: runsFact(entry, runs, edit) };
}

const workflowOf = ({ workflows = [] }: History, id: number) => {
  const found = workflows.find((state) => state.id === id);
  if (!found) throw new Error(`No workflow ${id}`);
  return found;
};

/** A workflow's own read failed, and its state is kept from the time given or never read. */
export function unreadWorkflow(history: History, id: number, lastReadAt?: string): void {
  const state = workflowOf(history, id);
  state.unread = true;
  if (lastReadAt) state.lastReadAt = lastReadAt;
  else for (const key of ["lastReadAt", "wholeSince", "result"] as const) delete state[key];
}

/** The recent runs came back short, so what the sweep's own page held is not known. */
export function cutRecent({ read }: RunsFact): void {
  Object.assign(read, { completeness: { kind: "cut", reason: "limited", read: 40, total: 90 } });
}

const HELD_AT = "2026-11-17T00:52:00Z";
const PR_RUN = { event: "pull_request", branch: "main", prNumber: 112 };
const flying = { status: "in_progress", createdAt: "2026-11-17T01:03:00Z" };

/** Sync Upstream runs, started 8 minutes ago. */
function syncing(entry: Fork): undefined {
  const [last] = entry.runs.sync;
  if (!last) throw new Error("The 16 Nov sweep lacks a sync run");
  const { conclusion: _, ...flight } = last;
  const started = { status: "in_progress", createdAt: "2026-11-17T00:58:00Z", attempt: 1 };
  entry.runs.sync = [{ ...flight, ...started, id: last.id + 1 }, ...entry.runs.sync];
}

/** The fork's Integration PR is open and its checks run. */
function integrating(entry: Fork): undefined {
  clear(entry);
  const { github, repo } = entry;
  const at = "2026-11-17T00:30:00Z";
  const check = { id: 1, name: "Deploy and Test", workflow: "Validation", status: "IN_PROGRESS" };
  github.prs = [
    {
      ...{ repo, number: 112, title: "Upstream Integration to Main 2677230c" },
      ...{ url: `https://github.com/${repo}/pull/112`, createdAt: at, updatedAt: at },
      ...{ head: "release/upstream-20261117-003000", base: "main", headSha: "abc" },
      ...{ draft: false, labels: [], checks: [check] },
    },
  ];
  github.openPrs = 1;
}

/** A sync merged four minutes ago, and its monitor is due on the hour. */
function waiting(entry: Fork): undefined {
  merged(entry);
  const mergedAt = "2026-11-17T01:02:00Z";
  entry.github.pastPrs = (entry.github.pastPrs ?? []).map((pr) => ({
    ...pr,
    mergedAt,
    updatedAt: mergedAt,
  }));
  entry.runs.cascadeReadAt = NOW;
}

const states: Readonly<
  Record<string, { fork: string; edit?(entry: Fork): WatchInput | undefined }>
> = {
  clean: { fork: "file", edit: clear },
  busy: { fork: "search" },
  red: { fork: "search", edit: redMain },
  running: { fork: "file", edit: running },
  held: { fork: "search", edit: keptLists },
  partly: { fork: "file", edit: radarUnread },
  runsRed: {
    fork: "search",
    edit: (entry) => {
      redMain(entry);
      withRuns(entry);
    },
  },
  runsBranch: {
    fork: "file",
    edit: (entry) => {
      clear(entry);
      const failure = attempt(entry, 5, 9001, {
        branch: "release-0.28",
        conclusion: "failure",
        updatedAt: "2026-11-16T21:00:00Z",
      });
      withRuns(entry, [...recordedRuns(entry), attempt(entry, 5, 9002, flying)], (_, history) => {
        workflowOf(history, 5).result = failure;
        history.failures.push({ run: failure, job: "Analyze", step: "Perform CodeQL analysis" });
      });
    },
  },
  runsRetry: {
    fork: "search",
    edit: (entry) => {
      redMain(entry);
      const head = entry.runs.main[0];
      const runs = recordedRuns(entry);
      withRuns(entry, [
        ...runs,
        attempt(entry, 1, head?.id ?? 1, {
          attempt: 2,
          status: "in_progress",
          createdAt: head?.createdAt ?? NOW,
          startedAt: "2026-11-17T01:04:00Z",
        }),
        attempt(entry, 5, 9003, { ...flying, ...PR_RUN }),
      ]);
    },
  },
  runsHeld: {
    fork: "search",
    edit: (entry) => {
      redMain(entry);
      withRuns(entry, recordedRuns(entry), (fact, history) => {
        cutRecent(fact);
        unreadWorkflow(history, 5);
        for (const id of [1, 6]) unreadWorkflow(history, id, HELD_AT);
      });
      return unreadBy(entry, "runs");
    },
  },
  runsClean: {
    fork: "file",
    edit: (entry) => {
      clear(entry);
      withRuns(entry, [...recordedRuns(entry), attempt(entry, 5, 9003, { ...flying, ...PR_RUN })]);
    },
  },
  integrating: { fork: "file", edit: integrating },
  waiting: { fork: "file", edit: waiting },
  retry: { fork: "search", edit: syncing },
  lane: {
    fork: "storage",
    edit: ({ input }) => void delete input.facts.lifecycle.data?.reset,
  },
  partial: {
    fork: "file",
    edit: (entry) => {
      clear(entry);
      syncing(entry);
      delete entry.input.facts.upstream.data?.[entry.fork];
      delete entry.input.facts.template.data;
    },
  },
  long: {
    fork: "indexer-queue",
    edit: (entry) => {
      integrating(entry);
      const [pr] = entry.github.prs;
      const [build] = pr?.checks ?? [];
      const names = ["Upstream Integration Acceptance Tests", "Deploy and Test the shared lane"];
      if (!pr || !build) throw new Error("No Integration PR");
      pr.checks = names.map((name, id) => ({ ...build, id, name }));
      pr.title =
        "Upstream Integration to Main with a title far longer than its column has any room to draw";
      const title = "Merge pull request #114 from Azure/release";
      headRun(entry, { status: "queued", name: "Validation of the merged upstream branch", title });
    },
  },
  alert: { fork: "legal", edit: ({ input }) => critical(input, ["legal", "partition"]) },
};

export type ServiceStates = Record<
  string,
  { fork: string; service: NonNullable<ViewSnapshot["services"]>[number] } & Pick<
    ViewSnapshot["briefing"],
    "lines" | "environment"
  > & { fleet: NonNullable<ViewSnapshot["briefing"]["today"]>["fleet"] }
>;

/** One fork's page in each state, to lay over the 16 Nov snapshot. */
export function serviceStates(): ServiceStates {
  return Object.fromEntries(
    Object.entries(states).map(([name, { fork, edit }]) => {
      const entry = forkOf(sweep1116Input(), fork);
      const { services, briefing } = projectWatch(edit?.(entry) ?? entry.input);
      const service = services?.find((found) => found.service === fork);
      if (!service || !briefing.today) throw new Error(`No ${fork} in ${name}`);
      const { lines, environment, today } = briefing;
      return [name, { fork, service, lines, environment, fleet: today.fleet }];
    }),
  );
}
