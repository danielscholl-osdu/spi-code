// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Card,
  CardSchema,
  type PhaseStartCard,
  TemplateProjectionSchema,
  type ViewSnapshot,
} from "@spi-code/contracts";
import {
  buildModel,
  createContext,
  type Exec,
  emptyCache,
  emptyFacts,
  type Facts,
  type FleetFacts,
  fleetOf,
  Gh,
  type GithubFacts,
  type LifecycleRun,
  placesOf,
  pollInflight,
  projectTemplateMerges,
  type RunFact,
  readRolloutScope,
  SWEEP_MS,
  type SweepReads,
  TEMPLATE_REPO,
  type TemplateFacts,
  unreadRolloutScope,
} from "@spi-code/core";
import { ThreadEngine } from "@spi-code/threads";
import { expect } from "vitest";
import { parseGithub } from "../../core/src/collect/github-parse.js";
import { readGithub } from "../../core/src/collect/github-read.js";
import { readForkRuns } from "../../core/src/collect/runs.js";
import { mergeArgv } from "../src/cards/merge-pr-send.js";
import {
  closingCount,
  type PhaseEvidence,
  phaseDraft,
  phaseEvidence,
} from "../src/cards/phase-evidence.js";
import { reconcilePhases } from "../src/cards/phase-reconcile.js";
import { PhaseRunner } from "../src/cards/phase-runner.js";
import { type PhaseDraft, PhaseStore, phaseBlocksSettlement } from "../src/cards/phase-store.js";
import { CardStore } from "../src/cards/store.js";
import { openStore } from "../src/store/open.js";
import { sweepEvidence } from "../src/sweep/evidence.js";
import type { SavedSweep } from "../src/threads/context/sweep.js";
import { endedRefusal, phaseWords } from "../src/threads/phase-words.js";
import { projectRolloutBoards } from "../src/threads/rollout-board.js";
import { phaseViews } from "../src/threads/rollout-phase-view.js";
import { withSendCredential } from "./send-credential.js";

// A green env-refresh that cleared maintenance, from the rib's capture, so the environment reads free.
const greenRefresh = (
  JSON.parse(
    readFileSync(
      new URL("../../core/test/fixtures/rib-59d6895/facts.json", import.meta.url),
      "utf8",
    ),
  ) as { lifecycle: { data: { refresh: LifecycleRun[] } } }
).lifecycle.data.refresh.find(({ id }) => id === 38177432359) as LifecycleRun;

export const captured = JSON.parse(
  readFileSync(new URL("./fixtures/rollout-board-1219.json", import.meta.url), "utf8"),
) as {
  sweptAt: string;
  services: { id: string; repo: string }[];
  lanes: number;
  github: GithubFacts;
  template: TemplateFacts;
  reads: SweepReads & Required<Pick<SweepReads, "github" | "template" | "fleet">>;
  vars: FleetFacts["vars"];
  cards: unknown;
};

export function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Rollout capture is incomplete");
  return value;
}

export const target = "77e1a059ac7e9e433bc0d97409e54cfb040c0c65";
export const first = "first-thread";
export const second = "second-thread";
export const catalog = "Azure/osdu-spi-crs-catalog";
/** When the sweep ended: the capture's sweptAt is its start, and some of its reads came after that. */
export const now = new Date(
  Math.max(
    ...Object.values(captured.reads)
      .flat()
      .map(({ observedAt }) => Date.parse(observedAt)),
  ),
);
const sweepEnd = now.toISOString();
export const old = new Date(now.getTime() - 3 * SWEEP_MS).toISOString();
export const context = createContext({
  fleet: fleetOf(captured.services.map((fork) => ({ ...fork, upstream: "" }))),
  rollout: {
    lanes: captured.lanes,
    ordering: [{ service: "search", after: ["storage", "indexer"] }],
  },
  clock: { now: () => now },
});

export function expectNotRead(row: { group: string; action?: string | undefined }) {
  expect(row.group).toBe("Not read");
  expect(row.action).toBeUndefined();
}

