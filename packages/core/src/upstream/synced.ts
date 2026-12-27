// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { sentenceHeadline } from "../brief/headline.js";
import { matchingSyncRange, verifiedLatestSync } from "../collect/upstream.js";
import type { PastPrFact, SyncRange, UpstreamCommit } from "../facts.js";
import { encodeProject } from "../forge.js";
import { cascadeMonitor } from "../model/cascade-monitor.js";
import type { SweepReads } from "../sweep/index.js";
import type { UpstreamSectionResult } from "./cells.js";
import { count, distinct, forks as forksFigure, gapOf, newestFirst, titleKey, type UpstreamInput, type UpstreamMember } from "./classify.js";
import type { UpstreamCell, UpstreamFigure, UpstreamGap, UpstreamGroup, UpstreamPair, UpstreamRow, UpstreamSection } from "@spi-code/contracts";
import { alsoOf, type Held, heldOf } from "./queued-moves.js";
import { lastReads, missed, type SourceRead, sourceRead } from "./source-read.js";
import { branchObject, upstreamBranch } from "./branch.js";

const SOURCES = Object.freeze(["prs", "issues", "runs", "deployments", "history"] as const);
type Source = (typeof SOURCES)[number];

/** The sources that could raise a figure; a word not here could be raised by any. */
const RAISES: Readonly<Record<string, readonly Source[]>> = Object.freeze({
  stopped: ["prs", "issues", "runs", "history"],
  "didn't start": ["issues", "runs", "history"],
  failing: ["prs"],
  "to approve": ["prs"],
  failed: ["prs", "deployments"],
  synced: ["history"],
});
/** What a Today member rests on. */
const PROOF: Readonly<Record<string, readonly Source[]>> = Object.freeze({
  conflict: ["issues"],
  cascade: ["issues"],
  labels: ["issues"],
  gate2: ["prs"],
  "cascade-missed": ["issues", "runs", "history"],
  "lane-deploy": ["deployments"],
});
const proofOf = ({ member }: Held) => PROOF[member.id.split(":")[0] ?? ""] ?? SOURCES;

/** One fork's latest sync of the last 14 days, what Today says of it, and what each of its own sources proves. */
interface SyncFork {
  id: string;
  latest?: PastPrFact;
  range?: SyncRange;
  /** The latest sync's own commits were not read. */
  unreadRange?: UpstreamGap;
  /** Today's members whose own sources were read; the rest keep only their ids. */
  held: Held[];
  ids: string[];
  kept: boolean;
  unread: Readonly<Record<Source, readonly UpstreamGap[]>>;
  cascadeWaits: boolean;
}

const missing = (forks: readonly SyncFork[], sources: readonly Source[]) =>
  distinct(forks.flatMap(({ unread }) => sources.flatMap((source) => unread[source])));

/**
 * A compare between two fixed shas stands from a fork's branch read when that fork was not read
 * again: the sweep drops the compare's own record then and keeps the fact. Nor does it change when
 * the area is put off.
 */
export function rangeRead(reads: SweepReads, upstream: string, range: SyncRange | undefined): SourceRead {
  if (!range) return "not read";
  const compare = `projects/${encodeProject(upstream)}/repository/compare?from=${range.fromSha}&to=${range.toSha}`;
  const records = lastReads(reads.upstream);
  const own = records?.some((read) => read.source === "sync-range" && read.object === compare);
  return own
    ? sourceRead(records, "sync-range", [compare], true)
    : (() => {
        const branch = upstreamBranch(records, upstream);
        return branch
          ? sourceRead(records, upstream, [branchObject(branch)], true)
          : "not read";
      })();
}

