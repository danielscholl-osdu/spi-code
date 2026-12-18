// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import type { ViewSnapshot } from "@spi-code/contracts";
import {
  DECLARATION_PATH,
  type GithubLists,
  githubListKey,
  type ReadRecord,
  readGithub,
  TEMPLATE_REPO,
} from "@spi-code/core";
import type { SavedSweep } from "../../src/threads/context/sweep.js";
import { recordedInput, recordedSnapshotPath } from "./snapshot-fixture.js";

export const repo = "Azure/osdu-spi-partition";
const view: ViewSnapshot = JSON.parse(readFileSync(recordedSnapshotPath, "utf8"));

async function readRecordedForkLists() {
  const { facts, context } = recordedInput();
  const fork = facts.github.data?.repos[repo];
  const index = context.fleet.forks.findIndex((entry) => entry.repo === repo);
  if (!fork || index < 0) throw new Error("The recorded sweep lacks the Sync Template fork.");
  const alias = `r_fork${index}`;
  const data = {
    [alias]: {
      pullRequests: { nodes: fork.prs, totalCount: fork.openPrs },
      issues: { nodes: fork.issues, totalCount: fork.openIssues },
      pastPrs: { nodes: fork.pastPrs },
      closedIssues: { nodes: fork.closedIssues ?? [] },
    },
  };
  const { records } = await readGithub(
    {
      graphql: async <T>(query: string) => ({
        data: (query.includes(`${alias}:`) ? data : {}) as T,
        errors: [],
      }),
    },
    context,
    () => undefined,
  );
  return new Map(records.map((read) => [read.object, read]));
}

const githubReads = await readRecordedForkLists();

export function syncTemplateFixture() {
  const { facts, context } = recordedInput();
  const github = facts.github.data;
  const repos = github?.repos;
  const fork = repos?.[repo];
  const main = repos?.[TEMPLATE_REPO]?.head?.sha;
  const forkHead = fork?.head?.sha;
  const marker = fork?.marker;
  const pr = fork?.prs.find(({ labels }) => labels.includes("template-sync"));
  const runs = facts.runs.data?.[repo];
  const template = facts.template.data;
  const variable = facts.fleet.data?.vars[repo];
  if (
    !github ||
    !fork ||
    fork.openPrs === undefined ||
    fork.openIssues === undefined ||
    !main ||
    !forkHead ||
    !marker ||
    !pr ||
    !runs ||
    !template ||
    !variable
  )
    throw new Error("The recorded sweep lacks Sync Template evidence.");
  pr.headMarker = marker;
  const at = context.clock.now().toISOString();
  const record = (source: string, object: string): ReadRecord => ({
    source,
    object,
    observedAt: at,
    completeness: { kind: "complete" },
  });
  const list = (name: keyof GithubLists) => {
    const read = githubReads.get(githubListKey(repo, name));
    if (!read || read.failure) throw new Error(`The recorded fork lacks a ${name} read.`);
    return { ...read };
  };
  const pullRequests = {
    read: list("pullRequests"),
    data: { rows: fork.prs, total: fork.openPrs },
  };
  const lists: Record<string, GithubLists> = {
    [repo]: {
      pullRequests,
      issues: { read: list("issues"), data: { rows: fork.issues, total: fork.openIssues } },
      pastPrs: { read: list("pastPrs"), data: { rows: fork.pastPrs ?? [] } },
      closedIssues: { read: list("closedIssues"), data: { rows: fork.closedIssues ?? [] } },
    },
  };
  github.lists = lists;
  const reads = {
    fleet: [record(context.stackRepo, DECLARATION_PATH), record(repo, "actions/variables")],
    github: [record("github", TEMPLATE_REPO), record("github", repo)],
    template: [record(TEMPLATE_REPO, "compare")],
    runs: [record(repo, "fork-runs")],
  };
  const snapshot = structuredClone(view);
  const sweep: SavedSweep = {
    actionEvidence: { facts, reads, context },
    reads,
    view: snapshot,
    inspect: async () => undefined,
  };
  const projection = () => {
    const sync = {
      head: main,
      forkHead,
      marker: fork.marker ?? null,
      observedAt: at,
      markerRead: true as const,
      pathRead: "complete" as const,
      treeRead: "complete" as const,
      paths: [] as string[],
      codeowners: false,
      notice: false,
      dependabot: false,
      dropped: [],
    };
    template.syncs = { [repo]: sync };
    return sync;
  };
  const noPr = () => {
    fork.prs = fork.prs.filter((entry) => entry !== pr);
    fork.openPrs = fork.prs.length;
    pullRequests.data = { rows: fork.prs, total: fork.openPrs };
  };
  return {
    sweep,
    facts,
    context,
    fork,
    repos: github.repos,
    pullRequests,
    lists,
    pr,
    reads,
    main,
    marker,
    runs,
    variable,
    template,
    projection,
    noPr,
  };
}
