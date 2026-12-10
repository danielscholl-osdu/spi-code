// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";

const gatedFiles = new Set([
  "agents.md",
  "design/spi-code-prd.md",
  "design/spi-code-visual-design.html",
  "design/spi-code-window-layout.html",
  "docs/release-notes-limits.md",
  "docs/sdlc.md",
  "packages/core/readme.md",
]);

/** @param {string} path */
function isDocs(path) {
  const lower = path.toLowerCase();
  return (
    (path.endsWith(".md") || path.startsWith("design/")) &&
    !lower.startsWith(".agents/") &&
    !gatedFiles.has(lower)
  );
}

export const commitSha = /^[0-9a-f]{40}$/u;

/** @param {import("./github-api.mjs").Command} run @param {string} sha */
export function docsOnlyParent(run, sha) {
  assert(commitSha.test(sha));
  const parents = run("git", ["--no-replace-objects", "show", "-s", "--format=%P", sha, "--"]);
  const parent = parents.trim().split(" ")[0];
  if (!parent || !commitSha.test(parent)) return;
  const diff = run("git", [
    "--no-replace-objects",
    "diff",
    "--raw",
    "--no-renames",
    "--no-abbrev",
    "--no-ext-diff",
    "--ignore-submodules=none",
    "-z",
    parent,
    sha,
    "--",
  ]);
  if (!diff) return;
  const entries = diff.split("\0");
  assert(entries.pop() === "" && entries.length % 2 === 0, "Incomplete Git diff.");
  for (let i = 0; i < entries.length; i += 2) {
    const entry = entries[i];
    const path = entries[i + 1];
    // Gitlinks and symlinks can affect paths outside the diff entry.
    if (!entry || !/^:(000000|100644|100755) (000000|100644|100755) /u.test(entry)) return;
    if (!path || path.includes("\uFFFD") || !isDocs(path)) return;
  }
  return parent;
}