export function fixture(projectionContext = context) {
  const seed = structuredClone(captured);
  const { github, template, reads } = seed;
  for (const repo of Object.values(github.repos)) {
    repo.prs = github.lists?.[repo.repo]?.pullRequests.data?.rows ?? [];
    repo.pastPrs ??= [];
  }
  reads.fleet = [
    ...reads.fleet,
    {
      source: TEMPLATE_REPO,
      object: ".github/fleet/rollout.json",
      observedAt: sweepEnd,
      completeness: { kind: "complete" },
    },
  ];
  const deltaReads = new Set(
    Object.values(template.proofs ?? {}).flatMap(({ reads }) => reads.delta),
  );
  reads.template = reads.template.map((read) =>
    deltaReads.has(read.object) ? { ...read, observedAt: sweepEnd } : read,
  );
  const facts: Facts = {
    ...emptyFacts(),
    github: { data: github },
    template: { data: template },
    fleet: {
      data: {
        vars: seed.vars,
        rollout: JSON.stringify({ schema: 1, ...projectionContext.rollout }),
      },
    },
  };
  const cards = CardSchema.array().parse(seed.cards);
  const liveRepos = new Set<string>();
  const findCard = () =>
    required(
      cards.find(
        ({ target, state }) =>
          target.repo.toLowerCase() === catalog.toLowerCase() && state === "applied",
      ),
    );
  const project = (
    threadId = first,
    forks = context.fleet.forks,
    templateThread = false,
    rollout?: string,
  ) => {
    for (const repo of Object.values(github.repos)) {
      const list = github.lists?.[repo.repo]?.pullRequests.data;
      repo.prs = list?.rows ?? [];
      if (list?.total !== undefined) repo.openPrs = list.total;
    }
    return projectRolloutBoards({
      cards,
      threadId,
      templateThread,
      rollout,
      forks,
      laneRoom: { available: 5, cap: 5 },
      sweep: { facts, context: projectionContext, reads },
      readAt: sweepEnd,
      liveRepos,
    });
  };
  const board = (threadId = first) => required(project(threadId)[0]);
  const row = (service = "crs-catalog") =>
    required(board().rows.find((item) => item.service === service));
  const mergeCheck = (repo = catalog, model?: Parameters<typeof projectTemplateMerges>[4]) =>
    required(
      projectTemplateMerges(facts, projectionContext, reads, +now, model).pullRequests.find(
        (item) => item.repo === repo,
      ),
    );
  const tabRow = (
    service = "crs-catalog",
    visualModel = buildModel(facts, now, { reads }, projectionContext),
  ) => {
    const visual = placesOf({
      readings: [],
      items: [],
      areas: [],
      source: { model: visualModel, facts, reads, context: projectionContext },
    }).find(({ place }) => place === "engineering")?.visual;
    if (visual?.kind !== "rollout") throw new Error("Template projection is incomplete");
    const projection = TemplateProjectionSchema.parse(visual.projection);
    return required(
      projection.todo?.rows.find(
        (row) => row.name === service || row.members?.some((member) => member.service === service),
      ),
    );
  };
  const pull = (repo = catalog) => required(github.lists?.[repo]?.pullRequests.data);
  const opened = structuredClone(github.lists);
  // A pull request merged since the capture is still the one it opened.
  const pullFor = (repo = catalog) =>
    required(
      [...pull(repo).rows, ...(opened?.[repo]?.pullRequests.data?.rows ?? [])].find(({ head }) =>
        head.startsWith("template-sync/"),
      ),
    );
  const proof = (repo = catalog) => required(template.proofs?.[`${repo}#${pullFor(repo).number}`]);
  return {
    board,
    cards,
    deltaReads,
    facts,
    findCard,
    github,
    liveRepos,
    mergeCheck,
    project,
    proof,
    pull,
    pullFor,
    reads,
    row,
    tabRow,
    template,
  };
}

export const conversion = "Azure/osdu-spi-crs-conversion";
export const older = "831a536cfae6cf9599a40386579ded2c6545689f";
export const mergeSha = "706dcda".padEnd(40, "1");

export function mergeCard(
  input: ReturnType<typeof fixture>,
  repo = catalog,
  commit = target,
): Card {
  const pr = input.pullFor(repo);
  return {
    id: `merge-${pr.number}`,
    tool: "merge_pr",
    threadId: first,
    tier: "change",
    state: "pending",
    target: { repo, label: `${repo}#${pr.number}` },
    bindings: [
      { name: "templateCommit", value: commit },
      { name: "templateTarget", value: commit },
      { name: "headSha", value: pr.headSha },
    ],
    args: { number: pr.number },
  };
}

export type Fixture = ReturnType<typeof fixture>;

