// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayLine, TodayMember } from "../brief/lines.js";
import type { RunFact } from "../facts.js";
import type { UpFork } from "../model/upstream.js";
import { syncSplit } from "../model/upstream.js";
import { activityRows } from "./activity.js";
import type { UpstreamSectionResult } from "./cells.js";
import { count, distinct, forks as forksFigure, gapOf, type UpstreamFork, type UpstreamInput, type UpstreamMember } from "./classify.js";
import type { UpstreamCell, UpstreamCount, UpstreamFigure, UpstreamGap, UpstreamPair, UpstreamRow, UpstreamSection } from "./contract.js";
import { queuedGroups, queuedSplit } from "./queued-opened.js";

const rowId = (id: string) => `upstream:queued:${id}`;
const commits = (n: UpstreamCount): UpstreamFigure => ({ count: n, word: n.n === 1 && !n.atLeast ? "commit" : "commits" });

export type Held = { line: TodayLine; member: TodayMember };
type State = "blocked" | "waiting" | "running" | "pr" | "queued" | "current" | "unread";

type Source = "queue" | "prs" | "issues" | "runs" | "judged";

const FORGE = Object.freeze(["prs", "issues", "runs"] as const);
/** The sources that could raise a figure; every word not here counts pull requests. */
const RAISES: Readonly<Record<string, readonly Source[]>> = Object.freeze({
  stopped: FORGE,
  "to rule": ["queue", "judged"],
  "to upgrade": ["queue", "judged", "prs"],
  running: ["runs"],
  behind: ["queue"],
});

/** A fork's queue, what Today says of it, and each of its own sources that was not read. */
interface Queue {
  id: string;
  up: UpFork;
  read: UpstreamFork["read"];
  /** Today's members whose own source was read; the rest keep only their ids. */
  held: Held[];
  ids: string[];
  run?: RunFact | undefined;
  members: UpstreamMember[];
  /** Absent when the queue was not read: a retained one is outside every count. */
  behind?: UpstreamCount;
  unread: Readonly<Record<Source, readonly UpstreamGap[]>>;
  gaps: UpstreamGap[];
}

const missing = ({ unread }: Queue, sources: readonly Source[]) => sources.flatMap((source) => unread[source]);

const STATIONS = Object.freeze(["upstream", "sync"] as const);

/** Today's members of one fork at these stations, Blocked first; a port is never one. */
export const heldOf = (
  lines: readonly TodayLine[],
  fork: string,
  stations: readonly TodayMember["station"][],
): Held[] =>
  (["blocked", "waiting"] as const).flatMap((section) =>
    lines
      .filter((line) => line.section === section)
      .flatMap((line) =>
        line.members
          .filter((member) => member.fork === fork && stations.includes(member.station) && !member.id.startsWith("port:"))
          .map((member) => ({ line, member })),
      ),
  );

/** A row's further pills: each link once, and not the row's own. */
export const alsoOf = <T extends { url: string }>(own: T | undefined, links: readonly T[]) =>
  links.filter(({ url }, at, all) => url !== own?.url && all.findIndex((link) => link.url === url) === at);
const PROOF: Readonly<Record<string, "issues" | "runs" | "prs">> = Object.freeze({ halt: "issues", "sync-run": "runs", gate1: "prs" });

/** Whether the source a Today member rests on was read, whole or cut; a prediction rests on the diffs that say it. */
function proved({ line, member }: Held, { id, read }: UpstreamFork, members: readonly UpstreamMember[], input: UpstreamInput) {
  const source = PROOF[member.id.split(":")[0] ?? ""];
  if (source) return read[source] !== "not read";
  if (read.queue === "not read" || read.filter === "not read") return false;
  const word = line.status?.[0]?.word;
  const verdicts = input.model.radar?.services[id]?.certain.filter(({ bucket }) => bucket === (word === "to rule" ? "Halt" : "Toolchain"));
  const urls = verdicts?.map(({ commit }) => commit?.url) ?? [];
  const own = members.filter(({ effect, link }) => effect === word || urls.includes(link.url));
  return !own.length || own.some(({ diff }) => diff !== "not read");
}

