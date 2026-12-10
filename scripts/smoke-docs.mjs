// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { posix } from "node:path";

const gatedFiles = new Set([
  "agents.md",
  "design/spi-code-prd.md",
  "design/spi-code-service-home.html",
  "design/spi-code-visual-design.html",
  "design/spi-code-window-layout.html",
  "docs/release-notes-limits.md",
  "docs/sdlc.md",
]);

const designExtensions = new Set([".md", ".html", ".pdf", ".png", ".svg", ".jpg", ".webp"]);
const plainModes = new Set(["000000", "100644", "100755"]);

/** @param {string} path */
export function isDocs(path) {
  if (gatedFiles.has(path.toLowerCase())) return false;
  if (path.startsWith("design/")) return designExtensions.has(posix.extname(path));
  return path.endsWith(".md") && (!path.includes("/") || path.startsWith("docs/"));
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
    if (!entry) return;
    const [before, after, , , status] = entry.slice(1).split(" ");
    if (after === "000000" || (status !== "A" && status !== "M")) return;
    if (!before || !after || !plainModes.has(before) || !plainModes.has(after)) return;
    if (status === "M" && before !== after) return;
    if (!path || path.includes("\uFFFD") || !isDocs(path)) return;
  }
  return parent;
}
