// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { command, id, list, object, string } from "./github-api.mjs";
import { commitSha, docsOnlyParent } from "./smoke-docs.mjs";

/** @typedef {import("./github-api.mjs").Command} Command */

const ruleset = JSON.parse(
  readFileSync(new URL("../.github/rulesets/main.json", import.meta.url), "utf8"),
);
/** @type {string[]} */
const required = ruleset.rules
  .find(/** @param {{type: string}} rule */ (rule) => rule.type === "required_status_checks")
  .parameters.required_status_checks.map(
    /** @param {{context: string}} check */ (check) => check.context,
  );
assert(required.length === 6 && new Set(required).size === 6, "Expected six Packaged smoke jobs.");

const runStatuses = new Set([
  "completed",
  "in_progress",
  "pending",
  "queued",
  "requested",
  "waiting",
]);
const conclusions = new Set([
  null,
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "startup_failure",
  "success",
  "timed_out",
]);
const marker = "smoke inherited from ";
const packagingSteps = new Set([
  "Build unsigned artifacts and smoke the extracted ZIP",
  "Build versioned unsigned artifacts and smoke the extracted ZIP",
]);

/** @param {Record<string, unknown>} row */
function passed(row) {
  const status = string(row.status);
  const conclusion = row.conclusion === null ? null : string(row.conclusion);
  assert(runStatuses.has(status) && conclusions.has(conclusion));
  return status === "completed" && conclusion === "success";
}

/** @param {Record<string, unknown>} row @param {string} name @param {string} sha */
function jobProof(row, name, sha) {
  if (!required.includes(name) || !passed(row)) return;
  assert(Array.isArray(row.steps), "Missing steps for a successful job.");
  let fullSteps = 0;
  /** @type {string[]} */
  const inherited = [];
  for (const value of row.steps) {
    const step = object(value);
    const nameOfStep = string(step.name);
    if (!passed(step)) continue;
    if (nameOfStep.startsWith(marker)) inherited.push(nameOfStep.slice(marker.length));
    if (
      name.startsWith("package / ")
        ? packagingSteps.has(nameOfStep)
        : nameOfStep === `Check (${name.split(" / ").at(-1)} pass)`
    ) {
      fullSteps++;
    }
  }
  if (fullSteps === 1 && inherited.length === 0) return sha;
  const [source] = inherited;
  if (
    fullSteps === 0 &&
    inherited.length === 1 &&
    source &&
    source !== sha &&
    commitSha.test(source)
  ) {
    return source;
  }
}

/** @param {Command} run @param {string} sha */
function smokeAttempt(run, sha) {
  const runs = list(
    run,
    `actions/workflows/packaged-smoke.yml/runs?head_sha=${sha}`,
    "Packaged smoke runs",
    { key: "id", collection: "workflow_runs" },
    (row) => {
      const status = string(row.status);
      assert(row.head_sha === sha && runStatuses.has(status));
      return { runId: id(row.id), latestAttempt: id(row.run_attempt), status };
    },
  );
  /** @type {{runId: number, attempt: number, smokeSha: string} | undefined} */
  let inherited;
  for (const { runId, latestAttempt, status } of runs) {
    if (status !== "completed") continue;
    for (let attempt = latestAttempt; attempt >= 1; attempt--) {
      const jobs = list(
        run,
        `actions/runs/${runId}/attempts/${attempt}/jobs`,
        `jobs for run ${runId} attempt ${attempt}`,
        { key: "id", collection: "jobs" },
        (row) => {
          id(row.id);
          assert(row.run_id === runId && row.head_sha === sha);
          const name = string(row.name);
          return { name, source: jobProof(row, name, sha) };
        },
      );
      if (jobs.filter(({ name }) => name === "classify").length > 1) continue;
      const checks = jobs.filter(({ name }) => name !== "classify");
      const smokeSha = checks[0]?.source;
      if (
        !smokeSha ||
        checks.length !== required.length ||
        !required.every((name) =>
          checks.some((job) => job.name === name && job.source === smokeSha),
        )
      ) {
        continue;
      }
      const proof = { runId, attempt, smokeSha };
      if (smokeSha === sha) return proof;
      inherited ??= proof;
    }
  }
  return inherited;
}

/** @param {Command} run @param {string} sha */
export function smokeEvidence(run, sha) {
  assert(commitSha.test(sha));
  for (;;) {
    const proof = smokeAttempt(run, sha);
    if (!proof || proof.smokeSha === sha) return proof;
    while (sha !== proof.smokeSha) {
      const parent = docsOnlyParent(run, sha);
      if (!parent) return;
      sha = parent;
    }
  }
}

/** @param {string} sha @param {Command} [run] */
export function classify(sha, run = command) {
  try {
    const parent = docsOnlyParent(run, sha);
    return parent ? smokeEvidence(run, parent)?.smokeSha : undefined;
  } catch {
    return undefined;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const source = classify(process.env.GITHUB_SHA ?? "");
  assert(process.env.GITHUB_OUTPUT);
  appendFileSync(process.env.GITHUB_OUTPUT, `source=${source ?? ""}\n`);
}
