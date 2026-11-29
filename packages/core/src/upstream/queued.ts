// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayLine, TodayMember } from "../brief/lines.js";
import type { UpFork } from "../model/upstream.js";
import { syncSplit } from "../model/upstream.js";
import { activityRows } from "./activity.js";
import type { UpstreamSectionResult } from "./cells.js";
import { count, distinct, forks as forksFigure, gapOf, type UpstreamFork, type UpstreamInput, type UpstreamMember } from "./classify.js";
import type { UpstreamCell, UpstreamCount, UpstreamFigure, UpstreamGap, UpstreamPair, UpstreamRow, UpstreamSection } from "./contract.js";
import { queuedGroups, queuedSplit } from "./queued-opened.js";

const rowId = (id: string) => `upstream:queued:${id}`;
const commits = (n: UpstreamCount): UpstreamFigure => ({ count: n, word: n.n === 1 && !n.atLeast ? "commit" : "commits" });

type Held = { line: TodayLine; member: TodayMember };
type State = "blocked" | "waiting" | "running" | "pr" | "queued" | "current" | "unread";

/** A fork's queue, what Today says of it, and each of its own sources that was not read. */
interface Queue {
  id: string;
  up: UpFork;
  held: Held[];
  members: UpstreamMember[];
  /** Absent when the queue was not read: a retained one is outside every count. */
  behind?: UpstreamCount;
  forge: UpstreamGap[];
  judged: UpstreamGap[];
  gaps: UpstreamGap[];
  queueGap: UpstreamGap[];
}

const STATIONS: ReadonlySet<TodayMember["station"]> = new Set(["upstream", "sync"]);
const isPort = ({ id }: TodayMember) => id.startsWith("port:");

function queueOf(fork: UpstreamFork, up: UpFork, input: UpstreamInput): Queue {
  const { id, read } = fork;
  const members = input.members.filter(
    (member) => member.fork === id && member.stage === "queued" && member.read,
  );
  const held = (["blocked", "waiting"] as const).flatMap((section) =>
    input.lines
      .filter((line) => line.section === section)
      .flatMap((line) =>
        line.members
          .filter((member) => member.fork === id && STATIONS.has(member.station) && !isPort(member))
          .map((member) => ({ line, member })),
      ),
  );
  const queueGap = read.queue === "read" ? [] : [gapOf(id, "upstream queue")];
  const forge = [
    ...(read.prs === "read" ? [] : [gapOf(id, "pull requests")]),
    ...(read.issues === "read" ? [] : [gapOf(id, "issues")]),
    ...(read.runs === "read" ? [] : [gapOf(id, "runs")]),
  ];
  const judged = [
    ...(members.length && read.filter !== "read" ? [gapOf(id, "filter")] : []),
    ...(members.some(({ diff }) => diff !== "read") ? [gapOf(id, "commit diffs")] : []),
  ];
  const parents = members.some(({ merge }) => merge === undefined) ? [gapOf(id, "commit parents")] : [];
  return {
    id,
    up,
    held,
    members,
    ...(read.queue === "not read" || up.behind === undefined
      ? {}
      : { behind: count(up.behind, read.queue === "partial") }),
    forge,
    judged,
    queueGap,
    gaps: [...queueGap, ...forge, ...judged, ...parents],
  };
}

function stateOf({ up, held, behind, forge, judged, queueGap }: Queue, { read }: UpstreamFork): State {
  if (held.length) return held[0]?.line.section === "blocked" ? "blocked" : "waiting";
  if (up.phase === "preparing" && read.runs !== "not read") return "running";
  if (up.halt?.open && read.issues !== "not read") return "blocked";
  if (up.syncPr && read.prs !== "not read") return "pr";
  if (!behind || (behind.n === 0 && behind.atLeast)) return "unread";
  if (up.phase === "halted" && !up.halt?.open && !judged.length && !queueGap.length) return "waiting";
  if (behind.n > 0) return "queued";
  return forge.length ? "queued" : "current";
}