export function recordMerge(f: Fixture, repo: string, sha: string, mergedAt = sweepEnd) {
  const pr = f.pullFor(repo);
  const list = f.pull(repo);
  list.rows = list.rows.filter(({ number }) => number !== pr.number);
  list.total = list.rows.length;
  const repository = required(f.github.repos[repo]);
  repository.marker = target;
  repository.prs = list.rows;
  repository.openPrs = list.total;
  const lists = required(f.github.lists?.[repo]);
  lists.pastPrs = {
    read: { ...lists.pullRequests.read, object: `repos/${repo}/pulls?state=closed` },
    data: {
      rows: [
        {
          ...pr,
          mergedAt,
          mergeSha: sha,
          ...(pr.headMarker ? { templateCommit: pr.headMarker } : {}),
        },
      ],
      total: 1,
    },
  };
}

const recordedRun = (repo: string, sha: string, status: string, conclusion?: string): RunFact => ({
  id: 123,
  name: "Build",
  path: ".github/workflows/build.yml",
  event: "push",
  status,
  ...(conclusion ? { conclusion } : {}),
  createdAt: sweepEnd,
  updatedAt: sweepEnd,
  branch: "main",
  sha,
  title: "Template merge",
  attempt: 1,
  url: `https://github.com/${repo}/actions/runs/123`,
});

export function recordMain(
  f: Fixture,
  repo: string,
  sha: string,
  status: string,
  conclusion?: string,
) {
  const run = recordedRun(repo, sha, status, conclusion);
  f.facts.runs = {
    at: sweepEnd,
    data: { ...f.facts.runs.data, [repo]: { main: [run], template: [], cascade: [], sync: [] } },
  };
  f.reads.runs = [
    ...(f.reads.runs ?? []),
    {
      source: repo,
      object: "fork-runs",
      observedAt: sweepEnd,
      completeness: { kind: "complete" },
    },
  ];
  return run;
}

/** What `parseValidation` reads from the forks' validate.yml (core/test/fixtures/validation/validate-1210.yml). */
export const validate1210 = {
  pushIgnore: [
    ".github/workflows/**",
    ".github/template-workflows/**",
    ".github/ISSUE_TEMPLATE/**",
    ".github/actions/**",
    ".github/*.md",
    ".github/*.json",
    ".github/*.yml",
    ".github/*.yaml",
    ".github/.template-sync-commit",
    ".vscode/**",
    "docs/**",
    "**.md",
    "**.txt",
  ],
  configRegex: "^(\\.github/|devops/|docs/|\\.)|\\.md$",
  never: [".mvn/", ".spi/"],
  legal: ["LICENSE", "NOTICE", "NOTICE-OSDU-SPI"],
  pushBorrowsConfigOnly: false,
};

/** A minute after the sweep, when the thread reads it: every read is in the past. */
export const readAt = new Date(now.getTime() + 60_000);
export const readContext = createContext({
  fleet: context.fleet,
  rollout: required(context.rollout),
  clock: { now: () => readAt },
});

/** The merge commits the 77e1a05 rollout recorded, by fork. */
export const merged77e = {
  partition: "8fbe505".padEnd(40, "0"),
  entitlements: "809f2d8".padEnd(40, "0"),
  "crs-catalog": "706dcda".padEnd(40, "0"),
  "crs-conversion": "eec0f26".padEnd(40, "0"),
  legal: "cd20848".padEnd(40, "0"),
} as const;

const repoOf = (service: string) => `Azure/osdu-spi-${service}`;
const templateRead = (object: string) => ({
  source: TEMPLATE_REPO,
  object,
  observedAt: sweepEnd,
  completeness: { kind: "complete" as const },
});

/** Main's run history for a fork, read whole: no run on main since the merge. */
export function noMainRun(f: Fixture, repo: string) {
  f.facts.runs = {
    at: sweepEnd,
    data: { ...f.facts.runs.data, [repo]: { main: [], template: [], cascade: [], sync: [] } },
  };
  f.reads.runs = [
    ...(f.reads.runs ?? []),
    {
      source: repo,
      object: "fork-runs",
      observedAt: sweepEnd,
      completeness: { kind: "complete" },
    },
  ];
}

type ShownRun = { sha: string; minutesAgo: number; conclusion: string };

