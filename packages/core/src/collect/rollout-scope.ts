// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Facts } from "../facts.js";
import type { SweepInput } from "../sweep/sweeper.js";
import type { CollectorCache } from "../sweep/cache.js";
import type { readRolloutFork } from "./github-read.js";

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
