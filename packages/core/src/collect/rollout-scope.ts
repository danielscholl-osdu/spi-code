// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutReadFork, ScheduledTemplateRunState } from "../facts.js";
import { ForgeError, Gh, type GraphqlBudget } from "../forge.js";
import { firesBetween, nextFire, toCrons } from "../model/schedule.js";
import type { SweepInput } from "../sweep/sweeper.js";
import type { CollectorCache } from "../sweep/cache.js";
import { pool } from "../util.js";
import {
  GITHUB_READS_AT_ONCE,
  readRolloutFork,
  readRolloutTemplateMain,
} from "./github-read.js";
import { readRolloutForkRuns } from "./runs.js";

const DAY_MS = 24 * 60 * 60_000;
const BEFORE_SLOT_MS = 30 * 60_000;

export interface RolloutScopeResult {
  failed: boolean;
  retryAt?: string;
}

export function unreadRolloutScope(
  input: SweepInput<CollectorCache>,
  reason: string,
  retryAt?: string,
): RolloutScopeResult {
  input.facts.rolloutRead = {
    at: input.clock.now().toISOString(),
    templateMain: null,
    forks: Object.fromEntries(
      input.ctx.fleet.forks.map((fork) => [
        fork.repo,
        {
          repo: fork.repo,
          readAt: null,
          scheduledRun: "not read" as const,
          checksEnded: false,
        },
      ]),
    ),
  };
  input.cache.budget.deferred = input.cache.budget.deferred.filter(
    ({ area }) => area !== "rollout",
  );
  input.cache.budget.deferred.push({ area: "rollout", reason });
  return { failed: true, ...(retryAt ? { retryAt } : {}) };
}

function scheduledSlot(crons: readonly string[] | undefined, now: number): string | undefined {
  if (crons === undefined) return undefined;
  const parsed = toCrons(crons);
  if (parsed.length !== crons.length) return undefined;
  const next = nextFire(parsed, new Date(now));
  if (next !== undefined && next - now <= BEFORE_SLOT_MS) return new Date(next).toISOString();
  const previous = firesBetween(parsed, now - 9 * DAY_MS, now + 1).at(-1);
  return previous === undefined ? undefined : new Date(previous).toISOString();
}

function runState(
  runs: readonly { status: string }[] | undefined,
): ScheduledTemplateRunState {
  if (runs === undefined) return "not read";
  if (runs.length === 0) return "never started";
  return runs.some((run) => run.status !== "completed") ? "running" : "ended";
}

function errorRetryAt(error: unknown): string | undefined {
  return error instanceof ForgeError && error.kind === "throttle" ? error.resumeAt : undefined;
}

/** Refresh only rollout-owned GitHub facts; failed evidence replaces rather than retains a row. */
export async function readRolloutScope(
  input: SweepInput<CollectorCache>,
  budget?: GraphqlBudget,
): Promise<RolloutScopeResult> {
  const { ctx, exec, facts, cache, clock } = input;
  const now = clock.now();
  const gh = new Gh(exec, undefined, budget);
  let failed = false;
  let retryAt: string | undefined;
  const failures = (error: unknown) => {
    failed = true;
    const at = errorRetryAt(error);
    if (at && (!retryAt || Date.parse(at) > Date.parse(retryAt))) retryAt = at;
  };

  let templateMain: string | null = null;
  try {
    templateMain = await readRolloutTemplateMain(gh);
  } catch (error) {
    failures(error);
  }

  const rows = await pool(ctx.fleet.forks, GITHUB_READS_AT_ONCE, async (fork) => {
    const previous = facts.github.data?.repos[fork.repo];
    const slot = scheduledSlot(previous?.syncCrons, now.getTime());
    if (slot === undefined) failed = true;
    const [pullRead, runRead] = await Promise.all([
      readRolloutFork(gh, fork.repo, now).catch((error: unknown) => {
        failures(error);
        return undefined;
      }),
      readRolloutForkRuns(gh, fork.repo, slot),
    ]);
    if (runRead.failures.length > 0) failed = true;

    if (pullRead) {
      const github = facts.github.data ?? { repos: {}, planned: {} };
      facts.github = {
        ...facts.github,
        data: {
          ...github,
          repos: {
            ...github.repos,
            [fork.repo]: {
              ...previous,
              ...pullRead.repo,
              issues: previous?.issues ?? [],
              deployments: previous?.deployments ?? [],
            },
          },
        },
      };
    }

    const oldRuns = facts.runs.data?.[fork.repo];
    if (runRead.sync !== undefined || runRead.main !== undefined) {
      facts.runs = {
        ...facts.runs,
        data: {
          ...facts.runs.data,
          [fork.repo]: {
            ...oldRuns,
            sync: runRead.sync ?? oldRuns?.sync ?? [],
            template: oldRuns?.template ?? [],
            cascade: oldRuns?.cascade ?? [],
            main: runRead.main ?? oldRuns?.main ?? [],
          },
        },
      };
    }

    const syncPrs = pullRead?.repo.prs.filter(
      (pr) => pr.base === "main" && pr.labels.includes("template-sync"),
    );
    const checksEnded =
      pullRead?.repo.prsUnread !== true &&
      syncPrs !== undefined &&
      (syncPrs.length === 0 ||
        syncPrs.every((pr) => pullRead?.checks[pr.number] === true));
    const row: RolloutReadFork = {
      repo: fork.repo,
      readAt:
        pullRead && runRead.failures.length === 0 && runRead.scheduled !== undefined
          ? now.toISOString()
          : null,
      scheduledRun: runState(runRead.scheduled),
      checksEnded: checksEnded === true,
    };
    return row;
  });

  facts.rolloutRead = {
    at: now.toISOString(),
    templateMain,
    forks: Object.fromEntries(rows.map((row) => [row.repo, row])),
  };
  if (failed) {
    cache.budget.deferred = cache.budget.deferred.filter(({ area }) => area !== "rollout");
    cache.budget.deferred.push({ area: "rollout", reason: "rollout read incomplete" });
  }
  return { failed, ...(retryAt ? { retryAt } : {}) };
}