function queueOf(fork: UpstreamFork, up: UpFork, input: UpstreamInput): Queue {
  const { id, read } = fork;
  const members = input.members.filter(
    (member) => member.fork === id && member.stage === "queued" && member.read,
  );
  const today = heldOf(input.lines, id, STATIONS);
  const gap = (missed: boolean, source: Parameters<typeof gapOf>[1]) => (missed ? [gapOf(id, source)] : []);
  const unread = {
    queue: gap(read.queue !== "read", "queue"),
    prs: gap(read.prs !== "read", "prs"),
    issues: gap(read.issues !== "read", "issues"),
    runs: gap(read.runs !== "read", "runs"),
    judged: [
      ...gap(members.length > 0 && read.filter !== "read", "filter"),
      ...gap(members.some(({ diff }) => diff !== "read"), "commitDiffs"),
    ],
  };
  const parents = gap(members.some(({ merge }) => merge === undefined), "parents");
  return {
    id,
    up,
    read,
    held: today.filter((one) => proved(one, fork, members, input)),
    ids: [...new Set(today.flatMap(({ member }) => [member.id, ...member.ids]))],
    run: input.facts.runs.data?.[up.repo]?.sync.find(({ status }) => status !== "completed"),
    members,
    ...(read.queue === "not read" || up.behind === undefined
      ? {}
      : { behind: count(up.behind, read.queue === "partial") }),
    unread,
    gaps: [...Object.values(unread).flat(), ...parents],
  };
}

function stateOf(queue: Queue): State {
  const { up, read, held, run, behind } = queue;
  if (held.length) return held[0]?.line.section === "blocked" ? "blocked" : "waiting";
  const past = (read.prs !== "not read" && (up.syncPr || up.toMain)) || (read.issues !== "not read" && up.stop);
  if (run && read.runs !== "not read" && !past) return "running";
  if (up.halt?.open && read.issues !== "not read") return "blocked";
  if (up.syncPr && read.prs !== "not read") return "pr";
  if (!behind || (behind.n === 0 && behind.atLeast)) return "unread";
  if (up.phase === "halted" && !up.halt?.open && !missing(queue, ["queue", "judged"]).length) return "waiting";
  if (behind.n > 0) return "queued";
  return missing(queue, FORGE).length ? "queued" : "current";
}

/** One pair per Today word in Today's order, Blocked first; a row draws two and, past two, names all on hover. */
export function todayStatus(held: readonly Held[]) {
  const words = new Map<string, UpstreamPair>();
  for (const { line: { section, status, headline, members }, member } of held) {
    const said = status?.length ? status : [{ n: 1, word: headline }];
    for (const { n, word } of members.length > 1 ? [{ n: 1, word: said[0]?.word ?? headline }] : said) {
      const pair: UpstreamPair = words.get(`${section}:${word}`) ?? { count: count(0), word, section, member: member.id };
      words.set(`${section}:${word}`, { ...pair, count: count(pair.count.n + n) });
    }
  }
  const pairs = [...words.values()];
  const names = pairs.map(({ count: { n }, word }) => `${n} ${word}`).join(" · ");
  return { pairs, status: pairs.slice(0, 2), ...(pairs.length > 2 ? { split: names } : {}) };
}

/** What every row of a fork shares: the commits, their split on hover, its marks and what opens. */
function base({ id, up, ids, members, behind, gaps }: Queue, input: UpstreamInput) {
  const groups = queuedGroups(id, members, behind, input);
  const split = behind && behind.n > 0 ? queuedSplit(members, behind, input.now) : undefined;
  return {
    id: rowId(id),
    ids: [`upstream:${id}`, ...ids],
    where: { fork: id },
    what: behind && behind.n > 0 ? commits(behind) : "Upstream sync",
    ...(split ? { split } : {}),
    ...(gaps.length ? { gaps } : {}),
    ...(groups.length ? { groups } : {}),
    ...(up.syncPr ? { also: [prLink(up.syncPr)] } : {}),
  } satisfies Partial<UpstreamRow>;
}

const prLink = ({ number, url }: NonNullable<UpFork["syncPr"]>) =>
  ({ kind: "pr", label: `PR #${number}`, url }) as const;

