// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { PAST_PR_PAGE } from "../config.js";
import type { CoreContext } from "../context.js";
import type { ReadRecord } from "../evidence/index.js";
import type { PastPrFact, RepoFact, SyncRange, SyncRangeRead, UpstreamCommit, UpstreamFact } from "../facts.js";
import { upstreamCommit } from "../facts-schema.js";
import { encodeProject, failureOf, type Glab } from "../forge.js";
import { classifyPr } from "../model/attribution.js";
import { branchObject, DEFAULT_BRANCH_OBJECT } from "../upstream/branch.js";
import { errorText, pool } from "../util.js";
import { usedAtSchema } from "./recency.js";

interface RawBranch {
  commit: { id: string; committed_date?: string; created_at?: string; web_url?: string };
}

interface RawProject {
  repository?: { rootRef?: string | null } | null;
}

interface RawCompare {
  commits?: { id: string; title: string; created_at: string; web_url: string; parent_ids?: string[] }[];
  compare_timeout?: boolean;
}

const commitsSchema = z.array(upstreamCommit);
const compareEntrySchema = z.object({ commits: commitsSchema, usedAt: usedAtSchema });
export type UpstreamCompare = z.infer<typeof compareEntrySchema>;
// A bare commit array is the shape saved before recency was tracked; it loads as least recently used.
export const upstreamCompareSchema = z.union([
  compareEntrySchema,
  commitsSchema.transform((commits): UpstreamCompare => ({ commits })),
]);
export type UpstreamCompares = Record<string, UpstreamCompare>;

const SYNC_WINDOW_MS = 14 * 24 * 60 * 60_000;
// One compare's own timeout, so the older ranges end within two of them.
const OLDER_RANGES_MS = 45_000;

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

/** One sync's range among its fork's syncs, newest first; none where its place or its base is not proved. */
export function rangeKeyAt(
  syncs: readonly { pr: Pick<PastPrFact, "number" | "title">; at: number }[], index: number,
  covers: (at: number) => boolean,
): SyncRangeKey | undefined {
  const [own, earlier] = [syncs[index], syncs[index + 1]];
  if (!own || !earlier || own.at === earlier.at || earlier.at === syncs[index + 2]?.at || !covers(earlier.at)) return undefined;
  const [fromSha, toSha] = [titleSha(earlier.pr), titleSha(own.pr)];
  return fromSha && toSha ? { pr: own.pr.number, fromSha, toSha } : undefined;
}

function rangeKey(
  repo: RepoFact, past: readonly PastPrFact[], syncs: readonly MergedSync[],
): SyncRangeKey | undefined {
  const key = rangeKeyAt(syncs, 0, (at) => pastCovers(past, at));
  return key && repo.upstreamSha?.sha.toLowerCase().startsWith(key.toSha) ? key : undefined;
}

const sameKey = (one: SyncRangeKey, other: SyncRangeKey) =>
  one.pr === other.pr && one.fromSha === other.fromSha && one.toSha === other.toSha;

async function readDefaultBranches(
  glab: Glab, forks: readonly Fork[], ctx: CoreContext,
): Promise<{ branches: Record<string, string>; reads: ReadRecord[] }> {
  const branches: Record<string, string> = {};
  const reads: ReadRecord[] = [];
  if (!forks.length) return { branches, reads };
  const fields = forks.map((fork, i) =>
    `p${i}: project(fullPath: ${JSON.stringify(fork.upstream)}) { repository { rootRef } }`);
  let data: Record<string, RawProject | null> = {};
  let failure: unknown;
  try {
    data = await glab.graphql<Record<string, RawProject | null>>(`query { ${fields.join(" ")} }`);
  } catch (error) {
    failure = error;
  }
  forks.forEach((fork, i) => {
    const read: ReadRecord = {
      source: fork.upstream,
      object: DEFAULT_BRANCH_OBJECT,
      observedAt: ctx.clock.now().toISOString(),
      completeness: { kind: "complete" },
    };
    const branch = data[`p${i}`]?.repository?.rootRef;
    if (failure !== undefined || !branch) {
      reads.push({
        ...read,
        failure: failure !== undefined
          ? errorText(failure)
          : `GitLab project has no readable default branch`,
      });
      return;
    }
    branches[fork.upstream] = branch;
    reads.push(read);
  });
  return { branches, reads };
}

