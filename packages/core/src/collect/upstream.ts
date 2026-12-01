// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { PAST_PR_PAGE } from "../config.js";
import type { CoreContext } from "../context.js";
import type { ReadRecord } from "../evidence/index.js";
import type { PastPrFact, RepoFact, SyncRange, UpstreamCommit, UpstreamFact } from "../facts.js";
import { encodeProject, type Glab } from "../forge.js";
import { classifyPr } from "../model/attribution.js";
import { errorText, pool } from "../util.js";
import { usedAtSchema } from "./recency.js";

interface RawBranch {
  commit: { id: string; committed_date?: string; created_at?: string; web_url?: string };
}

interface RawCompare {
  commits?: { id: string; title: string; created_at: string; web_url: string; parent_ids?: string[] }[];
  compare_timeout?: boolean;
}

const commitsSchema = z.array(z.object({
  sha: z.string(), title: z.string(), at: z.string(), url: z.string(), merge: z.boolean().optional(),
}));
const compareEntrySchema = z.object({ commits: commitsSchema, usedAt: usedAtSchema });
export type UpstreamCompare = z.infer<typeof compareEntrySchema>;
// A bare commit array is the shape saved before recency was tracked; it loads as least recently used.
export const upstreamCompareSchema = z.union([
  compareEntrySchema,
  commitsSchema.transform((commits): UpstreamCompare => ({ commits })),
]);
export type UpstreamCompares = Record<string, UpstreamCompare>;

const SYNC_WINDOW_MS = 14 * 24 * 60 * 60_000;

type MergedSync = { pr: PastPrFact; at: number };
type SyncRangeKey = Omit<SyncRange, "commits">;

interface VerifiedSync {
  latest?: PastPrFact;
  lowerBound: boolean;
  rangeKey?: SyncRangeKey;
}

function mergedSyncs(past: readonly PastPrFact[], now: Date): MergedSync[] {
  return past.flatMap((pr) => {
    const at = Date.parse(pr.mergedAt ?? "");
    return at <= now.getTime() && classifyPr(pr) === "sync" ? [{ pr, at }] : [];
  }).sort((a, b) => b.at - a.at);
}

function pastCovers(past: readonly PastPrFact[], before: number): boolean {
  if (past.length < PAST_PR_PAGE) return true;
  const updates = past.map((pr) => Date.parse(pr.updatedAt ?? ""));
  return Math.min(...updates) < before;
}

function latestInWindow(syncs: readonly MergedSync[], now: Date): MergedSync | undefined {
  const [latest, earlier] = syncs;
  return latest && latest.at >= now.getTime() - SYNC_WINDOW_MS && latest.at !== earlier?.at
    ? latest : undefined;
}

export function titleSha(pr: Pick<PastPrFact, "title">): string | undefined {
  return /\bSync with upstream ([0-9a-f]{7,40})\b/i.exec(pr.title)?.[1]?.toLowerCase();
}

function rangeKey(
  repo: RepoFact, past: readonly PastPrFact[], latest: MergedSync, syncs: readonly MergedSync[],
): SyncRangeKey | undefined {
  const earlier = syncs[1];
  if (!earlier || earlier.at === syncs[2]?.at || !pastCovers(past, earlier.at)) return undefined;
  const toSha = titleSha(latest.pr);
  const fromSha = titleSha(earlier.pr);
  const marker = repo.upstreamSha?.sha.toLowerCase();
  if (!fromSha || !toSha || !marker?.startsWith(toSha)) return undefined;
  return { pr: latest.pr.number, fromSha, toSha };
}

/** An absent latest with no lower bound means no sync was merged in the window. */
export function verifiedLatestSync(
  repo: RepoFact | undefined, read: ReadRecord | undefined, areaFailed: boolean, now: Date,
): VerifiedSync {
  const past = repo?.pastPrs;
  if (!repo || !past || !read || areaFailed || read.source !== "github" || read.object !== repo.repo
    || read.failure !== undefined || read.retainedFrom !== undefined || read.inferred
    || (read.completeness.kind === "cut" && read.completeness.reason.startsWith("pastPrs"))) {
    return { lowerBound: true };
  }
  const syncs = mergedSyncs(past, now);
  const latest = latestInWindow(syncs, now);
  if (!latest) {
    const hasSyncInWindow = (syncs[0]?.at ?? -Infinity) >= now.getTime() - SYNC_WINDOW_MS;
    return { lowerBound: hasSyncInWindow || !pastCovers(past, now.getTime() - SYNC_WINDOW_MS) };
  }
  if (!pastCovers(past, latest.at)) return { lowerBound: true };
  const key = rangeKey(repo, past, latest, syncs);
  return {
    latest: latest.pr,
    lowerBound: !pastCovers(past, now.getTime() - SYNC_WINDOW_MS),
    ...(key ? { rangeKey: key } : {}),
  };
}

