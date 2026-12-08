// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";

const groups = [
  ["feat", "New features"],
  ["fix", "Fixes"],
  ["perf", "Performance"],
];

const subjectMarkup =
  /((?:(?:https?:\/\/|www\.)[^\s`\\<>()[\]]+|[\w.+-]+@[\w.-]+\.[a-z]+|@[\w-]+(?:\/[\w-]+)?|(?:[\w.-]+\/[\w.-]+)?#\d+)+)|[&\\`*_~[\]<>]/giu;

/**
 * @param {string} subjects
 * @param {{previous?: string | undefined, signed: boolean, limits: string, installUrl: string}} options
 */
export function releaseNotes(subjects, { previous, signed, limits, installUrl }) {
  const sections = [];
  if (!previous) sections.push("This is the first release of SPI Code.");
  if (!signed) {
    sections.push(
      "### Unsigned pre-release\n\nThe macOS app lacks verified Developer ID signing and notarization. Install this pre-release manually.",
    );
  }
  for (const [kind, title] of groups) {
    const bullets = subjects.split(/\r?\n/u).flatMap((subject) => {
      const match = /^(feat|fix|perf)(?:\([\w./-]+\))?!?: +(.+)$/u.exec(subject);
      if (!match || match[1] !== kind || !match[2]) return [];
      const text = match[2].replaceAll(subjectMarkup, (token, reference) =>
        reference ? `\`${token}\`` : `\\${token}`,
      );
      return [`- ${text}`];
    });
    if (bullets.length) sections.push(`### ${title}\n\n${bullets.join("\n")}`);
  }
  const separator = limits.endsWith("\n") ? "\n" : "\n\n";
  return `${[...sections, limits].join("\n\n")}${separator}[Installation instructions](${installUrl})\n`;
}

/** @param {Parameters<typeof releaseNotes>[1]["previous"]} previous @param {string} sha @param {boolean} signed @param {string} installUrl @param {import("./release-preflight.mjs").Command} run */
export function notesFromHistory(previous, sha, signed, installUrl, run) {
  const range = previous ? `refs/tags/${previous}..${sha}` : sha;
  if (previous) run("git", ["merge-base", "--is-ancestor", `refs/tags/${previous}`, sha]);
  const subjects = run("git", ["log", "--format=%s", range, "--"]);
  const limits = readFileSync(new URL("../docs/release-notes-limits.md", import.meta.url), "utf8");
  return releaseNotes(subjects, { previous, signed, limits, installUrl });
}