function pastProved(repo: RepoFact, read: ReadRecord | undefined, areaFailed: boolean): boolean {
  return !!read && !areaFailed && read.source === "github" && read.object === repo.repo
    && read.failure === undefined && read.retainedFrom === undefined && !read.inferred
    && !(read.completeness.kind === "cut" && read.completeness.reason.startsWith("pastPrs"));
}

/** An absent latest with no lower bound means no sync was merged in the window. */
export function verifiedLatestSync(
  repo: RepoFact | undefined, read: ReadRecord | undefined, areaFailed: boolean, now: Date,
): VerifiedSync {
  const past = repo?.pastPrs;
  if (!repo || !past || !pastProved(repo, read, areaFailed)) return { lowerBound: true };
  const syncs = mergedSyncs(past, now);
  const latest = latestInWindow(syncs, now);
  if (!latest) {
    const hasSyncInWindow = (syncs[0]?.at ?? -Infinity) >= now.getTime() - SYNC_WINDOW_MS;
    return { lowerBound: hasSyncInWindow || !pastCovers(past, now.getTime() - SYNC_WINDOW_MS) };
  }
  if (!pastCovers(past, latest.at)) return { lowerBound: true };
  const key = rangeKey(repo, past, syncs);
  return {
    latest: latest.pr,
    lowerBound: !pastCovers(past, now.getTime() - SYNC_WINDOW_MS),
    ...(key ? { rangeKey: key } : {}),
  };
}

export function matchingSyncRange(verified: VerifiedSync, range: SyncRange | undefined): SyncRange | undefined {
  return verified.rangeKey && range && sameKey(verified.rangeKey, range) ? range : undefined;
}

/** A compare's commits, or how many came before GitLab timed out. */
async function readCompare(glab: Glab, path: string): Promise<UpstreamCommit[] | ReadRecord["completeness"]> {
  const result = await glab.rest<RawCompare>(path);
  if (!Array.isArray(result.commits)) throw new Error("compare response has no commits");
  if (result.compare_timeout) return {
    kind: "cut", reason: "GitLab compare timed out; total is a lower bound",
    read: result.commits.length, total: result.commits.length + 1,
  };
  const commits = commitsSchema.safeParse(result.commits.map((commit) => ({
    sha: commit.id, title: commit.title, at: commit.created_at, url: commit.web_url,
    ...(Array.isArray(commit.parent_ids) ? { merge: commit.parent_ids.length > 1, parents: commit.parent_ids } : {}),
  })));
  if (!commits.success) throw new Error("compare response has a commit without its fields");
  return commits.data;
}

const whole = (commits: readonly UpstreamCommit[] | undefined) => commits?.every(({ parents }) => parents !== undefined) ?? false;
export const rangePath = (project: string, { fromSha, toSha }: SyncRangeKey) =>
  `projects/${project}/repository/compare?from=${fromSha}&to=${toSha}`;
const compareKey = (project: string, { fromSha, toSha }: SyncRangeKey) => `${project}:${fromSha}...${toSha}`;

/** The kept range that is this key's own, read from this project; equal shas need no read. */
export function keptRange(
  kept: readonly SyncRangeRead[] | undefined, upstream: string, key: SyncRangeKey,
): SyncRangeRead | undefined {
  const path = rangePath(encodeProject(upstream), key);
  return kept?.find((range) => sameKey(range, key) && (key.fromSha === key.toSha || range.read?.object === path));
}

type Fork = CoreContext["fleet"]["forks"][number];

export interface OlderRangeInput {
  readonly repos: Record<string, RepoFact>;
  readonly githubReads: readonly ReadRecord[] | undefined;
  readonly githubFailed: boolean;
  readonly compares: Readonly<UpstreamCompares>;
  readonly kept: Readonly<Record<string, readonly SyncRangeRead[]>> | undefined;
  /** Whether a range not read yet may be asked for, given what its last compare left. */
  readonly asks: (fork: Fork, last: ReadRecord | undefined) => boolean;
}

const rangeRecord = (project: string, key: SyncRangeKey, ctx: CoreContext): ReadRecord => ({
  source: "sync-range", object: rangePath(project, key), observedAt: ctx.clock.now().toISOString(),
  completeness: { kind: "complete" },
});

