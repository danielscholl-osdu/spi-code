// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayLine } from "../brief/lines.js";
import { FILTER_PATH } from "../collect/filters.js";
import type { CoreContext } from "../context.js";
import type { DiffFact, Facts, MrFact } from "../facts.js";
import { parseFilter, type UpstreamFilter } from "../model/filter.js";
import type { Model } from "../model/index.js";
import { diffVerdicts } from "../model/radar.js";
import { newerVersion } from "../model/repos.js";
import type { SweepReads } from "../sweep/index.js";
import { mergeRequestListObject, upstreamBranch } from "./branch.js";
import type { UpstreamCount, UpstreamFigure, UpstreamGap, UpstreamRow } from "@spi-code/contracts";
import { diffRead, openRead, queueRead, runsRead, type SourceRead, sourceRead } from "./source-read.js";

const IDLE_MS = 30 * 24 * 60 * 60 * 1000;

export type Readiness = "draft" | "quiet" | "not read" | "in conflict" | "near merge" | "in review";
/** What the next sync does with a change; "not read" when its diff or the fork's filter was not. */
export type UpstreamEffect = "to rule" | "to upgrade" | "to adapt" | "arrives" | "dropped" | "not read";
export interface UpstreamKey {
  kind: "halt" | "java" | "library" | "enforcer" | "title";
  value: string;
}

/** One open merge request or one queued commit. */
export interface UpstreamMember {
  id: string;
  fork: string;
  stage: "open" | "queued";
  title: string;
  /** When it last changed. */
  at: string;
  link: NonNullable<UpstreamRow["link"]>;
  effect: UpstreamEffect;
  key: UpstreamKey;
  /** Its own list was read, whole or cut; a row held from an earlier sweep is outside every count. */
  read: boolean;
  diff: SourceRead;
  readiness?: Readiness;
  /** A queued merge commit; absent when its parents were not read. */
  merge?: boolean;
}

/** A fork and what each of its own sources proves. */
export interface UpstreamFork {
  id: string;
  repo: string;
  upstream: string;
  read: Readonly<Record<"list" | "filter" | "queue" | "prs" | "issues" | "runs", SourceRead>>;
}

export interface UpstreamSource {
  model: Model;
  facts: Facts;
  reads: SweepReads;
  context: CoreContext;
  now: Date;
  /** Today's rows, whose members keep their id and Status here. */
  lines: readonly TodayLine[];
  nextSyncAt?: string | undefined;
}

export interface UpstreamInput extends UpstreamSource {
  forks: readonly UpstreamFork[];
  members: readonly UpstreamMember[];
}

export const count = (n: number, atLeast = false): UpstreamCount => ({ n, atLeast });

export const forks = (n: number, atLeast = false): UpstreamFigure => ({
  count: count(n, atLeast),
  word: n === 1 && !atLeast ? "fork" : "forks",
});

/** A count as prose: "4", "4+". */
export const counted = ({ n, atLeast }: UpstreamCount) => `${n}${atLeast ? "+" : ""}`;

/** Every gap once, in order. */
export const distinct = (gaps: readonly UpstreamGap[]) => [...new Map(gaps.map((gap) => [gap.id, gap])).values()];

/** Each source's words in a gap, so every place that marks it names it alike. */
const GAP_WORDS = Object.freeze({
  list: "merge requests",
  status: "merge status",
  mrDiffs: "merge request diffs",
  filter: "filter",
  queue: "upstream queue",
  commitDiffs: "commit diffs",
  parents: "commit parents",
  prs: "pull requests",
  issues: "issues",
  runs: "runs",
  deployments: "deployments",
  history: "sync history",
  range: "sync range",
});

export const gapOf = (fork: string, source: keyof typeof GAP_WORDS): UpstreamGap => ({
  id: `upstream:${fork}:${GAP_WORDS[source].replace(/ /g, "-")}`,
  text: `${fork}'s ${GAP_WORDS[source]}`,
});

/** What of a fork was not read, for a line that already names the fork: "upstream queue, runs". */
export const unreadOf = (fork: string, gaps: readonly UpstreamGap[]) =>
  [...new Set(gaps.map(({ text }) => text.replace(`${fork}'s `, "")))].join(", ");

export const newestFirst = (a: { at: string; id: string }, b: { at: string; id: string }) =>
  Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id);

const UNREAD_STATUS: ReadonlySet<string> = new Set(["unchecked", "checking", "preparing"]);