/** A fork with a Today member keeps that member's id, words of Status, deadline and link. */
function memberRow(queue: Queue, input: UpstreamInput): UpstreamRow | undefined {
  const [lead, ...others] = queue.held;
  if (!lead) return undefined;
  const { line, member } = lead;
  const { up, read, behind } = queue;
  const shared = base(queue, input);
  const { status, split: words } = todayStatus(queue.held);
  const hover = [words, shared.split].filter(Boolean).join("\n");
  const split = syncSplit(up);
  const inPr =
    behind && read.prs !== "not read" && split.pr !== undefined && member.primary?.url !== up.syncPr?.url
      ? `${split.held} in PR #${split.pr}`
      : undefined;
  const detail =
    line.detail ?? [inPr, ...new Set(others.flatMap((held) => held.line.detail ?? []))].filter(Boolean).join(" · ");
  const deadline = queue.held
    .flatMap((held) => held.member.deadline ?? [])
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
  const also = alsoOf(member.primary, [...others.flatMap((held) => held.member.primary ?? []), ...(shared.also ?? [])]);
  const { also: _also, ...rest } = shared;
  return {
    ...rest,
    id: member.id,
    ids: [shared.id, ...shared.ids].filter((id) => id !== member.id),
    icon: member.station === "sync" ? "syncPr" : "upstream",
    tone: line.section === "blocked" ? "bad" : "warn",
    ...(detail ? { detail } : {}),
    status,
    ...(hover ? { split: hover } : {}),
    ...(member.primary ? { link: member.primary } : {}),
    ...(member.since ? { at: member.since } : {}),
    ...(member.age ? { age: member.age } : {}),
    ...(deadline ? { deadline } : {}),
    ...(also.length ? { also } : {}),
  };
}

/** A fork Today says nothing of: core's halt, its run, its sync PR, or how far behind it is. */
function forkRow(queue: Queue, state: State, input: UpstreamInput): UpstreamRow {
  const { up, behind, run, members } = queue;
  const shared = base(queue, input);
  const one = (word: string, section?: "blocked" | "waiting"): UpstreamPair[] => [
    { count: count(1), word, ...(section ? { section } : {}) },
  ];
  const next = input.nextSyncAt ? { at: input.nextSyncAt } : {};
  const { also, ...rest } = shared;
  if (state === "running") {
    return {
      ...rest,
      icon: "upstream",
      tone: "work",
      status: one("running"),
      ...(run ? { link: { kind: "run", label: "Sync Upstream", url: run.url }, at: run.createdAt } : {}),
    };
  }
  if (state === "blocked" || state === "waiting") {
    const entry = up.halt?.entry;
    return {
      ...shared,
      icon: "upstream",
      tone: state === "blocked" ? "bad" : "warn",
      ...(entry ? { detail: `no filter rule for ${entry}` } : {}),
      status: state === "blocked" ? one("halted", "blocked") : one("to rule", "waiting"),
      ...(state === "blocked" ? {} : next),
    };
  }
  if (state === "pr" && up.syncPr) {
    const working = up.syncPr.verdict === "pending";
    return {
      ...rest,
      icon: "syncPr",
      ...(working ? { tone: "work" as const } : {}),
      status: one(up.cells.sync.text),
      link: prLink(up.syncPr),
    };
  }
  const newest = members.filter(({ merge }) => !merge).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  const detail = up.syncBlocked ?? newest?.title;
  const waits = behind && behind.n > 0 && !behind.atLeast && !missing(queue, [...FORGE, "judged"]).length;
  return {
    ...shared,
    icon: "upstream",
    ...(behind && behind.n > 0 && detail ? { detail } : {}),
    status: waits ? one("waiting") : [{ count: behind ?? count(0, true), word: "behind" }],
    ...(up.syncBlocked ? {} : next),
  };
}

/** Forks that share one state share a row. */
function sharedRow(id: string, queues: readonly Queue[], behind: UpstreamCount, input: UpstreamInput): UpstreamRow[] {
  if (!queues.length) return [];
  const gaps = queues.flatMap((queue) => queue.gaps);
  const ids = queues.flatMap((queue) => queue.ids);
  return [
    {
      id: rowId(id),
      ...(ids.length ? { ids } : {}),
      icon: "upstream",
      where: queues.length === 1 && queues[0] ? { fork: queues[0].id } : { figure: forksFigure(queues.length) },
      what: "Upstream sync",
      status: [{ count: behind, word: "behind" }],
      ...(gaps.length ? { gaps } : {}),
      ...(input.nextSyncAt ? { at: input.nextSyncAt } : {}),
    },
  ];
}

const VALUES = Object.freeze(["to rule", "to upgrade", "to review"]);

