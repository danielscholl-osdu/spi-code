// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ViewSnapshot } from "@spi-code/contracts";
import {
  AREAS,
  type DependencyAlertFact,
  emptyFacts,
  type Facts,
  type ForkRuns,
  type RepoFact,
  type RunFact,
} from "@spi-code/core";
import { projectWatch, type WatchInput } from "../../src/watch/project.js";
import { appStyle, recordedInput, recordedRoot } from "./snapshot-fixture.js";

const generated = (name: string) =>
  fileURLToPath(
    new URL(`../../../../fixtures/watch/generated/service/${name}.json`, import.meta.url),
  );
export const servicePath = generated("snapshot-1116");
export const serviceStatesPath = generated("states");

const NOW = "2026-11-17T01:06:12.682Z";
const MERGED_AT = "2026-11-16T23:20:00Z";

/** The 16 Nov sweep as the app would project it, given a reset listing that found none. */
export function sweep1116Input(now = NOW): WatchInput {
  const base = recordedInput();
  const facts: Facts = {
    ...emptyFacts(),
    ...JSON.parse(readFileSync(`${recordedRoot}/upstream-1116.json`, "utf8")),
  };
  if (facts.lifecycle.data) facts.lifecycle.data.reset = [];
  const reads = Object.fromEntries(
    AREAS.flatMap((area) => {
      const observedAt = facts[area].at;
      const completeness = { kind: "complete" as const };
      return observedAt
        ? [[area, [{ source: area, object: area, observedAt, completeness, inferred: true }]]]
        : [];
    }),
  );
  const context = { ...base.context, clock: { now: () => new Date(now) } };
  return appStyle({ ...base, facts, reads, context });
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

/** The fork's lists were not read this sweep; their rows are the ones kept from 00:52. */
export function keptLists({ input, repo }: Fork): WatchInput {
  const github = [
    ...(input.reads.github ?? []),
    {
      source: "github",
      object: repo,
      observedAt: NOW,
      retainedFrom: "2026-11-17T00:52:00Z",
      completeness: { kind: "complete" as const },
      failure: "HTTP 504: Gateway Timeout",
    },
  ];
  return { ...input, reads: { ...input.reads, github } };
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

const states: Readonly<
  Record<string, { fork: string; edit?(entry: Fork): WatchInput | undefined }>
> = {
  clean: { fork: "file", edit: clear },
  busy: { fork: "search" },
  red: { fork: "search", edit: redMain },
  running: { fork: "file", edit: running },
  held: { fork: "search", edit: keptLists },
  partly: { fork: "file", edit: radarUnread },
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