export function matchingSyncRange(verified: VerifiedSync, range: SyncRange | undefined): SyncRange | undefined {
  const key = verified.rangeKey;
  return key && range && range.pr === key.pr && range.fromSha === key.fromSha && range.toSha === key.toSha
    ? range : undefined;
}

// A compare between two fixed shas never changes, so only complete reads are kept.
export async function readUpstream(
  glab: Glab,
  repos: Record<string, RepoFact>,
  compares: UpstreamCompares,
  ctx: CoreContext,
  evaluated: Record<string, string | undefined> = {},
): Promise<{ upstream: Record<string, UpstreamFact>; reads: ReadRecord[] }> {
  const upstream: Record<string, UpstreamFact> = {};
  const reads: ReadRecord[] = [];
  const now = ctx.clock.now();
  const usedAt = now.toISOString();
  await pool(ctx.fleet.forks, 3, async (fork) => {
    const project = encodeProject(fork.upstream);
    let object = "repository/branches/master";
    const record = (target = object, source = fork.upstream): ReadRecord => ({
      source, object: target, observedAt: ctx.clock.now().toISOString(),
      completeness: { kind: "complete" },
    });
    async function compare(path: string, key: string, read: () => ReadRecord): Promise<UpstreamCommit[] | undefined> {
      let commits = compares[key]?.commits;
      if (!commits || commits.some((commit) => commit.merge === undefined)) {
        const result = await glab.rest<RawCompare>(path);
        if (!result.commits) throw new Error("compare response has no commits");
        if (result.compare_timeout) {
          reads.push({
            ...read(),
            completeness: {
              kind: "cut", reason: "GitLab compare timed out; total is a lower bound",
              read: result.commits.length, total: result.commits.length + 1,
            },
          });
          return undefined;
        }
        commits = result.commits.map((commit) => ({
          sha: commit.id, title: commit.title, at: commit.created_at, url: commit.web_url,
          ...(Array.isArray(commit.parent_ids) ? { merge: commit.parent_ids.length > 1 } : {}),
        }));
      }
      compares[key] = { commits, usedAt };
      reads.push(read());
      return commits;
    }
    const repo = repos[fork.repo];
    const synced = repo?.upstreamSha?.sha;
    const lastEvaluated = evaluated[fork.repo];
    const fact: UpstreamFact = {
      service: fork.id,
      synced,
      ...(lastEvaluated ? { evaluated: lastEvaluated } : {}),
      commits: [],
    };
    try {
      const branch = await glab.rest<RawBranch>(`projects/${project}/${object}`);
      const headSha = branch.commit.id;
      fact.head = {
        sha: headSha,
        at: branch.commit.committed_date ?? branch.commit.created_at ?? "",
        url: branch.commit.web_url ?? "",
      };
      reads.push(record());
      if ((synced && sameSha(headSha, synced)) || (lastEvaluated && sameSha(headSha, lastEvaluated))) {
        fact.lag = 0;
      } else if (synced) {
        object = `repository/compare?from=${synced}&to=${headSha}`;
        const commits = await compare(`projects/${project}/${object}`, `${synced}...${headSha}`, record);
        if (commits) {
          const evaluatedAt = lastEvaluated
            ? commits.findIndex((commit) => sameSha(commit.sha, lastEvaluated))
            : -1;
          fact.commits = evaluatedAt >= 0 ? commits.slice(evaluatedAt + 1) : commits;
          fact.lag = fact.commits.length;
        }
      }
    } catch (error) {
      reads.push({ ...record(), failure: errorText(error) });
      return;
    }
    upstream[fork.id] = fact;

    const past = repo?.pastPrs;
    if (!repo || !past) return;
    const syncs = mergedSyncs(past, now);
    const latest = latestInWindow(syncs, now);
    const range = latest && rangeKey(repo, past, latest, syncs);
    if (!range) return;
    const { fromSha, toSha } = range;
    const rangePath = `projects/${project}/repository/compare?from=${fromSha}&to=${toSha}`;
    const rangeRead = () => record(rangePath, "sync-range");
    try {
      const commits = fromSha === toSha ? []
        : await compare(rangePath, `${project}:${fromSha}...${toSha}`, rangeRead);
      if (commits) fact.syncRange = { ...range, commits };
    } catch (error) {
      reads.push({ ...rangeRead(), failure: errorText(error) });
    }
  });
  return { upstream, reads };
}

function sameSha(left: string, right: string): boolean {
  return left.startsWith(right) || right.startsWith(left);
}