function cellOf(pairs: readonly UpstreamPair[], queues: readonly Queue[], input: UpstreamInput): Pick<UpstreamSectionResult, "cell" | "unread"> {
  const sum = (match: (pair: UpstreamPair) => boolean) =>
    pairs.filter(match).reduce((n, pair) => n + pair.count.n, 0);
  const blind = queues.filter(({ behind }) => !behind || behind.atLeast);
  const queued = queues.flatMap(({ id, behind }) => (behind && behind.n > 0 ? [{ id, n: behind.n }] : []));
  const total = count(queued.reduce((n, queue) => n + queue.n, 0), blind.length > 0);
  const others = blind.filter(({ id }) => !queued.some((queue) => queue.id === id)).length > 0;
  const gaps = distinct(queues.flatMap(({ unread }) => Object.values(unread).flat()));
  const sync = input.nextSyncAt ? [{ text: "sync", at: input.nextSyncAt }] : [];
  const amounts: UpstreamCell["sub"] = total.n ? [commits(total), forksFigure(queued.length, others)] : sync;
  const say = (n: number, word: string, tone: UpstreamCell["tone"], sub = amounts) => ({
    cell: { ...(tone ? { tone } : {}), value: { count: count(n), word }, sub, gaps },
    unread: queues.some((queue) => missing(queue, RAISES[word] ?? ["prs"]).length > 0),
  });

  const stopped = sum(({ section }) => section === "blocked");
  if (stopped) return say(stopped, "stopped", "bad");
  const waiting = pairs.filter(({ section }) => section === "waiting");
  const word = VALUES.find((value) => waiting.some((pair) => pair.word === value)) ?? waiting[0]?.word;
  if (word) return say(sum((pair) => pair.section === "waiting" && pair.word === word), word, "warn");
  const running = sum((pair) => pair.word === "running");
  if (running) return say(running, "running", "work", total.n ? amounts : [{ count: total, word: "behind" }]);
  return say(total.n, "behind", total.n ? undefined : "ok");
}

/** One row per fork: what is stopped, what needs you, what only waits for the next run, and what the last one did. */
export function queuedSection(input: UpstreamInput): UpstreamSectionResult {
  const ups = new Map(input.model.upstream.forks.map((up) => [up.service, up]));
  const all = input.forks.flatMap((fork) => {
    const up = ups.get(fork.id);
    if (!up) return [];
    const queue = queueOf(fork, up, input);
    return [{ queue, state: stateOf(queue) }];
  });
  const queues = all.map(({ queue }) => queue);
  const at = (state: State) => all.filter((one) => one.state === state).map(({ queue }) => queue);
  const rows = (...states: State[]) =>
    states.flatMap((state) =>
      at(state).map((queue) => ({ queue, row: memberRow(queue, input) ?? forkRow(queue, state, input) })),
    );
  const urgent = (drawn: ReturnType<typeof rows>) => drawn.map(({ row }) => row).sort(urgency);
  const [blocked, waiting] = [rows("blocked"), rows("waiting")];
  const unread = at("unread");
  const none = unread.length > 1 && unread.length === input.forks.length;
  const moving = [
    ...rows("running", "pr", "queued").map(({ row }) => row),
    ...(none ? sharedRow("unread", unread, count(0, true), input) : rows("unread").map(({ row }) => row)),
    ...sharedRow("current", at("current"), count(0), input),
  ];
  const sections: UpstreamSection[] = (
    [
      { id: "blocked", label: "Blocked", rows: urgent(blocked) },
      { id: "waiting", label: "To do", rows: urgent(waiting) },
      { id: "moving", label: "Automation", rows: moving },
      { id: "history", label: "Activity", ...activityRows(input) },
    ] satisfies UpstreamSection[]
  ).filter(({ rows }) => rows.length > 0);
  const whole = (...sources: Source[]) => queues.every((queue) => !missing(queue, sources).length);
  const complete = whole("queue", ...FORGE, "judged");
  const pairs = [
    ...[...blocked, ...waiting].flatMap(({ queue: { held }, row }) => (held.length ? todayStatus(held).pairs : row.status)),
    ...moving.flatMap(({ status }) => status),
  ];
  const acts = sections.some(({ id }) => id === "blocked" || id === "waiting");
  return {
    ...cellOf(pairs, queues, input),
    complete,
    settled: whole(...FORGE),
    known: whole("queue", "prs", "judged"),
    pairs,
    fork: { ...(acts ? {} : { calm: complete ? ("clear" as const) : ("partial" as const) }), sections },
  };
}

const time = (at: string | undefined) => (at === undefined ? Number.MAX_SAFE_INTEGER : Date.parse(at));

/** Earliest deadline first, then longest waiting. */
const urgency = (a: UpstreamRow, b: UpstreamRow) =>
  time(a.deadline?.at) - time(b.deadline?.at) || time(a.at) - time(b.at);
