// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { command, id, list, object, readObject, string } from "./github-api.mjs";
import { commitSha } from "./smoke-docs.mjs";
import { smokeEvidence } from "./smoke-evidence.mjs";

export { command, id, list, object };

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

/** @typedef {import("./github-api.mjs").Command} Command */
/** @typedef {{version?: string | undefined, ref?: string | undefined, sha?: string | undefined}} ReleaseInput */
/** @typedef {{id: number, tag: string, draft: boolean, prerelease: boolean, target: string}} Release */

/** @param {ReleaseInput} input */
export function releaseInput({ version, ref, sha }) {
  assert(ref === "refs/heads/main", "Dispatch the release workflow on main.");
  assert(
    version && versionPattern.test(version) && version !== "0.0.0",
    "Use a release version greater than 0.0.0 in X.Y.Z form.",
  );
  assert(sha && commitSha.test(sha), "The dispatch did not pin a commit SHA.");
  return { version, sha };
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

/** @param {ReleaseInput} input @param {Command} [run] */
export function preflight(input, run = command) {
  const { version, sha } = releaseInput(input);
  const main = readObject(run, "git/ref/heads/main", "the head of main");
  const commit = object(main.object);
  assert(
    main.ref === "refs/heads/main" && commit.type === "commit" && commit.sha === sha,
    "The dispatch commit must match the head of main.",
  );
  const smoke = smokeEvidence(run, sha);
  assert(
    smoke,
    "No completed Packaged smoke attempt passed the six required jobs, and the tests behind them, for this commit or its verified docs-only history.",
  );
  availableVersion(
    run,
    version,
    releases(run).filter(({ draft }) => !draft),
  );
  return { sha, version, ...smoke };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { sha, version, smokeSha, runId, attempt } = preflight({
      version: process.env.RELEASE_VERSION,
      ref: process.env.GITHUB_REF,
      sha: process.env.GITHUB_SHA,
    });
    assert(process.env.GITHUB_OUTPUT);
    appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\nversion=${version}\n`);
    console.log(
      `Pinned ${sha} for v${version} using Packaged smoke on ${smokeSha} (run ${runId}, attempt ${attempt}).`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Release preflight failed.");
    process.exitCode = 1;
  }
}