/** GitLab's own merge status in one word, the first that applies; a status it does not name is in review. */
export function readinessOf(mr: MrFact, now: Date): Readiness {
  if (mr.draft) return "draft";
  if (now.getTime() - Date.parse(mr.updatedAt) > IDLE_MS) return "quiet";
  if (!mr.mergeStatus || UNREAD_STATUS.has(mr.mergeStatus)) return "not read";
  if (mr.hasConflicts || mr.mergeStatus === "conflict" || mr.mergeStatus === "need_rebase") return "in conflict";
  return mr.mergeStatus === "mergeable" ? "near merge" : "in review";
}

/** A draft's title without the marks that only say so: "Draft: Draft: Title", "[DRAFT] Title". */
export const undrafted = (title: string) =>
  title.replace(/^(?:\s*(?:draft:|\[draft\]))+\s*/i, "") || title;

export const titleKey = (title: string): UpstreamKey => ({
  kind: "title",
  value: undrafted(title).trim().replace(/\s+/g, " ").toLowerCase(),
});

const highest = (values: readonly string[], newer: (a: string, b: string) => boolean) =>
  values.reduce<string | undefined>((best, value) => (best && !newer(value, best) ? best : value), undefined);

const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });

/** A final release is newer than its own pre-releases, and older than the next release's. */
function newerLibrary(a: string, b: string): boolean {
  const parts = (value: string) => /^os-core-common v?(\d+(?:\.\d+)*)?(.*)$/.exec(value)?.slice(1) ?? [];
  const [releaseA = "", preA = ""] = parts(a);
  const [releaseB = "", preB = ""] = parts(b);
  const release = natural(releaseA, releaseB);
  if (release !== 0) return release > 0;
  return preA && preB ? natural(preA, preB) > 0 : preA === "" && preB !== "";
}

function toolchainKey(values: readonly string[]): UpstreamKey | undefined {
  const java = highest(values.filter((value) => /^Java \d+$/.test(value)), newerVersion);
  if (java) return { kind: "java", value: java };
  const libraries = [...new Set(values.filter((value) => value.startsWith("os-core-common ")))];
  const releases = libraries.filter((value) => !/SNAPSHOT/i.test(value));
  const library = highest(releases, newerLibrary) ?? (libraries.length === 1 ? libraries[0] : undefined);
  if (library) return { kind: "library", value: library };
  const enforcer = values.find((value) => value === "Java enforcer rule");
  return enforcer ? { kind: "enforcer", value: enforcer } : undefined;
}

/** A change's effect and its one key: halt entry, Java, os-core-common, enforcer rule, then title. */
export function effectOf(
  title: string,
  diff: Pick<DiffFact, "paths" | "hunks" | "cut"> | undefined,
  filter: UpstreamFilter | undefined,
): Pick<UpstreamMember, "effect" | "key"> {
  if (!filter || !diff?.paths || diff.cut) return { effect: "not read", key: titleKey(title) };
  const verdicts = diffVerdicts(filter, diff);
  const has = (bucket: (typeof verdicts)[number]["bucket"]) => verdicts.some((verdict) => verdict.bucket === bucket);
  const halt = verdicts.flatMap(({ bucket, entry }) => (bucket === "Halt" && entry ? [entry] : [])).sort()[0];
  const effect = has("Halt")
    ? "to rule"
    : has("Toolchain")
      ? "to upgrade"
      : has("Interface")
        ? "to adapt"
        : verdicts.length > 0 && verdicts.every(({ bucket }) => bucket === "Port" || bucket === "Filtered")
          ? "dropped"
          : "arrives";
  const key = halt
    ? ({ kind: "halt", value: halt } as const)
    : toolchainKey(verdicts.flatMap(({ value }) => (value ? [value] : [])));
  return { effect, key: key ?? titleKey(title) };
}

/** The first item of each key. */
function once<T>(items: readonly T[], key: (item: T) => string | number): T[] {
  const seen = new Set<string | number>();
  return items.filter((item) => !seen.has(key(item)) && seen.add(key(item)));
}

type Fork = CoreContext["fleet"]["forks"][number];
const diffObject = (sha: string) => `repository/commits/${sha}/diff`;