/** One pair per Today word, the most urgent first; past two, the rest share Today's own word for the section. */
function statusOf(held: readonly Held[]): UpstreamPair[] {
  const words = new Map<string, UpstreamPair>();
  for (const { line: { section, status }, member } of held) {
    const word = status?.[0]?.word ?? (section === "blocked" ? "blocked" : "to do");
    const pair = words.get(`${section}:${word}`) ?? { count: count(0), word, section, member: member.id };
    words.set(`${section}:${word}`, { ...pair, count: count(pair.count.n + 1) });
  }
  const pairs = [...words.values()];
  const [first, second, ...rest] = pairs;
  if (!first || !second || !rest.length) return pairs;
  const n = [second, ...rest].reduce((sum, pair) => sum + pair.count.n, 0);
  return [first, { ...second, count: count(n), word: second.section === "blocked" ? "blocked" : "to do" }];
}

/** What every row of a fork shares: the commits, their split on hover, its marks and what opens. */
function base({ id, up, members, behind, gaps }: Queue, input: UpstreamInput) {
  const groups = queuedGroups(id, members, behind, input.model.radar?.services[id]?.certain ?? [], input.forks);
  const split = behind && behind.n > 0 ? queuedSplit(members, behind, input.now) : undefined;
  return {
    id: rowId(id),
    ids: [`upstream:${id}`],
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
  const { up, behind } = queue;
  const shared = base(queue, input);
  const split = syncSplit(up);
  const inPr =
    behind && split.pr !== undefined && member.primary?.url !== up.syncPr?.url
      ? `${split.held} in PR #${split.pr}`
      : undefined;
  const detail =
    line.detail ?? [inPr, ...new Set(others.flatMap((held) => held.line.detail ?? []))].filter(Boolean).join(" · ");
  const deadline = queue.held
    .flatMap((held) => held.member.deadline ?? [])
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
  const ids = [shared.id, ...shared.ids, ...queue.held.flatMap(({ member: { id, ids } }) => [id, ...ids])];
  const also = [...others.flatMap((held) => held.member.primary ?? []), ...(shared.also ?? [])].filter(
    ({ url }, at, all) => url !== member.primary?.url && all.findIndex((link) => link.url === url) === at,
  );
  const { also: _also, ...rest } = shared;
  return {
    ...rest,
    id: member.id,
    ids: [...new Set(ids)].filter((id) => id !== member.id),
    icon: member.station === "sync" ? "syncPr" : "upstream",
    tone: line.section === "blocked" ? "bad" : "warn",
    ...(detail ? { detail } : {}),
    status: statusOf(queue.held),
    ...(member.primary ? { link: member.primary } : {}),
    ...(member.since ? { at: member.since } : {}),
    ...(member.age ? { age: member.age } : {}),
    ...(deadline ? { deadline } : {}),
    ...(also.length ? { also } : {}),
  };
}

/** A fork Today says nothing of: core's halt, its run, its sync PR, or how far behind it is. */
function forkRow(queue: Queue, state: State, input: UpstreamInput): UpstreamRow {
  const { up, behind, forge, judged, members } = queue;
  const shared = base(queue, input);
  const one = (word: string, section?: "blocked" | "waiting"): UpstreamPair[] => [
    { count: count(1), word, ...(section ? { section } : {}) },
  ];
  const next = input.nextSyncAt ? { at: input.nextSyncAt } : {};
  const { also, ...rest } = shared;
  if (state === "running") {
    const run = input.facts.runs.data?.[up.repo]?.sync.find(({ status }) => status !== "completed");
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
  const waits = behind && behind.n > 0 && !behind.atLeast && !forge.length && !judged.length;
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
  return [
    {
      id: rowId(id),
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

function cellOf(sections: readonly UpstreamSection[], queues: readonly Queue[], input: UpstreamInput): Pick<UpstreamSectionResult, "cell" | "unread"> {
  const pairs = sections.flatMap(({ rows }) => rows.flatMap(({ status }) => status));
  const sum = (match: (pair: UpstreamPair) => boolean) =>
    pairs.filter(match).reduce((n, pair) => n + pair.count.n, 0);
  const blind = queues.filter(({ behind }) => !behind || behind.atLeast);
  const queued = queues.flatMap(({ id, behind }) => (behind && behind.n > 0 ? [{ id, n: behind.n }] : []));
  const total = count(queued.reduce((n, queue) => n + queue.n, 0), blind.length > 0);
  const others = blind.filter(({ id }) => !queued.some((queue) => queue.id === id)).length > 0;
  const gaps = distinct(queues.flatMap(({ queueGap, forge, judged }) => [...queueGap, ...forge, ...judged]));
  const sync = input.nextSyncAt ? [{ text: "sync", at: input.nextSyncAt }] : [];
  const amounts: UpstreamCell["sub"] = total.n ? [commits(total), forksFigure(queued.length, others)] : sync;
  const say = (n: number, word: string, tone: UpstreamCell["tone"], unread: boolean, sub = amounts) => ({
    cell: { ...(tone ? { tone } : {}), value: { count: count(n), word }, sub, gaps },
    unread,
  });
  const forge = queues.some((queue) => queue.forge.length > 0);
  const judged = queues.some((queue) => queue.judged.length > 0);

  const stopped = sum(({ section }) => section === "blocked");
  if (stopped) return say(stopped, "stopped", "bad", forge);
  const waiting = pairs.filter(({ section }) => section === "waiting");
  const word = VALUES.find((value) => waiting.some((pair) => pair.word === value)) ?? waiting[0]?.word;
  if (word)
    return say(sum((pair) => pair.section === "waiting" && pair.word === word), word, "warn", forge || judged || blind.length > 0);
  const running = sum((pair) => pair.word === "running");
  if (running)
    return say(running, "running", "work", queues.some(({ gaps: own, id }) => own.some((gap) => gap.id === gapOf(id, "runs").id)), total.n ? amounts : [{ count: total, word: "behind" }]);
  return say(total.n, "behind", total.n ? undefined : "ok", blind.length > 0);
}

/** One row per fork: what is stopped, what needs you, what only waits for the next run, and what the last one did. */
export function queuedSection(input: UpstreamInput): UpstreamSectionResult {
  const ups = new Map(input.model.upstream.forks.map((up) => [up.service, up]));
  const all = input.forks.flatMap((fork) => {
    const up = ups.get(fork.id);
    if (!up) return [];
    const queue = queueOf(fork, up, input);
    return [{ queue, state: stateOf(queue, fork) }];
  });
  const queues = all.map(({ queue }) => queue);
  const at = (state: State) => all.filter((one) => one.state === state).map(({ queue }) => queue);
  const rows = (...states: State[]) =>
    states.flatMap((state) =>
      at(state).map((queue) => ({ queue, row: memberRow(queue, input) ?? forkRow(queue, state, input) })),
    );
  const urgent = (state: "blocked" | "waiting") =>
    rows(state)
      .map(({ row }) => row)
      .sort(urgency);
  const unread = at("unread");
  const none = unread.length > 1 && unread.length === input.forks.length;
  const moving = [
    ...rows("running", "pr", "queued").map(({ row }) => row),
    ...(none ? sharedRow("unread", unread, count(0, true), input) : rows("unread").map(({ row }) => row)),
    ...sharedRow("current", at("current"), count(0), input),
  ];
  const sections: UpstreamSection[] = (
    [
      { id: "blocked", label: "Blocked", rows: urgent("blocked") },
      { id: "waiting", label: "To do", rows: urgent("waiting") },
      { id: "moving", label: "Automation", rows: moving },
      { id: "history", label: "Activity", ...activityRows(input) },
    ] satisfies UpstreamSection[]
  ).filter(({ rows }) => rows.length > 0);
  const complete = queues.every(
    ({ queueGap, forge, judged }) => !queueGap.length && !forge.length && !judged.length,
  );
  const acts = sections.some(({ id }) => id === "blocked" || id === "waiting");
  return {
    ...cellOf(sections, queues, input),
    complete,
    settled: queues.every(({ forge }) => !forge.length),
    fork: { ...(acts ? {} : { calm: complete ? ("clear" as const) : ("partial" as const) }), sections },
  };
}

const time = (at: string | undefined) => (at === undefined ? Number.MAX_SAFE_INTEGER : Date.parse(at));

/** Earliest deadline first, then longest waiting. */
const urgency = (a: UpstreamRow, b: UpstreamRow) =>
  time(a.deadline?.at) - time(b.deadline?.at) || time(a.at) - time(b.at);