async function askRange(
  glab: Glab, project: string, key: Omit<SyncRangeRead, "commits" | "read">, ctx: CoreContext, last?: ReadRecord,
): Promise<SyncRangeRead> {
  try {
    const result = await readCompare(glab, rangePath(project, key));
    const read = rangeRecord(project, key, ctx);
    return Array.isArray(result) ? { ...key, commits: result, read } : { ...key, read: { ...read, completeness: result } };
  } catch (error) {
    return { ...key, read: { ...rangeRecord(project, key, ctx), failure: failureOf([{ failure: errorText(error) }, last]) ?? "Unknown error" } };
  }
}

/**
 * The range of every sync of the window before the newest. One that was read is kept through the window and never
 * asked for again; one that failed or was cut is kept while the past list still proves its key or is not read.
 */
export async function readOlderRanges(
  glab: Glab, { repos, githubReads, githubFailed, compares, kept, asks }: OlderRangeInput, ctx: CoreContext,
): Promise<Record<string, SyncRangeRead[]>> {
  const ranges: Record<string, SyncRangeRead[]> = {};
  const now = ctx.clock.now();
  const from = now.getTime() - SYNC_WINDOW_MS;
  const until = now.getTime() + OLDER_RANGES_MS;
  await pool(ctx.fleet.forks, 3, async (fork) => {
    const own = (kept?.[fork.id] ?? []).filter(({ mergedAt }) => Date.parse(mergedAt) >= from);
    const repo = repos[fork.repo];
    const past = repo?.pastPrs;
    const record = githubReads?.find(({ source, object }) => source === "github" && object === fork.repo);
    if (!past || !pastProved(repo, record, githubFailed)) {
      if (own.length) ranges[fork.id] = own;
      return;
    }
    const project = encodeProject(fork.upstream);
    const syncs = mergedSyncs(past, now);
    const found: SyncRangeRead[] = [];
    for (const [index, { pr, at }] of syncs.entries()) {
      const key = index > 0 && at >= from && at !== syncs[index - 1]?.at
        ? rangeKeyAt(syncs, index, (before) => pastCovers(past, before)) : undefined;
      if (!key) continue;
      const last = keptRange(own, fork.upstream, key);
      const range = { ...key, mergedAt: pr.mergedAt ?? "" };
      const known = compares[compareKey(project, key)]?.commits;
      if (last?.commits) found.push(last);
      else if (key.fromSha === key.toSha) found.push({ ...range, commits: [] });
      else if (known && whole(known)) found.push({ ...range, commits: known, read: rangeRecord(project, key, ctx) });
      else if (ctx.clock.now().getTime() <= until && asks(fork, last?.read)) found.push(await askRange(glab, project, range, ctx, last?.read));
      else if (last) found.push(last);
    }
    found.push(...own.filter((range) => range.commits && !found.includes(range)));
    if (found.length) ranges[fork.id] = found;
  });
  return ranges;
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
  const defaults = await readDefaultBranches(glab, ctx.fleet.forks, ctx);
  const reads: ReadRecord[] = [...defaults.reads];
  const now = ctx.clock.now();
  const usedAt = now.toISOString();
  await pool(ctx.fleet.forks, 3, async (fork) => {
    const project = encodeProject(fork.upstream);
    const branch = defaults.branches[fork.upstream];
    if (!branch) return;
    let object = branchObject(branch);
    const record = (target = object, source = fork.upstream): ReadRecord => ({
      source, object: target, observedAt: ctx.clock.now().toISOString(),
      completeness: { kind: "complete" },
    });
    async function compare(path: string, key: string, read: () => ReadRecord): Promise<UpstreamCommit[] | undefined> {
      let commits = compares[key]?.commits;
      if (!commits || !whole(commits)) {
        const result = await readCompare(glab, path);
        if (!Array.isArray(result)) {
          reads.push({ ...read(), completeness: result });
          return undefined;
        }
        commits = result;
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
      branch,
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
    const range = latest && rangeKey(repo, past, syncs);
    if (!range) return;
    const path = rangePath(project, range);
    const rangeRead = () => record(path, "sync-range");
    try {
      const commits = range.fromSha === range.toSha ? []
        : await compare(path, compareKey(project, range), rangeRead);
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
