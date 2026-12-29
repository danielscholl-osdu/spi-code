// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import type { Card } from "@spi-code/contracts";
import {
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
  type RunFact,
  SWEEP_MS,
  type SweepReads,
  TEMPLATE_REPO,
  type TemplateFacts,
} from "@spi-code/core";
import { readForkRuns } from "../../core/src/collect/runs.js";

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
  readFileSync(new URL("./fixtures/rollout-1219.json", import.meta.url), "utf8"),
) as {
  sweptAt: string;
  services: { id: string; repo: string }[];
  lanes: number;
  github: GithubFacts;
  template: TemplateFacts;
  reads: SweepReads & Required<Pick<SweepReads, "github" | "template" | "fleet">>;
  vars: FleetFacts["vars"];
};

export function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Rollout capture is incomplete");
  return value;
}

export const target = "77e1a059ac7e9e433bc0d97409e54cfb040c0c65";
const catalog = "Azure/osdu-spi-crs-catalog";
/** When the sweep ended: the capture's sweptAt is its start, and some of its reads came after that. */
const now = new Date(
  Math.max(
    ...Object.values(captured.reads)
      .flat()
      .map(({ observedAt }) => Date.parse(observedAt)),
  ),
);
const sweepEnd = now.toISOString();
export const old = new Date(now.getTime() - 3 * SWEEP_MS).toISOString();
const context = createContext({
  fleet: fleetOf(captured.services.map((fork) => ({ ...fork, upstream: "" }))),
  rollout: {
    lanes: captured.lanes,
    ordering: [{ service: "search", after: ["storage", "indexer"] }],
  },
  clock: { now: () => now },
});

function fixture() {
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
        rollout: JSON.stringify({ schema: 1, ...context.rollout }),
      },
    },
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
  return { facts, github, proof, pull, pullFor, reads, template };
}

export function mergeCard(
  input: ReturnType<typeof fixture>,
  repo = catalog,
  commit = target,
): Card {
  const pr = input.pullFor(repo);
  return {
    id: `merge-${pr.number}`,
    tool: "merge_pr",
    threadId: "first-thread",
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
const validate1210 = {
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
const merged77e = {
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
function noMainRun(f: Fixture, repo: string) {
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
function runsExec(repo: string, shown: ShownRun[], total: number): Exec {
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
    };
  };
  const runs = shown.map((run, i) => raw(run, 900 + i));
  return {
    runText: async () => ({ ok: false as const, error: "not read", code: null }),
    runJSON: async <T>(_tool: string, args: string[]) => ({
      ok: true as const,
      data: (args[1]?.includes("validate.yml") ? { total, runs } : { total: 0, runs: [] }) as T,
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
  const f = fixture();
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
