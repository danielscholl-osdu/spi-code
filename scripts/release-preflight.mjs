// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

/** @typedef {(file: string, args: string[], timeout?: number) => string} Command */
/** @typedef {{version?: string | undefined, ref?: string | undefined, sha?: string | undefined}} ReleaseInput */
/** @typedef {{id: number, tag: string, draft: boolean, prerelease: boolean, target: string}} Release */

/** @type {Command} */
export function command(file, args, timeout = 120_000) {
  return execFileSync(file, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
  });
}

/** @param {unknown} value */
export function object(value) {
  assert(value !== null && typeof value === "object" && !Array.isArray(value));
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {unknown} value */
export function id(value) {
  assert(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  return value;
}

/** @param {unknown} value */
function string(value) {
  assert(typeof value === "string" && value.length > 0);
  return value;
}

/** @param {ReleaseInput} input */
export function releaseInput({ version, ref, sha }) {
  assert(ref === "refs/heads/main", "Dispatch the release workflow on main.");
  assert(
    version && versionPattern.test(version) && version !== "0.0.0",
    "Use a release version greater than 0.0.0 in X.Y.Z form.",
  );
  assert(sha && /^[0-9a-f]{40}$/u.test(sha), "The dispatch did not pin a commit SHA.");
  return { version, sha };
}

/** @param {Command} run @param {string} endpoint */
function page(run, endpoint) {
  const output = run("gh", ["api", `repos/{owner}/{repo}/${endpoint}`, "--include"]);
  const separator = /\r?\n\r?\n/u.exec(output);
  assert(separator && /^HTTP\/\S+ 200(?:\s|$)/u.test(output));
  const headers = output.slice(0, separator.index);
  const links = new Map();
  for (const header of headers.matchAll(/^link:\s*([^\r\n]+)/gimu)) {
    for (const part of header[1]?.split(",") ?? []) {
      const link = /^\s*<([^>]+)>;\s*rel="(first|prev|next|last)"\s*$/u.exec(part);
      assert(link?.[1] && link[2] && !links.has(link[2]));
      links.set(link[2], id(Number(new URL(link[1]).searchParams.get("page"))));
    }
  }
  const body = /** @type {unknown} */ (
    JSON.parse(output.slice(separator.index + separator[0].length))
  );
  return { body, next: links.get("next"), last: links.get("last") };
}

/** @param {Command} run @param {string} endpoint @param {string} label */
function readObject(run, endpoint, label) {
  try {
    return object(page(run, endpoint).body);
  } catch (cause) {
    throw new Error(`Could not read ${label} from GitHub.`, { cause });
  }
}

/**
 * @template T
 * @param {Command} run
 * @param {string} endpoint
 * @param {string} label
 * @param {{key: string, collection?: string}} shape
 * @param {(row: Record<string, unknown>) => T} parse
 */
export function list(run, endpoint, label, { key, collection }, parse) {
  const limit = 100;
  const joiner = endpoint.includes("?") ? "&" : "?";
  const seen = new Set();
  /** @type {T[]} */
  const rows = [];
  /** @type {number | undefined} */
  let total;
  /** @type {number | undefined} */
  let lastPage;
  try {
    for (let index = 1; ; index++) {
      const { body, next, last } = page(run, `${endpoint}${joiner}per_page=${limit}&page=${index}`);
      const count = collection ? object(body).total_count : undefined;
      if (collection) {
        assert(typeof count === "number" && Number.isSafeInteger(count) && count >= 0);
        assert(total === undefined || total === count);
        total = count;
      }
      const entries = collection ? object(body)[collection] : body;
      assert(Array.isArray(entries) && entries.length <= limit);
      for (const value of entries) {
        const entry = object(value);
        assert(!seen.has(entry[key]));
        seen.add(entry[key]);
        rows.push(parse(entry));
      }
      if (last !== undefined) {
        assert(last >= index && (lastPage === undefined || lastPage === last));
        lastPage = last;
      }
      if (next !== undefined) {
        assert(
          next === index + 1 && entries.length > 0 && (lastPage === undefined || next <= lastPage),
        );
        continue;
      }
      assert(lastPage === undefined || lastPage === index, "Missing next page.");
      if (total === undefined && lastPage === undefined && entries.length === limit) continue;
      assert(total === undefined || rows.length === total, "Incomplete listing.");
      return rows;
    }
  } catch (cause) {
    throw new Error(`Could not read all ${label} from GitHub.`, { cause });
  }
}

/** @param {Command} run */
export function releases(run) {
  return list(run, "releases", "releases", { key: "id" }, (row) => {
    assert(typeof row.draft === "boolean" && typeof row.prerelease === "boolean");
    return {
      id: id(row.id),
      tag: string(row.tag_name),
      draft: row.draft,
      prerelease: row.prerelease,
      target: string(row.target_commitish),
    };
  });
}

/** @param {string} left @param {string} right */
function compareVersions(left, right) {
  const parts = right.split(".").map(BigInt);
  for (const [index, part] of left.split(".").map(BigInt).entries()) {
    const other = parts[index];
    assert(other !== undefined);
    if (part !== other) return part < other ? -1 : 1;
  }
  return 0;
}

/** @param {Command} run @param {string} version @param {Release[]} published */
export function availableVersion(run, version, published) {
  const tags = list(run, "tags", "tags", { key: "name" }, (row) => string(row.name));
  /** @type {string | undefined} */
  let previous;
  for (const { tag } of published) {
    assert(
      tag.startsWith("v") && versionPattern.test(tag.slice(1)),
      `Cannot compare the version of release ${JSON.stringify(tag)}.`,
    );
    assert(
      compareVersions(version, tag.slice(1)) > 0,
      `Choose a version newer than release ${tag}.`,
    );
    if (!previous || compareVersions(tag.slice(1), previous.slice(1)) > 0) previous = tag;
  }
  for (const tag of tags) {
    if (tag.startsWith("v") && versionPattern.test(tag.slice(1))) {
      assert(
        compareVersions(version, tag.slice(1)) > 0,
        `Tag ${tag} already exists at or above ${version}.`,
      );
    }
  }
  return previous;
}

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

/** @param {Command} run @param {string} sha */
function smokeAttempt(run, sha) {
  const runs = list(
    run,
    `actions/workflows/packaged-smoke.yml/runs?head_sha=${sha}`,
    "Packaged smoke runs",
    { key: "id", collection: "workflow_runs" },
    (row) => {
      assert(row.head_sha === sha);
      return { runId: id(row.id), latestAttempt: id(row.run_attempt), status: string(row.status) };
    },
  );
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
          const status = string(row.status);
          const conclusion = row.conclusion === null ? null : string(row.conclusion);
          return {
            name: string(row.name),
            passed: status === "completed" && conclusion === "success",
          };
        },
      );
      if (
        jobs.length === required.length &&
        required.every((name) => jobs.some((job) => job.name === name && job.passed))
      ) {
        return { runId, attempt };
      }
    }
  }
  throw new Error("No completed Packaged smoke attempt for this commit passed all six jobs.");
}

/** @param {ReleaseInput} input @param {Command} [run] */
export function preflight(input, run = command) {
  const { version, sha } = releaseInput(input);
  const main = readObject(run, "git/ref/heads/main", "the head of main");
  const commit = object(main.object);
  assert(
    main.ref === "refs/heads/main" && commit.type === "commit" && commit.sha === sha,
    "The dispatch commit must match the head of main.",
  );
  const smoke = smokeAttempt(run, sha);
  availableVersion(
    run,
    version,
    releases(run).filter(({ draft }) => !draft),
  );
  return { sha, version, ...smoke };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { sha, version, runId, attempt } = preflight({
      version: process.env.RELEASE_VERSION,
      ref: process.env.GITHUB_REF,
      sha: process.env.GITHUB_SHA,
    });
    assert(process.env.GITHUB_OUTPUT);
    appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\nversion=${version}\n`);
    console.log(
      `Pinned ${sha} for v${version} from Packaged smoke run ${runId}, attempt ${attempt}.`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Release preflight failed.");
    process.exitCode = 1;
  }
}