/** GitHub's answer for a fork's run lists: these runs on main, `total` in all, and none of any other workflow. */
function runsExec(repo: string, shown: ShownRun[], total: number, polled?: string): Exec {
  const raw = ({ sha, minutesAgo, conclusion }: ShownRun, id: number) => {
    const at = new Date(+readAt - minutesAgo * 60_000).toISOString();
    return {
      id,
      name: "Validation",
      path: ".github/workflows/validate.yml",
      event: "push",
      status: "completed",
      conclusion,
      created_at: at,
      updated_at: at,
      head_branch: "main",
      head_sha: sha,
      display_title: "Push",
      html_url: `https://github.com/${repo}/actions/runs/${id}`,
      run_attempt: 1,
      ...(polled ? { workflow_id: 7, run_started_at: at, pull_request: null } : {}),
    };
  };
  const runs = shown.map((run, i) => raw(run, 900 + i));
  return {
    runText: readsNothing.runText,
    runJSON: async <T>(_tool: string, args: string[]) => ({
      ok: true as const,
      data: (args[1]?.includes(polled ?? "validate.yml")
        ? { total, runs }
        : { total: 0, runs: [] }) as T,
    }),
  };
}

/** A read of one fork at `minutesAgo`, which leaves every other fork's records as they were. */
function readOf(f: Fixture, repo: string, exec: Exec, minutesAgo = 1) {
  const at = new Date(+readAt - minutesAgo * 60_000);
  const fleet = fleetOf([{ id: repo, repo, upstream: "" }]);
  const ctx = createContext({ fleet, clock: { now: () => at } });
  const { facts, reads } = f;
  return { ctx, exec, clock: ctx.clock, force: false, facts, reads, cache: emptyCache() };
}

/** Main's run lists for a fork, read by the sweep's own reader from this answer of GitHub's. */
export async function readMain(
  f: Fixture,
  repo: string,
  shown: ShownRun[],
  total: number,
  minutesAgo = 1,
) {
  const { ctx, exec } = readOf(f, repo, runsExec(repo, shown, total), minutesAgo);
  const { data, reads } = await readForkRuns(new Gh(exec), ctx);
  f.facts.runs = { ...f.facts.runs, data: { ...f.facts.runs.data, ...data } };
  f.reads.runs = [...(f.reads.runs ?? []).filter(({ source }) => source !== repo), ...reads];
}

/** The runs and the one-minute read both put off by the budget since, as the host records it. */
export function putOffRuns(f: Fixture) {
  const input = { ...readOf(f, catalog, readsNothing, 2), ctx: readContext };
  unreadRolloutScope(input, "insufficient budget");
  input.cache.budget.deferred.push({ area: "runs", reason: "insufficient budget" });
  f.reads.runs = [...(sweepEvidence(input, SWEEP_MS, now).reads.runs ?? [])];
  // Without a schedule, the gate for the scheduled sync cannot be what holds a send.
  for (const { repo } of context.fleet.forks)
    if (repo !== catalog) required(f.github.repos[repo]).syncCrons = [];
}

/** GitHub's GraphQL answer for a fork with its last merged template pull request, if any, and none open. */
function mergedFork(f: Fixture, repo: string) {
  const { head, marker, url } = required(f.github.repos[repo]);
  // The capture kept no list of past pull requests for a fork that had merged none.
  const merges = f.github.lists?.[repo]?.pastPrs?.data?.rows.slice(0, 1) ?? [];
  return {
    nameWithOwner: repo,
    url,
    main: { target: { oid: head?.sha, committedDate: head?.at } },
    marker: marker === undefined ? null : { text: marker },
    pullRequests: { totalCount: 0, nodes: [] as object[] },
    pastPrs: {
      nodes: merges.map((past) => ({
        number: past.number,
        title: past.title,
        url: past.url,
        headRefName: past.head,
        baseRefName: past.base,
        createdAt: past.createdAt,
        updatedAt: past.mergedAt,
        mergedAt: past.mergedAt,
        closedAt: past.mergedAt,
        mergeCommit: {
          oid: past.mergeSha,
          file: { object: { text: past.templateCommit } },
        },
      })),
    },
  };
}

