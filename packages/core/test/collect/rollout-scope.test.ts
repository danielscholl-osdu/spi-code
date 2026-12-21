// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { readRolloutScope } from "../../src/collect/rollout-scope.js";
import { fleetOf, TEMPLATE_REPO } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import type { Exec } from "../../src/exec/index.js";
import { emptyFacts } from "../../src/facts.js";
import { BUDGET_KEY } from "../../src/forge.js";
import { emptyCache } from "../../src/sweep/cache.js";
import captures from "../fixtures/template-merge-1219.json";
import { capturedLiveFacts } from "../live-template.js";

const repo = "Azure/osdu-spi-crs-catalog";
const pr = structuredClone(captures["crs-catalog-94"].pr);
for (const node of pr.commits.nodes[0]?.commit.statusCheckRollup.contexts.nodes ?? []) {
  node.status = "COMPLETED";
}
const now = new Date("2026-12-20T02:00:00.000Z");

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

function exec(
  fail: () => boolean,
  scheduled: "completed" | "running" | "none" = "completed",
): Exec {
  return {
    runJSON: async <T>(_cmd: string, args: string[]) => {
      if (fail()) return { ok: false, code: 1, error: "offline" };
      const endpoint = args[1] ?? "";
      const isScheduledEndpoint = endpoint.includes("event=schedule");
      return {
        ok: true,
        data: {
          total: isScheduledEndpoint && scheduled !== "none" ? 1 : 0,
          runs:
            isScheduledEndpoint && scheduled !== "none"
              ? [rawRun(scheduled === "running" ? "in_progress" : "completed")]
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
                  oid: pr.baseRefOid,
                  committedDate: "2026-12-20T01:00:00Z",
                },
              },
              pullRequests: { totalCount: 1, nodes: [pr] },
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
        }),
        stderr: "",
      };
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
  const facts = emptyFacts();
  facts.github = {
    data: {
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
    reads: {},
  };
}

it("refreshes captured PR and nightly-run evidence, then replaces it with not read on outage", async () => {
  let offline = false;
  const state = input(exec(() => offline));
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: false });
  expect(state.facts.rolloutRead).toEqual({
    at: now.toISOString(),
    templateMain: "template-main",
    forks: {
      [repo]: {
        repo,
        readAt: now.toISOString(),
        scheduledRun: "ended",
        checksEnded: true,
      },
    },
  });
  expect(state.facts.github.data?.repos[repo]?.prs[0]).toMatchObject({
    number: pr.number,
    headSha: pr.headRefOid,
    reviewDecision: "APPROVED",
  });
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
        readAt: null,
        scheduledRun: "not read",
        checksEnded: false,
      },
    },
  });
});

it.each([
  ["running", "running"],
  ["none", "never started"],
] as const)("reports the night's scheduled run as %s", async (scheduled, expected) => {
  const state = input(exec(() => false, scheduled));
  await expect(readRolloutScope(state)).resolves.toEqual({ failed: false });
  expect(state.facts.rolloutRead?.forks[repo]?.scheduledRun).toBe(expected);
});
