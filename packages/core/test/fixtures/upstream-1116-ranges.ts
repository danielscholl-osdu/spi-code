// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { SyncRangeRead } from "../../src/facts.js";
import { SWEEP_1116_NOW, sweep1116Context, sweep1116Facts } from "../sweep-1116.js";
import recorded from "./upstream-1116-ranges.json";

const PRS: Readonly<Record<keyof typeof recorded, number>> = Object.freeze({
  "partition:d3c3b222...62df5bab": 225,
  "legal:4038499f...574a93b7": 69,
  "schema:a857439c...55efbf31": 84,
  "file:0aa43080...1c31dcdb": 96,
  "file:3d039737...0aa43080": 88,
  "storage:26d37685...58dbfdec": 58,
  "search:1017707b...4f474136": 56,
});
const SAME = [
  ["partition", 229, "62df5bab"],
  ["entitlements", 126, "a4c8573c"],
  ["search", 52, "1017707b"],
] as const;

/** The 16 Nov sweep's older ranges: the forks' public compares of the same shas, as GitLab's reads. */
export function ranges1116(): Record<string, SyncRangeRead[]> {
  const out: Record<string, SyncRangeRead[]> = {};
  const repos = sweep1116Facts().github.data?.repos;
  const mergedAt = (fork: string, pr: number) => {
    const repo = sweep1116Context.fleet.forks.find(({ id }) => id === fork)?.repo ?? "";
    return repos?.[repo]?.pastPrs?.find(({ number }) => number === pr)?.mergedAt ?? "";
  };
  for (const [id, compare] of Object.entries(recorded)) {
    const [, fork = "", fromSha = "", toSha = ""] = /^(.+):(.+)\.\.\.(.+)$/.exec(id) ?? [];
    const upstream = sweep1116Context.fleet.forks.find((one) => one.id === fork)?.upstream ?? "";
    const object = `projects/${encodeURIComponent(upstream)}/repository/compare?from=${fromSha}&to=${toSha}`;
    const commits = compare.commits.map((commit) => ({
      sha: commit.id,
      title: commit.title,
      at: commit.created_at,
      url: commit.web_url,
      merge: commit.parent_ids.length > 1,
    }));
    const observedAt = SWEEP_1116_NOW.toISOString();
    const read = {
      source: "sync-range",
      object,
      observedAt,
      completeness: { kind: "complete" as const },
    };
    const pr = PRS[id as keyof typeof recorded];
    out[fork] = [
      ...(out[fork] ?? []),
      { pr, mergedAt: mergedAt(fork, pr), fromSha, toSha, commits, read },
    ];
  }
  for (const [fork, pr, sha] of SAME)
    out[fork] = [
      ...(out[fork] ?? []),
      { pr, mergedAt: mergedAt(fork, pr), fromSha: sha, toSha: sha, commits: [] },
    ];
  return out;
}
