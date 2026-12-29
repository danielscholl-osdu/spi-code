// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ReadRecord } from "../evidence/index.js";
import type { Facts, RolloutReadFork, ScheduledTemplateRunState } from "../facts.js";
import { failureOf, ForgeError, Gh, type GraphqlBudget } from "../forge.js";
import { isTemplateProofCandidate } from "../model/template-proof.js";
import { firesBetween, nextFire, toCrons } from "../model/schedule.js";
import type { SweepInput } from "../sweep/sweeper.js";
import type { CollectorCache } from "../sweep/cache.js";
import { pool } from "../util.js";
import {
  GITHUB_LIST_SOURCE,
  GITHUB_READS_AT_ONCE,
  githubListKey,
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
          slot: null,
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

function replaceRead(
  records: readonly ReadRecord[] | undefined,
  next: ReadRecord,
): ReadRecord[] {
  return [
    ...(records ?? []).filter(
      (record) => record.source !== next.source || record.object !== next.object,
    ),
    next,
  ];
}

function retainedFailure(
  record: ReadRecord,
  previous: ReadRecord | undefined,
  hasData: boolean,
): ReadRecord {
  const retainedFrom = hasData
    ? previous?.retainedFrom ?? (previous?.failure === undefined ? previous?.observedAt : undefined)
    : undefined;
  return { ...record, ...(retainedFrom ? { retainedFrom } : {}) };
}

export function keepRolloutFork(
  facts: Facts, repo: string, read: Awaited<ReturnType<typeof readRolloutFork>>,
): void {
  const github = facts.github.data;
  const previous = github?.repos[repo];
  const lists = github?.lists?.[repo];
  if (!github || !previous || !lists) return;
  const { prsUnread: _oldPrsUnread, ...retained } = previous;
  facts.github = {
    ...facts.github,
    data: {
      ...github,
      repos: {
        ...github.repos,
        [repo]: {
          ...retained, ...read.repo,
          issues: previous.issues ?? [], deployments: previous.deployments ?? [],
        },
      },
      lists: {
        ...github.lists,
        [repo]: { ...lists, pullRequests: read.pullRequests, pastPrs: read.pastPrs },
      },
    },
  };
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
    const unread = (slot: string | null): RolloutReadFork => ({
      repo: fork.repo,
      slot,
      readAt: null,
      scheduledRun: "not read",
      checksEnded: false,
    });
    const github = facts.github.data;
    const previous = github?.repos[fork.repo];
    const previousLists = github?.lists?.[fork.repo];
    const slot = scheduledSlot(previous?.syncCrons, now.getTime());
    if (!github || !previous || !previousLists || slot === undefined) {
      failed = true;
      return unread(null);
    }

    const runRead = await readRolloutForkRuns(gh, fork.repo, slot);
    if (runRead.failures.length > 0) failed = true;
    // Success writes no whole-fork or whole-repository record: this read covers only part of either.
    if (runRead.failures.length > 0) {
      const priorRunRead = input.reads.runs?.find(
        (record) => record.source === fork.repo && record.object === "fork-runs",
      );
      input.reads.runs = replaceRead(input.reads.runs, retainedFailure({
        source: fork.repo,
        object: "fork-runs",
        observedAt: now.toISOString(),
        completeness: { kind: "complete" },
        failure: failureOf(runRead.failures.map((failure) => ({ failure }))) ?? "Unknown error",
      }, priorRunRead, facts.runs.data?.[fork.repo] !== undefined));
    }

    let pullRead: Awaited<ReturnType<typeof readRolloutFork>> | undefined;
    try {
      pullRead = await readRolloutFork(gh, fork.repo, now);
    } catch (error) {
      failures(error);
      const priorPullRead = previousLists.pullRequests.read;
      const listRecord = retainedFailure({
        source: GITHUB_LIST_SOURCE,
        object: githubListKey(fork.repo, "pullRequests"),
        observedAt: now.toISOString(),
        completeness: { kind: "complete" },
        failure: error instanceof Error ? error.message : String(error),
      }, priorPullRead, previousLists.pullRequests.data !== undefined);
      const repoRecord = retainedFailure({
        source: "github",
        object: fork.repo,
        observedAt: now.toISOString(),
        completeness: { kind: "complete" },
        failure: error instanceof Error ? error.message : String(error),
      }, input.reads.github?.find(
        (record) => record.source === "github" && record.object === fork.repo,
      ), true);
      const githubAtWrite = facts.github.data ?? github;
      facts.github = {
        ...facts.github,
        data: {
          ...githubAtWrite,
          lists: {
            ...githubAtWrite.lists,
            [fork.repo]: {
              ...previousLists,
              pullRequests: { ...previousLists.pullRequests, read: listRecord },
            },
          },
        },
      };
      input.reads.github = replaceRead(input.reads.github, repoRecord);
    }

    if (pullRead) keepRolloutFork(facts, fork.repo, pullRead);

    const oldRuns = facts.runs.data?.[fork.repo];
    if (runRead.failures.length === 0 && runRead.sync && runRead.main) {
      facts.runs = {
        ...facts.runs,
        data: {
          ...facts.runs.data,
          [fork.repo]: {
            ...oldRuns,
            sync: runRead.sync.data,
            template: oldRuns?.template ?? [],
            cascade: oldRuns?.cascade ?? [],
            main: runRead.main.data,
            history: {
              sync: runRead.sync.history,
              template: oldRuns?.history?.template ?? { complete: false },
              main: runRead.main.history,
            },
          },
        },
      };
    }

    const syncPrs = pullRead?.repo.prs.filter(isTemplateProofCandidate);
    const checksEnded =
      pullRead?.repo.prsUnread !== true &&
      pullRead?.repo.openPrs === pullRead?.repo.prs.length &&
      syncPrs !== undefined &&
      (syncPrs.length === 0 ||
        syncPrs.every((pr) => pullRead?.checks[pr.number] === true));
    const row: RolloutReadFork = {
      repo: fork.repo,
      slot,
      readAt:
        pullRead && runRead.failures.length === 0 && runRead.scheduled !== undefined
          ? now.toISOString()
          : null,
      scheduledRun: runState(runRead.scheduled?.data),
      checksEnded: checksEnded === true,
    };
    return row;
  });

  facts.rolloutRead = {
    at: now.toISOString(),
    templateMain,
    forks: Object.fromEntries(rows.map((row) => [row.repo, row])),
  };
  cache.budget.deferred = cache.budget.deferred.filter(({ area }) => area !== "rollout");
  if (failed) cache.budget.deferred.push({ area: "rollout", reason: "rollout read incomplete" });
  return { failed, ...(retryAt ? { retryAt } : {}) };
}