export function syncForks({ facts, reads, model, now, forks, lines }: UpstreamInput): SyncFork[] {
  const services = new Map(model.upstream.forks.map((fork) => [fork.service, fork]));
  const deploys = new Map(model.forkDeployments.map(({ fork, read }) => [fork, read]));
  const terminal = new Set(model.lines.flatMap(({ fork, lane }) => (lane.last ? [fork.id] : [])));
  return forks.map(({ id, repo, upstream, read }): SyncFork => {
    const fact = facts.github.data?.repos[repo];
    const repository = (held: boolean) => sourceRead(reads.github, "github", [repo], held) !== "not read";
    const past = repository(!!fact?.pastPrs);
    // A cut page proves the latest result only when it holds it.
    const page = deploys.get(id) ?? "unread";
    const deployed = repository(page === "capped" ? terminal.has(id) : page === "complete");
    const record = reads.github?.find((one) => one.source === "github" && one.object === repo);
    const { latest, lowerBound, ...verified } = past
      ? verifiedLatestSync(fact, record, facts.github.error !== undefined, now)
      : { lowerBound: true };
    const range = latest && matchingSyncRange({ lowerBound, ...verified }, facts.upstream.data?.[id]?.syncRange);
    const ranged = rangeRead(reads, upstream, range) === "read";
    const proof = { ...read, deployments: deployed ? "read" : "not read", history: past ? "read" : "not read" } as const;
    const today = heldOf(lines, id, ["integration"]);
    const proved = (one: Held) => proofOf(one).every((source) => proof[source] !== "not read");
    const held = today.filter(proved);
    // One failed read of the repository is one gap, whichever of its lists is asked for.
    const whole = read.prs === "not read" && !repository(true) ? "prs" : undefined;
    const gap = (missed: boolean, source: Parameters<typeof gapOf>[1]) => (missed ? [gapOf(id, source)] : []);
    const off = gap(missed(reads.github), "prs");
    const fork = services.get(id);
    return {
      id,
      ...(latest ? { latest } : {}),
      ...(range && ranged ? { range } : {}),
      ...(latest && !(range && ranged) ? { unreadRange: gapOf(id, "range") } : {}),
      held,
      ids: [...new Set(today.flatMap(({ member }) => [member.id, ...member.ids]))],
      kept: held.length < today.length,
      unread: {
        prs: gap(read.prs !== "read", "prs"),
        issues: gap(read.issues !== "read", "issues"),
        runs: gap(read.runs !== "read", "runs"),
        deployments: [...gap(!deployed, whole ?? "deployments"), ...off],
        history: [...gap(lowerBound, whole ?? "history"), ...off],
      },
      cascadeWaits:
        !!fork && !!latest && read.prs === "read" && read.runs === "read" &&
        cascadeMonitor(fork, facts.runs.data?.[repo], now)?.merge.number === latest.number,
    };
  });
}

/** One commit of a read range: titles and parents only, so it has no effect and its key is its title. */
export type SyncedMember = Pick<UpstreamMember, "id" | "fork" | "title" | "at" | "link" | "key" | "merge">;

const prLink = ({ number, url }: PastPrFact): UpstreamMember["link"] => ({ kind: "pr", label: `PR #${number}`, url });
const commitId = (fork: string, { sha }: UpstreamCommit) => `synced:${fork}:${sha}`;

/** Every commit of the ranges read, dated and linked by the sync that brought it. */
export function syncedMembers(forks: readonly SyncFork[]): SyncedMember[] {
  return forks.flatMap(({ id, latest, range }) =>
    !latest?.mergedAt || !range
      ? []
      : range.commits.map((commit) => ({
          id: commitId(id, commit),
          fork: id,
          title: commit.title,
          at: latest.mergedAt as string,
          link: prLink(latest),
          key: titleKey(commit.title),
          ...(commit.merge === undefined ? {} : { merge: commit.merge }),
        })),
  );
}

const rowId = (id: string) => `upstream:synced:${id}`;
const github = (fork: SyncFork) => missing([fork], SOURCES);

/** One pair per Today word in Today's order, Blocked first; a row draws two and, past two, names all on hover. */
function todayStatus(held: readonly Held[]) {
  const words = new Map<string, UpstreamPair>();
  for (const { section, status, headline } of held.map(({ line }) => line)) {
    const word = status?.[0]?.word ?? headline;
    const pair: UpstreamPair = words.get(`${section}:${word}`) ?? { count: count(0), word, section };
    words.set(`${section}:${word}`, { ...pair, count: count(pair.count.n + 1) });
  }
  const pairs = [...words.values()];
  const names = pairs.map(({ count: { n }, word }) => `${n} ${word}`).join(" · ");
  const members = held.map(({ member }) => member.id);
  return { pairs, members, status: pairs.slice(0, 2), ...(pairs.length > 2 ? { split: names } : {}) };
}

