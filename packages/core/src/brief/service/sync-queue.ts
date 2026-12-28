// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { keptRange, rangeKeyAt, rangePath, titleSha } from "../../collect/upstream.js";
import type { ReadRecord } from "../../evidence/index.js";
import type { SyncRange, SyncRangeRead, UpstreamFact } from "../../facts.js";
import { encodeProject } from "../../forge.js";
import type { LineModel } from "../../model/lines.js";
import type { UpFork } from "../../model/upstream.js";
import type { UpstreamFork, UpstreamMember } from "../../upstream/classify.js";
import type { UpstreamCount } from "@spi-code/contracts";
import { lastReads, queueRead, type SourceRead } from "../../upstream/source-read.js";
import { rangeRead } from "../../upstream/synced.js";
import { covers } from "./request-rows.js";
import type { Done, Requests } from "./requests.js";

const time = (at: string | undefined) => Date.parse(at ?? "");
const sameSha = (left: string, right: string) => left.startsWith(right) || right.startsWith(left);

/** One merged sync PR, newest first, and the commits it brought when its own range was read, or held from an older read. */
export type MergedSync = { done: Done & { at: string } } & (
  | { range: SyncRange; unread?: "held" } | { range?: undefined; unread: "not asked for" | "failed" | "cut" });

/** Each merged sync PR with the range whose whole key it matches; a retained range still serves its own. */
export function mergedSyncs(
  { past }: Requests, line: LineModel, range: SyncRange | undefined, older: readonly SyncRangeRead[] | undefined,
  records: readonly ReadRecord[] | undefined, marker: string | undefined,
): MergedSync[] {
  // The range is asked for after the fork's own branch and compare, so a failure there leaves none.
  const barred = records?.some(({ source, failure }) => source === line.fork.upstream && failure !== undefined);
  const syncs = past.rows
    .filter((done): done is MergedSync["done"] => done.part === "sync" && done.end === "merged" && Number.isFinite(time(done.at)))
    .sort((a, b) => time(b.at) - time(a.at) || b.number - a.number);
  const order = syncs.map((done) => ({ pr: done.fact, at: time(done.at) }));
  return syncs.map((done, at): MergedSync => {
    const key = rangeKeyAt(order, at, (earlier) => covers(past.bound, earlier));
    if (!key) return { done, unread: "not asked for" };
    const { fromSha, toSha } = key;
    const object = rangePath(encodeProject(line.fork.upstream), key);
    const latest = records?.find((read) => read.source === "sync-range" && read.object === object);
    const own = range && latest?.completeness.kind !== "cut" && range.pr === done.number && range.fromSha === fromSha && range.toSha === toSha;
    if (own) return { done, range, ...(rangeRead({ upstream: records }, line.fork.upstream, range) === "read" ? {} : { unread: "held" }) };
    const kept = order[at]?.at === order[at - 1]?.at ? undefined : keptRange(older, line.fork.upstream, key);
    if (kept?.commits) return { done, range: { ...key, commits: kept.commits } };
    const record = latest ?? kept?.read;
    const cut = record?.completeness.kind === "cut";
    const failed = record ? record.failure !== undefined : barred && at === 0 && marker?.toLowerCase().startsWith(toSha);
    return { done, unread: cut ? "cut" : failed ? "failed" : "not asked for" };
  });
}

export type SyncQueue = {
  read: SourceRead;
  /** Its commits in the order the sync takes them, less those a merged sync is proved to hold. */
  members: UpstreamMember[];
  /** How many wait, the open sync PR's included; none proved is "?". */
  behind: UpstreamCount;
  /** The commits the open sync PR holds, when the split is proved. */
  inPr?: UpstreamMember[];
  /** The rest of them; every one when the split is not proved. */
  outside: UpstreamMember[];
  /** Those proved outside a pull request. */
  beyond: UpstreamCount;
};

const UNKNOWN = Object.freeze({ n: 0, atLeast: true });

/** The fork's open sync PR as this sweep proves it: only an unchanged copy of the one the queue was split by is current. */
export function openSync({ pulls, finished }: Requests, line: LineModel, { syncPr }: UpFork): "none" | "current" | "unknown" {
  const open = pulls.rows.filter(({ part }) => part === "sync");
  if (!pulls.read) return "unknown";
  if (!open.length) return pulls.listed && (!syncPr || finished(syncPr.url)) ? "none" : "unknown";
  const copy = line.prs.find(({ pr }) => pr.url === syncPr?.url)?.pr;
  const listed = open.find(({ url }) => url === copy?.url)?.pr;
  return open.length === 1 && listed && copy && listed.title === copy.title && listed.headSha === copy.headSha ? "current" : "unknown";
}

/** A fork's queue as this sweep proves it, split by the open sync PR. */
export function syncQueue(
  fork: UpstreamFork, all: readonly UpstreamMember[], upFork: UpFork, fact: UpstreamFact | undefined, syncs: readonly MergedSync[],
  pull: "none" | "current" | "unknown", records: readonly ReadRecord[] | undefined,
): SyncQueue {
  const { id, read } = fork;
  const base = fact?.synced;
  const newest = syncs[0];
  const merged = newest && titleSha(newest.done.fact);
  const aligned = !merged || !base || sameSha(base, merged);
  // The older syncs' own ranges are the Synced rows' alone.
  const own = syncs.find(({ range }) => range && range === fact?.syncRange);
  const brought = new Set(own?.range?.commits.map(({ sha }) => `commit:${id}:${sha}`));
  const held = all.filter((member) => member.fork === id && member.stage === "queued");
  const members = held.filter((member) => !brought.has(member.id));
  const bounded = aligned || (!!newest.range && newest === own && !!base && sameSha(base, newest.range.fromSha));
  const whole = read.queue === "read" && held.length === upFork.behind;
  const behind = read.queue === "not read" || !bounded || (!whole && !members.length)
    ? UNKNOWN : { n: members.length, atLeast: !whole };
  const holds = upFork.syncPr?.holds;
  const proved = queueRead(lastReads(records), fork.upstream, fact) === "read";
  const split = pull === "current" && proved && aligned && members.length === held.length && holds !== undefined;
  const inPr = split ? members.slice(0, holds) : undefined;
  const outside = inPr ? members.slice(inPr.length) : members;
  const beyond = pull === "none" || inPr ? { n: Math.max(0, behind.n - (inPr?.length ?? 0)), atLeast: behind.atLeast } : UNKNOWN;
  return { read: read.queue, members, behind, ...(inPr ? { inPr } : {}), outside, beyond };
}
