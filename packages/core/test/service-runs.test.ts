// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import { type ServiceRunsFact, serviceRun } from "../src/service-runs.js";
import { sweep1116Facts, sweep1116Model } from "./sweep-1116.js";

const repo = "Azure/osdu-spi-search";
const observedAt = "2026-11-17T01:00:00Z";
const later = "2026-11-17T00:55:00Z";

function fact(history: NonNullable<ServiceRunsFact["history"]>): ServiceRunsFact {
  return {
    history,
    read: { source: "runs", object: repo, observedAt, completeness: { kind: "complete" } },
    jobs: [],
  };
}

test("Q3 raises and clears Sync failed from the dedicated sync read", () => {
  const facts = sweep1116Facts();
  const forkRuns = facts.runs.data?.[repo];
  const github = facts.github.data?.repos[repo];
  const failed = forkRuns?.sync.find(({ conclusion }) => conclusion === "failure");
  if (!failed || !github || !forkRuns)
    throw new Error("Expected search's failed sync and open sync PR");
  github.issues = github.issues.filter(({ labels }) => !labels.includes("sync-failed"));
  forkRuns.sync = [failed];
  const q3 = () => sweep1116Model(facts).queue.items.find(({ id }) => id === "sync-run:search");

  const page = fact({ cut: true, runs: [], failures: [] });
  facts.serviceRuns = { [repo]: page };
  expect(q3()).toMatchObject({ text: "Sync failed", url: failed.url });
  facts.serviceRuns[repo] = { ...page, read: { ...page.read, failure: "unread" } };
  expect(q3()).toMatchObject({ text: "Sync failed", url: failed.url });

  const run = serviceRun.parse({ ...failed, workflowId: 32 });
  facts.serviceRuns[repo] = fact({ cut: true, runs: [], failures: [{ run }] });
  expect(q3()).toMatchObject({ text: "Sync failed", url: failed.url });
  forkRuns.sync = [
    { ...failed, id: failed.id + 1, conclusion: "success", createdAt: later },
    failed,
  ];
  expect(q3()).toBeUndefined();
});
