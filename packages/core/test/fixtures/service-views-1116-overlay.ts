// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { GITHUB_LIST_SOURCE, githubListKey } from "../../src/collect/github-read.js";
import { readServiceRuns } from "../../src/collect/service-runs.js";
import { fleetOf } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import { RecordingExec } from "../../src/exec/recording.js";
import type { GithubList, GithubLists } from "../../src/facts.js";
import { Gh } from "../../src/forge.js";
import type { ServiceRun } from "../../src/service-runs.js";
import { SWEEP_1116_NOW, sweep1116Context, sweep1116Facts } from "../sweep-1116.js";

export const serviceViewsForks = ["search", "indexer", "storage", "file"] as const;
const failedLists = ["pullRequests", "issues", "pastPrs", "closedIssues"] as const;
const at = SWEEP_1116_NOW.toISOString();
const heldAt = "2026-11-16T20:00:00Z";
const forks = sweep1116Context.fleet.forks.filter(({ id }) =>
  serviceViewsForks.some((fork) => fork === id),
);
export const serviceViewsContext = createContext({
  fleet: fleetOf(forks),
  clock: { now: () => SWEEP_1116_NOW },
});
export const serviceViewRepo = (id: (typeof serviceViewsForks)[number]) => {
  const repo = forks.find((fork) => fork.id === id)?.repo;
  if (!repo) throw new Error(`Missing overlay fork ${id}`);
  return repo;
};

export const actionRun = (
  repo: string,
  id: number,
  overrides: Partial<ServiceRun> = {},
): ServiceRun => ({
  id,
  workflowId: 1,
  name: "Validation",
  branch: "main",
  event: "push",
  attempt: 1,
  status: "completed",
  conclusion: "success",
  createdAt: "2026-11-16T03:00:00Z",
  url: `https://github.com/${repo}/actions/runs/${id}`,
  ...overrides,
});

export const actionWorkflow = (id: number, name = id === 1 ? "Validation" : `Workflow ${id}`) => ({
  id,
  name,
  state: "active",
  path: `.github/workflows/workflow-${id}.yml`,
});

export const actionPage = (...runs: ServiceRun[]) => ({ total: runs.length, runs });

export function serviceViewsResponse(path: string) {
  const fork = forks.find(({ repo }) => path.startsWith(`repos/${repo}/actions/`));
  if (!fork) throw new Error(`Unexpected overlay request ${path}`);
  const index = serviceViewsForks.indexOf(fork.id as (typeof serviceViewsForks)[number]);
  const run = (workflowId: number, overrides: Partial<ServiceRun> = {}) =>
    actionRun(fork.repo, index * 100 + workflowId, { workflowId, ...overrides });
  const list = [
    ...Array.from({ length: 8 }, (_, index) => actionWorkflow(index + 1)),
    ...[
      "Cascade Monitor",
      "Integration Branch Cleanup",
      "OpenSSF Scorecard",
      "Dependabot Validation",
      "GHCR Retention",
      "Settings Apply",
      "Adopt Fork",
      "Copilot Setup Steps",
    ].map((name, index) => actionWorkflow(20 + index, name)),
    { ...actionWorkflow(40), path: "dynamic/copilot.yml" },
    { ...actionWorkflow(41), state: "disabled_manually" },
  ];
  if (path.endsWith("workflows?per_page=100")) return { total: list.length, workflows: list };
  if (path.includes("/jobs?")) return { total: 0, jobs: [] };
  const main = run(
    1,
    index === 1
      ? { conclusion: "failure", createdAt: "2026-11-13T03:00:00Z" }
      : index === 2
        ? { attempt: 2, status: "in_progress", conclusion: undefined }
        : {},
  );
  if (path.endsWith("/attempts/1"))
    return { ...main, attempt: 1, status: "completed", conclusion: "failure" };
  if (path.includes("/actions/runs?")) return actionPage(index === 1 ? run(2) : main);
  const workflow = Number(/\/workflows\/(\d+)\//.exec(path)?.[1]);
  if (workflow === 8)
    return path.includes("branch=main")
      ? actionPage()
      : actionPage(
          run(8, {
            branch: "dependencies",
            event: "pull_request_target",
            prNumber: 51,
            conclusion: "failure",
          }),
        );
  if (index === 3 && workflow === 7) return new Error("HTTP 403 API rate limit exceeded");
  return actionPage(workflow === 1 ? main : run(workflow));
}

export function actionGh(
  respond: (path: string, jq: string | undefined) => unknown,
  paths: string[] = [],
) {
  return new Gh(
    new RecordingExec(
      async (_cmd, args) => {
        const path = args[1] ?? "";
        paths.push(path);
        const reply = respond(path, args[3]);
        return reply instanceof Error
          ? { stdout: "", stderr: reply.message, exit: 1 }
          : { stdout: JSON.stringify(reply), stderr: "", exit: 0 };
      },
      () => {},
    ),
  );
}

export async function serviceViews1116Overlay() {
  const facts = sweep1116Facts();
  const github = facts.github.data;
  if (!github) throw new Error("Missing GitHub facts for the overlay");
  github.lists = Object.fromEntries(
    serviceViewsForks.map((id, index) => {
      const repo = serviceViewRepo(id);
      const fact = github.repos[repo];
      if (!fact) throw new Error(`Missing recorded repo ${repo}`);
      function list<T>(key: keyof GithubLists, rows: T[], total?: number): GithubList<T> {
        const failure = key === failedLists[index] ? "Constructed unread list" : undefined;
        return {
          read: {
            source: GITHUB_LIST_SOURCE,
            object: githubListKey(repo, key),
            observedAt: at,
            completeness: { kind: "complete" },
            ...(failure ? { failure, retainedFrom: heldAt } : {}),
          },
          data: { rows, total },
        };
      }
      return [
        repo,
        {
          pullRequests: list("pullRequests", fact.prs, fact.openPrs),
          issues: list("issues", fact.issues, fact.openIssues),
          pastPrs: list("pastPrs", fact.pastPrs ?? []),
          closedIssues: list("closedIssues", fact.closedIssues ?? []),
        },
      ];
    }),
  );
  facts.serviceRuns = await readServiceRuns(actionGh(serviceViewsResponse), serviceViewsContext);
  return facts;
}