/** A fork's repository as the sweep's own reader takes it from GitHub's answer, with these connections in it. */
export async function readRepository(f: Fixture, repo: string, lists: Record<string, object>) {
  const { main, ...fork } = mergedFork(f, repo);
  const raw = {
    ...fork,
    defaultBranchRef: main,
    issues: { totalCount: 0, nodes: [] },
    closedIssues: { nodes: [] },
    pastIssues: { nodes: [] },
    ...lists,
  };
  const alias = (query: string) =>
    required(
      [...query.matchAll(/(\w+): repository\(owner: "([^"]+)", name: "([^"]+)"\)/gu)].find(
        ([, , owner, name]) => `${owner}/${name}` === repo,
      )?.[1],
    );
  const exec: Exec = {
    ...readsNothing,
    runText: async (_tool, args) => ({
      ok: true as const,
      stderr: "",
      data: JSON.stringify({
        data: {
          [alias(args.find((arg) => arg.startsWith("query=")) ?? "")]: raw,
          spicodeBudget: { cost: 1, remaining: 500, resetAt: "2026-12-19T16:00:00Z" },
        },
      }),
    }),
  };
  const { ctx } = readOf(f, repo, exec);
  const { facts, records } = await readGithub(new Gh(exec), ctx, parseGithub);
  const fact = required(facts.repos[repo]);
  const read = (object: string) => required(records.find((record) => record.object === object));
  f.github.repos[repo] = { ...required(f.github.repos[repo]), ...fact };
  required(f.github.lists)[repo] = {
    ...required(f.github.lists?.[repo]),
    pullRequests: {
      read: read(`${repo}@pullRequests`),
      data: { rows: fact.prs, total: required(fact.openPrs) },
    },
    pastPrs: {
      read: read(`${repo}@pastPrs`),
      data: { rows: required(fact.pastPrs), wholeSince: null },
    },
  };
  f.reads.github = [
    ...f.reads.github.filter(({ source, object }) => source !== "github" || object !== repo),
    read(repo),
  ];
  return read(repo);
}

/** The one-minute rollout read of one merged fork, by its own reader. */
export async function readScope(f: Fixture, repo: string, shown: ShownRun[], total: number) {
  const template = required(f.github.repos[TEMPLATE_REPO]?.head).sha;
  const answer = (query: string) =>
    query.includes("template: repository")
      ? { template: { nameWithOwner: TEMPLATE_REPO, main: { target: { oid: template } } } }
      : { fork: mergedFork(f, repo) };
  const exec: Exec = {
    ...runsExec(repo, shown, total),
    runText: async (_tool, args) => ({
      ok: true as const,
      stderr: "",
      data: JSON.stringify({
        data: {
          ...answer(args.find((arg) => arg.startsWith("query=")) ?? ""),
          spicodeBudget: { cost: 1, remaining: 500, resetAt: "2026-12-19T16:00:00Z" },
        },
      }),
    }),
  };
  return readRolloutScope(readOf(f, repo, exec, 0.5));
}

/** The rollout's own quicker read when it reaches osdu-spi's main and no fork, as its collector records it. */
export async function failedScope(f: Fixture) {
  const template = required(f.github.repos[TEMPLATE_REPO]?.head).sha;
  const main = { nameWithOwner: TEMPLATE_REPO, main: { target: { oid: template } } };
  const spicodeBudget = { cost: 1, remaining: 500, resetAt: "2026-12-19T16:00:00Z" };
  const exec: Exec = {
    ...readsNothing,
    runText: async (_tool, args) =>
      args.some((arg) => arg.includes("template: repository"))
        ? {
            ok: true as const,
            stderr: "",
            data: JSON.stringify({ data: { template: main, spicodeBudget } }),
          }
        : { ok: false as const, error: "HTTP 502", code: 1 },
  };
  return readRolloutScope({ ...readOf(f, catalog, exec, 0.5), ctx: readContext });
}

/** A poll that reads a fork's Sync Template end green, on this commit. */
export async function pollTemplate(f: Fixture, repo: string, sha: string) {
  const runs = required(f.facts.runs.data?.[repo]);
  const exec = runsExec(repo, [{ sha, minutesAgo: 20, conclusion: "success" }], 1, "sync-template");
  runs.template = [recordedRun(repo, sha, "in_progress")];
  expect(await pollInflight(readOf(f, repo, exec, 0.5))).toMatchObject({ settled: true });
}

/**
 * A template merge the forks' own path filter keeps off CI on main, as the collector proves it: the
 * merge's push delta, the validate.yml it ran, and a whole run history with no run since.
 */