/** Today's Integration members, one row per fork in its more urgent section. */
function todayRow(fork: SyncFork): UpstreamRow[] {
  const [lead, ...others] = fork.held;
  if (!lead) return [];
  const { line, member } = lead;
  const { primary, since, age } = member;
  const { status, split, members } = todayStatus(fork.held);
  const gaps = distinct([
    ...fork.held.flatMap((one) => missing([fork], proofOf(one))),
    ...(fork.kept ? github(fork) : []),
  ]);
  const check = line.status?.[0]?.word === "failing" && !member.blockedBy;
  const also = alsoOf(primary, others.flatMap((one) => one.member.primary ?? []));
  const deadline = fork.held
    .flatMap((one) => one.member.deadline ?? [])
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
  return [
    {
      id: member.id,
      ids: [rowId(fork.id), ...fork.ids].filter((id) => id !== member.id),
      icon: "merge",
      tone: line.section === "blocked" ? "bad" : "warn",
      where: { fork: fork.id },
      what: (check ? line.detail : line.detail && sentenceHeadline(line.detail)) ?? (primary?.kind === "pr" ? "Integration PR" : (line.what ?? line.headline)),
      status,
      members,
      ...(split ? { split } : {}),
      ...(gaps.length ? { gaps } : {}),
      ...(primary ? { link: { kind: primary.kind, label: primary.label, url: primary.url } } : {}),
      ...(since ? { at: since } : {}),
      ...(age ? { age } : {}),
      ...(deadline ? { deadline } : {}),
      ...(also.length ? { also } : {}),
    },
  ];
}

/** The commits a sync brought, with its merge commits only counted. */
export function rangeGroups(fork: string, commits: readonly UpstreamCommit[]): UpstreamGroup[] {
  const shown = commits.filter(({ merge }) => merge !== true).sort((a, b) => newestFirst({ ...a, id: a.sha }, { ...b, id: b.sha }));
  const merges = commits.length - shown.length;
  const unread = commits.some(({ merge }) => merge === undefined);
  return [
    ...(shown.length
      ? [
          {
            id: `${rowId(fork)}:commits`,
            label: "Commits between sync targets",
            count: count(shown.length),
            items: shown.map((commit) => ({
              id: commitId(fork, commit),
              link: { kind: "commit" as const, label: commit.sha.slice(0, 7), url: commit.url },
              title: commit.title,
              at: commit.at,
            })),
          },
        ]
      : []),
    ...(merges || unread
      ? [{ id: `${rowId(fork)}:merges`, label: "Merge commits", count: count(merges, unread), items: [] }]
      : []),
  ];
}

function syncRow(fork: SyncFork): UpstreamRow[] {
  const { id, ids, latest, range, unreadRange, kept, unread } = fork;
  if (!latest?.mergedAt) return [];
  const parents = range?.commits.some(({ merge }) => merge === undefined) ? [gapOf(id, "parents")] : [];
  const gaps = distinct([...unread.history, ...(unreadRange ? [unreadRange] : []), ...parents, ...(kept ? github(fork) : [])]);
  const groups = range ? rangeGroups(id, range.commits) : [];
  const newest = groups[0]?.items[0];
  return [
    {
      id: rowId(id),
      ...(ids.length ? { ids } : {}),
      icon: "branch",
      where: { fork: id },
      what: range
        ? { count: count(range.commits.length), word: range.commits.length === 1 ? "commit" : "commits" }
        : "range not read",
      ...(newest ? { detail: newest.title } : {}),
      status: [{ count: count(1, unread.history.length > 0), word: "synced" }],
      ...(gaps.length ? { gaps } : {}),
      link: prLink(latest),
      at: latest.mergedAt,
      ...(groups.length ? { groups } : {}),
    },
  ];
}

