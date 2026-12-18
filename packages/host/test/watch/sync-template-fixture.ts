// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import type { ViewSnapshot } from "@spi-code/contracts";
import {
  DECLARATION_PATH,
  GITHUB_LIST_SOURCE,
  githubListKey,
  type ReadRecord,
  TEMPLATE_REPO,
} from "@spi-code/core";
import type { SavedSweep } from "../../src/threads/context/sweep.js";
import { recordedInput, recordedSnapshotPath } from "./snapshot-fixture.js";

export const repo = "Azure/osdu-spi-partition";
const view: ViewSnapshot = JSON.parse(readFileSync(recordedSnapshotPath, "utf8"));

export function syncTemplateFixture() {
  const { facts, context } = recordedInput();
  const repos = facts.github.data?.repos;
  const fork = repos?.[repo];
  const main = repos?.[TEMPLATE_REPO]?.head?.sha;
  const forkHead = fork?.head?.sha;
  const marker = fork?.marker;
  const pr = fork?.prs.find(({ labels }) => labels.includes("template-sync"));
  const runs = facts.runs.data?.[repo];
  const template = facts.template.data;
  const variable = facts.fleet.data?.vars[repo];
  if (!repos || !fork || !main || !forkHead || !marker || !pr || !runs || !template || !variable)
    throw new Error("The recorded sweep lacks Sync Template evidence.");
  pr.headMarker = marker;
  const at = context.clock.now().toISOString();
  const record = (source: string, object: string): ReadRecord => ({
    source,
    object,
    observedAt: at,
    completeness: { kind: "complete" },
  });
  const reads = {
    fleet: [record(context.stackRepo, DECLARATION_PATH), record(repo, "actions/variables")],
    github: [
      record("github", TEMPLATE_REPO),
      record("github", repo),
      record(GITHUB_LIST_SOURCE, githubListKey(repo, "pullRequests")),
    ],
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
  };
  return {
    sweep,
    fork,
    repos,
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