export function mergedWithoutRun(
  f: Fixture,
  service: string,
  minutesAgo: number,
  sha: string = required(merged77e[service as keyof typeof merged77e]),
) {
  const repo = repoOf(service);
  const pr = f.pullFor(repo);
  const files = f.proof(repo).delta?.map(({ path }) => ({ path })) ?? [];
  recordMerge(f, repo, sha, new Date(readAt.getTime() - minutesAgo * 60_000).toISOString());
  const rules = `borrow:${repo}:rules:${sha}`;
  const delta = `borrow:${repo}:merge:${sha}`;
  f.template.borrow = {
    ...f.template.borrow,
    [repo]: {
      forkHead: required(f.github.repos[repo]?.head).sha,
      merge: { number: pr.number, sha, files, rules: validate1210, reads: { rules, delta } },
    },
  };
  f.reads.template = [...f.reads.template, templateRead(rules), templateRead(delta)];
  noMainRun(f, repo);
}

/** The 1219 read with the four forks already on 77e1a05 merged and settled with no run. */
export function rollout77e() {
  const f = fixture(readContext);
  for (const service of ["partition", "entitlements", "crs-catalog", "crs-conversion"] as const)
    mergedWithoutRun(f, service, 60);
  for (const { repo } of context.fleet.forks)
    required(f.github.repos[repo]).syncCrons = ["0 2 * * *"];
  f.facts.lifecycle = {
    at: sweepEnd,
    data: { refresh: [greenRefresh], upgrade: [], sweeper: [], reset: [] },
  };
  const at = new Date(readAt.getTime() - 20_000).toISOString();
  f.facts.rolloutRead = {
    at,
    templateMain: target,
    forks: Object.fromEntries(
      context.fleet.forks.map(({ repo }) => [
        repo,
        {
          repo,
          slot: "2026-12-19T02:00:00.000Z",
          readAt: at,
          scheduledRun: "ended" as const,
          checksEnded: true,
        },
      ]),
    ),
  };
  return f;
}

/** osdu-spi's main one commit past the rollout's, as a sweep reads it; `files` say whether it reaches forks. */
export function templateMoved(f: Fixture, files: string[], at: string, sha = "9".repeat(40)) {
  const { template } = f;
  const change = {
    sha,
    parent: target,
    title: "Next",
    url: `https://github.com/${TEMPLATE_REPO}/commit/${sha}`,
    at,
  };
  const past = Object.values(template.compares);
  template.compares = Object.fromEntries(
    past.map((compare) => [
      compare.marker,
      {
        ...compare,
        head: sha,
        aheadBy: compare.aheadBy + 1,
        shas: [sha, ...compare.shas],
        changes: [change, ...compare.changes],
      },
    ]),
  );
  template.files = { ...template.files, [sha]: files };
  required(f.github.repos[TEMPLATE_REPO]).head = { sha, at };
  required(f.facts.rolloutRead).templateMain = sha;
  f.reads.template = [
    ...f.reads.template,
    ...past.map(({ marker }) => templateRead(`repos/${TEMPLATE_REPO}/compare/${marker}...${sha}`)),
    templateRead(`files:repos/${TEMPLATE_REPO}/compare/${target}...${sha}`),
    templateRead(`repos/${TEMPLATE_REPO}/contents/.github/sync-config.json?ref=${sha}`),
  ];
  return sha;
}

/** An approval at the pull request's head by a member, as GitHub records it. */
export function approve(f: Fixture, service: string) {
  const repo = repoOf(service);
  const pr = f.pullFor(repo);
  pr.reviewDecision = "APPROVED";
  pr.mergeState = "UNSTABLE";
  const proof = f.proof(repo);
  proof.reviews = [
    ...(proof.reviews ?? []),
    { headSha: pr.headSha, state: "APPROVED", reviewer: 26447046, authorAssociation: "MEMBER" },
  ];
}

/** What the next Sync Template run would do on each fork, as a sweep reads it from the forks' own trees. */
function nextSyncs(f: Fixture): NonNullable<TemplateFacts["syncs"]> {
  const { sha: head } = required(f.github.repos[TEMPLATE_REPO]?.head);
  return Object.fromEntries(
    context.fleet.forks.map(({ repo }) => {
      const { head: forkHead, marker } = required(f.github.repos[repo]);
      return [
        repo,
        {
          head,
          forkHead: required(forkHead).sha,
          markerRead: true,
          ...(marker ? { marker } : {}),
          observedAt: sweepEnd,
          paths: marker === head ? [] : [".github/sync-config.json"],
          pathRead: "complete" as const,
          tracked: [],
          treeRead: "complete" as const,
          codeowners: false,
          notice: false,
          dependabot: false,
          dropped: [],
        },
      ];
    }),
  );
}

