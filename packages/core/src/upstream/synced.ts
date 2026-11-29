// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayLine, TodayMember } from "../brief/lines.js";
import { matchingSyncRange, verifiedLatestSync } from "../collect/upstream.js";
import type { PastPrFact, SyncRange, UpstreamCommit } from "../facts.js";
import { encodeProject } from "../forge.js";
import { cascadeMonitor } from "../model/cascade-monitor.js";
import type { SweepReads } from "../sweep/index.js";
import type { UpstreamSectionResult } from "./cells.js";
import { count, effectOf, forks as forksFigure, gapOf, newestFirst, type UpstreamInput, type UpstreamMember } from "./classify.js";
import type { UpstreamCell, UpstreamFigure, UpstreamGap, UpstreamGroup, UpstreamPair, UpstreamRow, UpstreamSection } from "./contract.js";
import { type SourceRead, sourceRead } from "./source-read.js";

/** One fork's latest sync of the last 14 days, and what each of its own sources proves. */
interface SyncFork {
  id: string;
  latest?: PastPrFact;
  /** The sync history was not read, or does not reach back 14 days. */
  history?: UpstreamGap;
  range?: SyncRange;
  /** The latest sync's own commits were not read. */
  unreadRange?: UpstreamGap;
  /** What GitHub did not give, which could hide an integration member. */
  github: UpstreamGap[];
  cascadeWaits: boolean;
}

/**
 * A compare between two fixed shas stands from a fork's branch read when that fork was not read
 * again: the sweep drops the compare's own record then and keeps the fact.
 */
function rangeRead(reads: SweepReads, upstream: string, range: SyncRange | undefined): SourceRead {
  if (!range) return "not read";
  const compare = `projects/${encodeProject(upstream)}/repository/compare?from=${range.fromSha}&to=${range.toSha}`;
  const own = reads.upstream?.some((read) => read.source === "sync-range" && read.object === compare);
  return own
    ? sourceRead(reads.upstream, "sync-range", [compare], true)
    : sourceRead(reads.upstream, upstream, ["repository/branches/master"], true);
}

export function syncForks({ context, facts, reads, model, now }: UpstreamInput): SyncFork[] {
  return context.fleet.forks.map(({ id, repo, upstream }): SyncFork => {
    const fact = facts.github.data?.repos[repo];
    const runs = facts.runs.data?.[repo];
    const list = (held: boolean) => sourceRead(reads.github, "github", [repo], held);
    const pulls = list(!!fact && !fact.prsUnread && !fact.issuesUnread);
    const runsRead = sourceRead(reads.runs, repo, ["fork-runs"], !!runs);
    const record = reads.github?.find((read) => read.source === "github" && read.object === repo);
    const past = list(!!fact?.pastPrs);
    const { latest, lowerBound, ...verified } =
      past === "not read"
        ? { lowerBound: true }
        : verifiedLatestSync(fact, record, facts.github.error !== undefined, now);
    const range = latest && matchingSyncRange({ lowerBound, ...verified }, facts.upstream.data?.[id]?.syncRange);
    const read = rangeRead(reads, upstream, range) === "read";
    const history = lowerBound ? gapOf(id, past === "not read" ? "pull requests" : "sync history") : undefined;
    const fork = model.upstream.forks.find(({ service }) => service === id);
    return {
      id,
      ...(latest ? { latest } : {}),
      ...(history ? { history } : {}),
      ...(range && read ? { range } : {}),
      ...(latest && !(range && read) ? { unreadRange: gapOf(id, "sync range") } : {}),
      github: [
        ...(pulls === "read" ? [] : [gapOf(id, "pull requests")]),
        ...(runsRead === "read" ? [] : [gapOf(id, "runs")]),
        ...(history ? [history] : []),
      ],
      cascadeWaits: !!fork && pulls === "read" && runsRead === "read" && !!cascadeMonitor(fork, runs, now),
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
          key: effectOf(commit.title, undefined, undefined).key,
          ...(commit.merge === undefined ? {} : { merge: commit.merge }),
        })),
  );
}

type Held = { line: TodayLine; member: TodayMember };

/** A Today row's Status for one of its members: a grouped row counts each member once. */
const pairsOf = ({ line, member }: Held): UpstreamPair[] =>
  (line.status ?? []).map(({ n, word }) => ({
    count: count(line.members.length > 1 ? 1 : n),
    word,
    section: line.section,
    member: member.id,
  }));

function todayRow([first, ...rest]: [Held, ...Held[]]): UpstreamRow {
  const { line, member } = first;
  const { primary, since, age, deadline } = member;
  return {
    id: member.id,
    ...(rest.length ? { ids: rest.map((held) => held.member.id) } : {}),
    icon: "merge",
    tone: line.section === "blocked" ? "bad" : "warn",
    where: { fork: member.fork },
    what: line.detail ?? (primary?.kind === "pr" ? "Integration PR" : (line.what ?? line.headline)),
    status: [first, ...rest].flatMap(pairsOf).slice(0, 2),
    ...(primary ? { link: { kind: primary.kind, label: primary.label, url: primary.url } } : {}),
    ...(since ? { at: since } : {}),
    ...(age ? { age } : {}),
    ...(deadline ? { deadline } : {}),
  };
}

/** Today's Integration members, one row per fork in the more urgent section; a row holds two pairs. */
function todayRows({ lines, context }: UpstreamInput): UpstreamRow[] {
  const held = lines.flatMap((line) => line.members.map((member): Held => ({ line, member })));
  const urgent = (section: TodayLine["section"]) => held.filter(({ line }) => line.section === section);
  const byFork = new Map<string, Held[]>();
  for (const one of [...urgent("blocked"), ...urgent("waiting")]) {
    const { station, fork } = one.member;
    if (station !== "integration" || !context.fleet.forks.some(({ id }) => id === fork)) continue;
    byFork.set(fork, [...(byFork.get(fork) ?? []), one]);
  }
  return [...byFork.values()].flatMap((all) =>
    all.flatMap((first, at) => {
      const second = all[at + 1];
      return at % 2 ? [] : [todayRow(second ? [first, second] : [first])];
    }),
  );
}