/** The forks with no sync in 14 days, or whose syncs were not read, as one row. */
function noSyncRow(id: string, forks: readonly SyncFork[]): UpstreamRow[] {
  const [first] = forks;
  if (!first) return [];
  const gaps = distinct(forks.flatMap((fork) => (fork.kept ? github(fork) : fork.unread.history)));
  const ids = forks.flatMap((fork) => fork.ids);
  return [
    {
      id: rowId(id),
      ...(ids.length ? { ids } : {}),
      icon: "branch",
      where: forks.length === 1 ? { fork: first.id } : { figure: forksFigure(forks.length) },
      what: "Upstream sync",
      ...(forks.length > 1 ? { names: forks.map((fork) => fork.id) } : {}),
      status: [{ count: count(0, forks.some(({ unread }) => unread.history.length > 0)), word: "synced" }],
      ...(gaps.length ? { gaps } : {}),
    },
  ];
}

const AMBER: readonly string[] = Object.freeze(["failing", "to approve"]);
const stops = ({ word, section }: UpstreamPair) => section === "blocked" && !AMBER.includes(word);

/** Stopped, then failing, then to approve, then any other of Today's words. */
function actionFigures(pairs: readonly UpstreamPair[], forks: readonly SyncFork[]): UpstreamFigure[] {
  const wordOf = (pair: UpstreamPair) => (stops(pair) ? "stopped" : pair.word);
  return [...new Set(["stopped", ...AMBER, ...pairs.map(wordOf)])].flatMap((word) => {
    const n = pairs.filter((pair) => wordOf(pair) === word).reduce((sum, pair) => sum + pair.count.n, 0);
    return n ? [{ count: count(n, missing(forks, RAISES[word] ?? SOURCES).length > 0), word }] : [];
  });
}

export function syncedSection(input: UpstreamInput): UpstreamSectionResult {
  const forks = syncForks(input);
  const order = input.lines.flatMap(({ members }) => members.map(({ id }) => id));
  const place = ({ held: [lead] }: SyncFork) => order.indexOf(lead?.member.id ?? "");
  const acting = forks.filter(({ held }) => held.length).sort((a, b) => place(a) - place(b));
  const actions = acting.flatMap(todayRow);
  const rest = forks.filter(({ held }) => !held.length);
  const unread = rest.filter((fork) => !fork.latest && fork.unread.history.length);
  const none = rest.filter((fork) => !fork.latest && !fork.unread.history.length);
  const activity = [
    ...rest.flatMap(syncRow).sort((a, b) => newestFirst({ at: a.at ?? "", id: a.id }, { at: b.at ?? "", id: b.id })),
    ...(unread.length > 1 && unread.length === rest.length
      ? noSyncRow("unread", unread)
      : unread.flatMap((fork) => noSyncRow(fork.id, [fork]))),
    ...noSyncRow("none", none),
  ];
  const sections = [
    { id: "blocked", label: "Blocked", rows: actions.filter(({ tone }) => tone === "bad") },
    { id: "waiting", label: "To do", rows: actions.filter(({ tone }) => tone === "warn") },
    { id: "history", label: "Activity", window: "14d", rows: activity },
  ] satisfies UpstreamSection[];
  const gaps = missing(forks, SOURCES);
  const complete = gaps.length === 0;
  const pairs = forks.flatMap(({ held }) => todayStatus(held).pairs);
  const [first, ...others] = actionFigures(pairs, forks);
  const synced: UpstreamFigure = {
    count: count(forks.filter(({ latest }) => latest).length, missing(forks, RAISES.synced ?? []).length > 0),
    word: "synced",
  };
  const span = { text: "last 14d" };
  const cell: UpstreamCell = first
    ? { tone: pairs.some(stops) ? "bad" : "warn", value: first, sub: others.length ? others : [synced, span], gaps }
    : { tone: "ok", value: synced, sub: [span], gaps };
  const waits = forks.filter(({ held, cascadeWaits }) => cascadeWaits && !held.length);
  return {
    cell,
    complete,
    settled: !missing(forks, ["prs", "issues"]).length,
    pairs,
    ...(waits.length ? { notes: [`Waiting for cascade on ${waits.map(({ id }) => id).join(", ")}.`] } : {}),
    fork: {
      ...(actions.length ? {} : { calm: complete ? "clear" : "partial" }),
      sections: sections.filter(({ rows }) => rows.length > 0),
    },
  };
}