/** How the sources that decide a fork's next sync were read. */
function syncReads(facts: Facts, reads: SweepReads, { id, repo, upstream }: Fork) {
  const lists = facts.github.data?.lists?.[repo];
  const github = facts.github.data?.repos[repo];
  return {
    filter: sourceRead(reads.radar, repo, [FILTER_PATH], !!facts.radar.data?.filters[id]),
    queue: queueRead(reads.upstream, upstream, facts.upstream.data?.[id]),
    prs: openRead(reads.github, "pullRequests", repo, github, lists?.pullRequests),
    issues: openRead(reads.github, "issues", repo, github, lists?.issues),
    runs: runsRead(reads.runs, repo, !!facts.runs.data?.[repo]),
  };
}

/**
 * Whether the sources Sync Upstream decides from were each read whole, and whether what it does
 * with every queued commit was.
 */
export function nextSyncReads(facts: Facts, reads: SweepReads = {}, fork: Fork): { read: boolean; judged: boolean } {
  // An area put off or failed whole says so in its own record, beside the older records it kept.
  const missed = (area: "upstream" | "github" | "runs" | "radar") =>
    reads[area]?.some(({ source, object, failure }) => source === area && object === area && failure !== undefined);
  const read = !missed("upstream") && !missed("github") && !missed("runs");
  const judged = !missed("radar");
  const records = [...(reads.upstream ?? []), ...(reads.github ?? []), ...(reads.runs ?? [])];
  // A sweep saved before sources kept their own records holds none, or one good read for a whole area: take it at its word.
  if (!records.length || records.some(({ source, object, failure }) => source === object && failure === undefined))
    return { read, judged };
  const { filter, ...sources } = syncReads(facts, reads, fork);
  const diffs = new Map(facts.radar.data?.services[fork.id]?.queued.map((commit) => [commit.sha, commit]));
  return {
    // A failed read of the repository keeps its older rows, even beside a list that was read.
    read: read && sourceRead(reads.github, "github", [fork.repo], true) !== "not read" &&
      Object.values(sources).every((read) => read === "read"),
    judged: judged && filter === "read" && (facts.upstream.data?.[fork.id]?.commits ?? []).every(
      ({ sha }) => diffRead(reads.radar, fork.upstream, diffObject(sha), diffs.get(sha)) === "read",
    ),
  };
}

/** Every open merge request and queued commit once, in one stage, with what was read for each fork. */
export function classifyUpstream(source: UpstreamSource): UpstreamInput {
  const { facts, reads, context } = source;
  const members: UpstreamMember[] = [];
  const forks = context.fleet.forks.map((fork): UpstreamFork => {
    const { id, repo, upstream } = fork;
    const radar = facts.radar.data?.services[id];
    const file = facts.radar.data?.filters[id];
    const queue = facts.upstream.data?.[id];
    const branch = upstreamBranch(
      [...(reads.upstream ?? []), ...(reads.radar ?? [])],
      upstream,
      queue?.branch,
    );
    const read = {
      list: sourceRead(reads.radar, upstream, [mergeRequestListObject(branch)], !!radar && !!branch),
      ...syncReads(facts, reads, fork),
    };
    const filter = read.filter === "read" && file ? parseFilter(file.text) : undefined;
    const judged = (title: string, object: string, fact: Pick<DiffFact, "paths" | "hunks" | "cut"> | undefined) => {
      const diff = diffRead(reads.radar, upstream, object, fact);
      return { diff, ...effectOf(title, diff === "read" ? fact : undefined, filter) };
    };
    const mrs = [...(radar?.mrs ?? [])].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    for (const mr of once(mrs, ({ iid }) => iid)) {
      members.push({
        id: `mr:${upstream}!${mr.iid}`,
        fork: id,
        stage: "open",
        title: mr.title,
        at: mr.updatedAt,
        link: { kind: "mr", label: `MR !${mr.iid}`, url: mr.url },
        read: read.list !== "not read",
        readiness: readinessOf(mr, source.now),
        ...judged(mr.title, `merge_requests/${mr.iid}/diffs`, mr),
      });
    }
    const diffs = new Map(radar?.queued.map((commit) => [commit.sha, commit]));
    for (const commit of once(queue?.commits ?? [], ({ sha }) => sha)) {
      members.push({
        id: `commit:${id}:${commit.sha}`,
        fork: id,
        stage: "queued",
        title: commit.title,
        at: commit.at,
        link: { kind: "commit", label: commit.sha.slice(0, 7), url: commit.url },
        read: read.queue !== "not read",
        ...(commit.merge === undefined ? {} : { merge: commit.merge }),
        ...judged(commit.title, diffObject(commit.sha), diffs.get(commit.sha)),
      });
    }
    return { id, repo, upstream, read };
  });
  return { ...source, forks, members };
}