const rowId = (id: string) => `upstream:synced:${id}`;

/** The commits a sync brought, with its merge commits only counted. */
function rangeGroups(fork: string, commits: readonly UpstreamCommit[]): UpstreamGroup[] {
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

function syncRow({ id, latest, history, range, unreadRange }: SyncFork): UpstreamRow[] {
  if (!latest?.mergedAt) return [];
  const parents = range?.commits.some(({ merge }) => merge === undefined) ? [gapOf(id, "commit parents")] : [];
  const gaps = [...(history ? [history] : []), ...(unreadRange ? [unreadRange] : []), ...parents];
  const groups = range ? rangeGroups(id, range.commits) : [];
  const newest = groups[0]?.items[0];
  return [
    {
      id: rowId(id),
      icon: "branch",
      where: { fork: id },
      what: range
        ? { count: count(range.commits.length), word: range.commits.length === 1 ? "commit" : "commits" }
        : "range not read",
      ...(newest ? { detail: newest.title } : {}),
      status: [{ count: count(1, !!history), word: "synced" }],
      ...(gaps.length ? { gaps } : {}),
      link: prLink(latest),
      at: latest.mergedAt,
      ...(groups.length ? { groups } : {}),
    },
  ];
}

/** The forks with no sync in 14 days, or whose syncs were not read, as one row. */
function noSyncRow(id: string, forks: readonly SyncFork[], gaps: UpstreamGap[]): UpstreamRow[] {
  const [first] = forks;
  if (!first) return [];
  return [
    {
      id: rowId(id),
      icon: "branch",
      where: forks.length === 1 ? { fork: first.id } : { figure: forksFigure(forks.length) },
      what: "Upstream sync",
      ...(forks.length > 1 ? { names: forks.map((fork) => fork.id) } : {}),
      status: [{ count: count(0, gaps.length > 0), word: "synced" }],
      ...(gaps.length ? { gaps } : {}),
    },
  ];
}

const AMBER: readonly string[] = Object.freeze(["failing", "to approve"]);
const stops = ({ word, section }: UpstreamPair) => section === "blocked" && !AMBER.includes(word);

/** Stopped, then failing, then to approve, then any other of Today's words. */
function actionFigures(pairs: readonly UpstreamPair[], atLeast: boolean): UpstreamFigure[] {
  const wordOf = (pair: UpstreamPair) => (stops(pair) ? "stopped" : pair.word);
  return [...new Set(["stopped", ...AMBER, ...pairs.map(wordOf)])].flatMap((word) => {
    const n = pairs.filter((pair) => wordOf(pair) === word).reduce((sum, pair) => sum + pair.count.n, 0);
    return n ? [{ count: count(n, atLeast), word }] : [];
  });
}

export function syncedSection(input: UpstreamInput): UpstreamSectionResult {
  const forks = syncForks(input);
  const actions = todayRows(input);
  const acting = new Set(actions.flatMap(({ where }) => ("fork" in where ? [where.fork] : [])));
  const rest = forks.filter(({ id }) => !acting.has(id));
  const unread = rest.filter(({ latest, history }) => !latest && history);
  const none = rest.filter(({ latest, history }) => !latest && !history);
  const historyGaps = (some: readonly SyncFork[]) => some.flatMap(({ history }) => history ?? []);
  const activity = [
    ...rest.flatMap(syncRow).sort((a, b) => newestFirst({ at: a.at ?? "", id: a.id }, { at: b.at ?? "", id: b.id })),
    ...(unread.length > 1 && unread.length === rest.length
      ? noSyncRow("unread", unread, historyGaps(unread))
      : unread.flatMap((fork) => noSyncRow(fork.id, [fork], historyGaps([fork])))),
    ...noSyncRow("none", none, []),
  ];
  const sections = [
    { id: "blocked", label: "Blocked", rows: actions.filter(({ tone }) => tone === "bad") },
    { id: "waiting", label: "To do", rows: actions.filter(({ tone }) => tone === "warn") },
    { id: "history", label: "Activity", window: "14d", rows: activity },
  ] satisfies UpstreamSection[];
  const gaps = [...new Map(forks.flatMap(({ github }) => github).map((gap) => [gap.id, gap])).values()];
  const complete = gaps.length === 0;
  const pairs = actions.flatMap(({ status }) => status);
  const [first, ...others] = actionFigures(pairs, !complete);
  const synced: UpstreamFigure = {
    count: count(forks.filter(({ latest }) => latest).length, historyGaps(forks).length > 0),
    word: "synced",
  };
  const span = { text: "last 14d" };
  const cell: UpstreamCell = first
    ? { tone: pairs.some(stops) ? "bad" : "warn", value: first, sub: others.length ? others : [synced, span], gaps }
    : { tone: "ok", value: synced, sub: [span], gaps };
  const waits = forks.filter(({ id, cascadeWaits }) => cascadeWaits && !acting.has(id));
  return {
    cell,
    complete,
    ...(waits.length ? { notes: [`Waiting for cascade on ${waits.map(({ id }) => id).join(", ")}.`] } : {}),
    fork: {
      ...(actions.length ? {} : { calm: complete ? "clear" : "partial" }),
      sections: sections.filter(({ rows }) => rows.length > 0),
    },
  };
}