const readsNothing = {
  runText: async () => ({ ok: false as const, error: "not read", code: null }),
  runJSON: async () => ({ ok: false as const, error: "not read", code: null }),
};
const utc = (at: number) => new Date(at).toISOString().slice(11, 16);

/**
 * The rollout thread as the host runs it, on a store in a temporary folder: the phase store, the card
 * store and the phase runner's plan, read from the fixture's facts each time a view is asked for.
 */
export function rolloutHarness(f: Fixture) {
  const dir = mkdtempSync(join(tmpdir(), "spi-1219-"));
  const db = openStore(join(dir, "host.sqlite"));
  let phases: PhaseStore | undefined;
  const engine = new ThreadEngine<never>(db, {
    runtime: { run: async () => {} },
    workspace: { resolve: () => ({ cwd: "." }) },
    context: { prepare: () => ({ instructions: "", attachments: [] }) },
    tools: { offer: () => [] },
    blocksSettlement: (id) => phases?.blocksSettlement(id) ?? phaseBlocksSettlement(db, id, true),
  });
  const openPhases = () => new PhaseStore(db, engine, true, undefined, () => +readAt);
  let store = openPhases();
  phases = store;
  const cards = new CardStore(db, engine, undefined, undefined, undefined, true);
  const { signal } = new AbortController();
  const newRunner = () =>
    new PhaseRunner(store, cards, withSendCredential(readsNothing), signal, () => {});
  let runner = newRunner();
  let read = true;
  let drawn: TemplateFacts["syncs"];
  const refresh = () => {
    if (f.template.syncs !== drawn) return;
    drawn = nextSyncs(f);
    f.template.syncs = drawn;
  };
  const saved = (): SavedSweep | undefined => {
    if (!read) return;
    refresh();
    return {
      view: { sweptAt: sweepEnd } as ViewSnapshot,
      reads: {},
      actionEvidence: { facts: f.facts, context: readContext, reads: f.reads },
      inspect: async () => undefined,
    };
  };
  const project = (evidence: PhaseEvidence, phase: NonNullable<ReturnType<PhaseStore["read"]>>) =>
    runner.view(evidence, phase);
  let off: string[] = [];
  const offer = (
    threadId: string,
    kind: PhaseDraft["kind"],
    evidence: PhaseEvidence,
    switches = true,
  ) => {
    if (switches && off.includes(kind === "merge" ? "SPI_CODE_ROLLOUT" : "SPI_CODE_SYNC_TEMPLATE"))
      return { refusal: "Switched off." };
    const last = store.latest(threadId);
    const closed = last ? store.read(last) : undefined;
    const ended = closed && endedRefusal(closed.state, closed.supersededBy);
    if (ended) return { refusal: ended };
    const live = store.livePhases().some(({ id }) => {
      const phase = store.read(id);
      return !!phase && phase.commit.sha === target && phase.state !== "finished";
    });
    if (live) return { refusal: "This rollout already has a live phase." };
    const computed = phaseDraft(evidence, target, kind, store, project);
    return computed ? { ...computed, free: computed.draft.targets } : { refusal: "Not proved." };
  };
  const newViews = () =>
    phaseViews({
      savedSweep: saved,
      store,
      project,
      offer,
      singles: () => new Map(),
      needsRead: (evidence) => runner.needsRead(evidence),
      reservation: (repo) => store.reservation(repo)?.commit,
      pendingCard: () => false,
      events: (id) => engine.eventsSince(id, 0),
      threads: () => engine.list(),
      clock: utc,
      off: () => off,
    });
  let views = newViews();
  const threadId = engine.create({ scope: "template", rollout: target });
  const words = (card: PhaseStartCard) => {
    const evidence = phaseEvidence(saved());
    const phase = { ...required(store.read(card.id)), state: "active" as const };
    phase.authorization ??= { by: "You", at: +readAt };
    const { plan, crons } = project(evidence, phase);
    return phaseWords({
      card,
      plan,
      modelRead: !!evidence?.model,
      crons,
      now: readAt,
      marker: (service) =>
        evidence?.model?.forks.find((fork) => fork.service === service)?.phaseEvidence?.pr
          ?.headMarker,
      ...(evidence?.model ? { forks: evidence.model.forks } : {}),
    });
  };
  /** Raises the Merge card on this read, as Start merging does, and returns it with its words. */
  const raiseMerge = (thread = threadId) => {
    const evidence = phaseEvidence(saved());
    const drawn = required(phaseDraft(evidence, target, "merge", store, project));
    const card = store.raise(thread, drawn.draft, drawn.stops);
    return { card, draft: drawn.draft, words: words(card) };
  };
  const startMerge = () => {
    const { card, draft } = raiseMerge();
    store.decide(
      { threadId, phaseId: card.id, confirmation: `merge ${draft.targets.length}` },
      draft,
      "You",
    );
    return card.id;
  };
  const startDeliver = () => {
    const { draft, stops } = required(
      phaseDraft(phaseEvidence(saved()), target, "deliver", store, project),
    );
    const card = store.raise(threadId, draft, stops);
    store.decide({ threadId, phaseId: card.id, confirmation: "" }, draft, "You");
    return card.id;
  };
  /** The send the phase runner records for one named pull request, and GitHub's answer. */
  const merged = (
    phaseId: string,
    service: string,
    sendEndedAt: number,
    state: "applied" | "sent" | "unknown" = "applied",
  ) => {
    const card = required(store.get(phaseId));
    if (card.kind !== "merge") throw new Error("Not a merge phase.");
    const named = required(card.targets.find((t) => t.service === service));
    const pr = f.proof(named.repo);
    const mergePr = {
      repo: named.repo,
      number: named.number,
      headSha: named.headSha,
      baseSha: pr.baseSha,
    };
    store.recordIntent(phaseId, service, {
      tool: "merge_pr",
      templateMain: target,
      intentAt: sendEndedAt - 1_000,
      accountId: "26447046",
      argv: mergeArgv(mergePr),
      bindings: [{ name: "templateCommit", value: target }],
      mergePr,
    });
    store.recordResult(phaseId, service, {
      state,
      receipt: { exitCode: 0, sendEndedAt },
    });
  };
  /** Ends the rollout or moves to a newer commit, as the host does on the operator's press. */
  const closeRollout = (phaseId: string, newer?: string) => {
    const evidence = phaseEvidence(saved());
    const phase = required(store.read(phaseId));
    store.operate(
      newer ? "supersede" : "end",
      { threadId, phaseId, confirmation: "" },
      "You",
      [],
      newer,
      [],
      undefined,
      closingCount(evidence, phase, project(evidence, phase).plan, store),
    );
  };
  const close = async () => {
    await engine.shutdown();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    threadId,
    get store() {
      return store;
    },
    db,
    engine,
    closeRollout,
    reconcile: () =>
      reconcilePhases(
        store,
        readsNothing,
        () => phaseEvidence(saved()),
        signal,
        undefined,
        project,
      ),
    evidence: () => required(phaseEvidence(saved())),
    /** The app started again on the same store. */
    restart: () => {
      store = openPhases();
      phases = store;
      runner = newRunner();
      views = newViews();
    },
    /** Whether the host holds a read of GitHub at all. */
    setRead: (value: boolean) => {
      read = value;
    },
    raiseMerge,
    startMerge,
    startDeliver,
    merged,
    snapshot: () => required(views.snapshot(threadId, target)),
    view: () => required(views.view(threadId, target)),
    rows: () => views.rows(),
    /** The forks the phase would send now, as the runner plans them. */
    sends: (phaseId: string) =>
      project(phaseEvidence(saved()), required(store.read(phaseId))).plan.send.map(
        ({ service }) => service,
      ),
    /** The board as the host draws it, with a fork the app has sent to marked live. */
    board: () => {
      refresh();
      f.liveRepos.clear();
      for (const { repo } of context.fleet.forks)
        if (store.reservation(repo)) f.liveRepos.add(repo.toLowerCase());
      return required(f.project(threadId, context.fleet.forks, true, target)[0]);
    },
    setOff: (names: string[]) => {
      off = names;
    },
    close,
  };
}

/** The maintainer's second screenshot: legal merged by this app and GitHub's list of past pull requests kept from the earlier read. */
export function legalMergedUnread(f: Fixture, h: ReturnType<typeof rolloutHarness>) {
  const legal = "Azure/osdu-spi-legal";
  const id = h.startMerge();
  h.merged(id, "legal", +readAt - 30_000);
  recordMerge(f, legal, merged77e.legal, new Date(+readAt - 20_000).toISOString());
  const lists = required(f.github.lists?.[legal]);
  lists.pastPrs = {
    read: { ...required(lists.pastPrs).read, retainedFrom: captured.sweptAt },
    data: { rows: [], total: 0 },
  };
  return id;
}
