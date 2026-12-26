// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { nextSyncAt } from "../attention.js";
import { beforeSync, type TodayDeadline } from "../brief/lines.js";
import type { RunFact } from "../facts.js";
import { syncSplit } from "../model/upstream.js";
import { short } from "../util.js";
import type { UpstreamSectionResult } from "./cells.js";
import { count, counted, distinct, forks as forksFigure, unreadOf, type UpstreamInput } from "./classify.js";
import type { UpstreamCard, UpstreamCell, UpstreamCount, UpstreamFigure, UpstreamPair, UpstreamRow, UpstreamSection } from "@spi-code/contracts";
import { alsoOf, FORGE, missing, type Move, movesOf, passes, type Queue, queueOf, type State, stateOf } from "./queued-moves.js";
import { queuedGroups, queuedSplit } from "./queued-opened.js";

type Link = NonNullable<UpstreamRow["link"]>;
type SectionId = "blocked" | "waiting" | "progress" | "next";
interface Fork {
  queue: Queue;
  moves: Move[];
  state: State;
  section: SectionId;
}

const SECTION: Readonly<Record<State, SectionId>> = Object.freeze({
  halted: "blocked",
  failed: "blocked",
  rule: "waiting",
  upgrade: "waiting",
  pr: "waiting",
  open: "progress",
  running: "progress",
  arriving: "next",
  queued: "next",
  unread: "next",
  current: "next",
});

type Chip = Pick<UpstreamPair, "word" | "chip">;
const CHIPS: Readonly<Record<Exclude<State, "pr" | "open" | "unread" | "current">, Chip>> = Object.freeze({
  halted: { word: "Halted", chip: "bad" },
  failed: { word: "Failed", chip: "bad" },
  rule: { word: "Rule", chip: "line" },
  upgrade: { word: "Upgrade", chip: "line" },
  running: { word: "Running", chip: "work" },
  arriving: { word: "Arriving", chip: "quiet" },
  queued: { word: "Queued", chip: "quiet" },
});
/** A sync PR's chip by Today's word for it. */
const PULLS: Readonly<Record<string, Chip>> = Object.freeze({
  failing: { word: "Failing", chip: "warn" },
  waiting: { word: "Waiting", chip: "line" },
});
const REVIEW: Chip = Object.freeze({ word: "Review", chip: "line" });

/** The cell's words for what is to do, the most urgent first. */
const TO_DO: Readonly<Record<string, string>> = Object.freeze({
  Rule: "to rule",
  Upgrade: "to upgrade",
  Failing: "failing",
  Review: "to review",
  Waiting: "waiting",
});

const TONES: Readonly<Record<SectionId, UpstreamRow["tone"]>> = Object.freeze({
  blocked: "bad", waiting: "warn", progress: undefined, next: undefined,
});

const rowId = (id: string) => `upstream:queued:${id}`;
const commits = (n: UpstreamCount): UpstreamFigure => ({ count: n, word: n.n === 1 && !n.atLeast ? "commit" : "commits" });
const prLink = ({ number, url }: NonNullable<Queue["up"]["syncPr"]>): Link => ({ kind: "pr", label: `PR #${number}`, url });
const runLink = ({ url }: RunFact): Link => ({ kind: "run", label: "Sync Upstream", url });

function forkOf(queue: Queue): Fork {
  const moves = movesOf(queue);
  const state = stateOf(queue, moves);
  const section = state === "pr" ? (moves[0]?.held?.line.section ?? "waiting") : SECTION[state];
  return { queue, moves, state, section };
}

/** The version or the filter entry a prediction is about, and the first commit that says it. */
function predicted({ id }: Queue, { model }: UpstreamInput): { value?: string; link?: Link } {
  const cause = model.queue.items.find((item) => item.id === `radar:${id}`)?.cause ?? [];
  const fact = (label: string) => cause.find((one) => one.label === label);
  const [value, commit] = [fact("value")?.value, fact("commit")];
  return {
    ...(value ? { value } : {}),
    ...(commit?.url ? { link: { kind: "commit", label: short(commit.value.split(" ")[0] ?? ""), url: commit.url } } : {}),
  };
}

const noRule = (entry: string | undefined) => (entry ? `no filter rule for ${entry}` : undefined);

/** What a move is about, as the row it leads says it. */
function causeOf({ state, held }: Move, { up }: Queue, version: string | undefined): (string | undefined)[] {
  if (state === "upgrade") return [version ?? held?.line.detail];
  if (state === "halted" || state === "rule") return [held?.line.detail ?? noRule(up.halt?.entry)];
  return [held?.line.detail, held?.member.brings];
}

/** A move the row does not lead with, said in its detail. */
function besides({ state, held, word }: Move, { up }: Queue, version: string | undefined): string | undefined {
  if (state === "pr") return up.syncPr ? `PR #${up.syncPr.number} ${word ?? "to review"}` : undefined;
  if (state === "failed") return "sync failed";
  if (state === "upgrade") return `${version ?? held?.line.detail ?? "a version"} to upgrade`;
  return held?.line.detail ?? noRule(up.halt?.entry);
}

/** Why commits are queued and not known to arrive, else the newest one. */
function reasonOf({ up, read, members, unread, behind }: Queue): string | undefined {
  if (up.syncBlocked && read.issues !== "not read") return up.syncBlocked;
  const plain = members.filter(({ merge }) => merge !== true);
  const whole = !unread.queue.length && !unread.judged.length && members.length === behind?.n;
  if (whole && plain.length && plain.every(({ merge, effect }) => merge === false && effect === "dropped"))
    return "all dropped by the filter";
  return newest(plain.length ? plain : members)?.title;
}

const newest = (members: Queue["members"]) => [...members].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];

/** Upstream commits past the ones the open sync PR is proved to hold. */
function beyond({ up, read, behind }: Queue): string | undefined {
  const split = syncSplit(up);
  if (!behind || read.prs === "not read" || split.pr === undefined || !split.next) return undefined;
  return `${counted(count(split.next, behind.atLeast))} more queued`;
}

function detailOf({ queue, moves: [lead, ...others], state }: Fork, version: string | undefined): string {
  const { up, members } = queue;
  const pull = state === "open" || [lead, ...others].some((move) => move?.state === "pr");
  const parts = lead
    ? [...causeOf(lead, queue, version), ...others.map((move) => besides(move, queue, version))]
    : state === "open"
      ? [up.syncPr?.brings && `brings ${up.syncPr.brings}`]
      : state === "arriving"
        ? [newest(members.filter(passes))?.title]
        : state === "queued"
          ? [reasonOf(queue)]
          : [];
  return [...new Set([...parts, pull ? beyond(queue) : undefined])].filter(Boolean).join(" · ");
}

function chipOf({ queue: { up }, moves: [lead], state }: Fork): Chip | undefined {
  if (state === "pr") return PULLS[lead?.word ?? ""] ?? REVIEW;
  if (state === "open") return up.syncPr?.verdict === "pending" ? { word: "Checking", chip: "work" } : { word: "Open", chip: "quiet" };
  return state === "unread" || state === "current" ? undefined : CHIPS[state];
}

function linkOf({ queue: { up, run, last }, moves: [lead], state }: Fork, commit: Link | undefined): Link | undefined {
  const primary = lead?.held?.member.primary;
  switch (state) {
    case "halted": {
      const issue = /\/issues\/(\d+)/.exec(up.halt?.url ?? "")?.[1];
      return primary ?? (issue && up.halt?.url ? { kind: "issue", label: `issue #${issue}`, url: up.halt.url } : undefined);
    }
    case "failed":
      return primary?.kind === "run" || last?.conclusion !== "failure" ? primary : runLink(last);
    case "rule":
    case "upgrade":
      return commit ?? primary;
    case "pr":
    case "open":
      return up.syncPr ? prLink(up.syncPr) : primary;
    case "running":
      return run && runLink(run);
    case "unread":
    case "current":
      return last && runLink(last);
    default:
      return undefined;
  }
}

const WHAT = Object.freeze({ current: "Up to date", unread: "Not read", running: "Running" } as const);
type Quiet = keyof typeof WHAT;

/** One fork's row: its state, what it is about, and what opens. */
function rowOf(fork: Fork, input: UpstreamInput, due: string | undefined): UpstreamRow {
  const { queue, moves, state, section } = fork;
  const { id, up, ids, held, run, last, members, behind, gaps } = queue;
  const lead = moves[0]?.held?.member;
  const { value, link: commit } = predicted(queue, input);
  const link = linkOf(fork, commit);
  const chip = chipOf(fork);
  const detail = state === "unread" ? unreadOf(id, gaps) : detailOf(fork, value);
  const queued = behind && behind.n > 0;
  const groups = queuedGroups(id, members, behind, input);
  const deadline = deadlineOf(held.flatMap(({ member }) => member.deadline ?? []), input, due);
  const opened = state !== "current" && state !== "unread";
  const also = opened
    ? alsoOf(link, [
        ...held.flatMap(({ member }) => member.primary ?? []),
        ...(up.syncPr ? [prLink(up.syncPr)] : []),
        ...(last ? [runLink(last)] : []),
      ])
    : [];
  const pull = input.model.lines.find((line) => line.fork.id === id)?.syncPr?.pr;
  const at = lead ? lead.since : state === "open" ? pull?.createdAt : state === "running" ? run?.createdAt : undefined;
  const own = lead?.id ?? rowId(id);
  const tone = TONES[section] ?? (chip?.chip === "work" ? "work" : state === "current" ? "ok" : state === "unread" ? "warn" : undefined);
  return {
    id: own,
    ids: [...new Set([rowId(id), `upstream:${id}`, ...ids])].filter((one) => one !== own),
    icon: state === "current" ? "tick" : state === "unread" ? "alert" : state === "pr" || state === "open" ? "syncPr" : "upstream",
    ...(tone ? { tone } : {}),
    where: { fork: id },
    what: state === "current" || state === "unread" ? WHAT[state] : queued ? commits(behind) : "Upstream sync",
    ...(queued && opened ? { split: queuedSplit(id, members, behind, input) } : {}),
    ...(detail ? { detail } : {}),
    status: chip ? [{ count: count(1), ...chip, ...(section === "blocked" || section === "waiting" ? { section } : {}) }] : [],
    ...(held.length ? { members: held.map(({ member }) => member.id) } : {}),
    ...(gaps.length ? { gaps } : {}),
    ...(link ? { link } : {}),
    ...(at ? { at } : {}),
    ...(lead?.age ? { age: lead.age } : {}),
    ...(deadline ? { deadline } : {}),
    ...(groups.length && opened ? { groups } : {}),
    ...(also.length ? { also } : {}),
  };
}

/** Today's earliest deadline, at the same time as Next sync's heading when it is the next sync's. */
function deadlineOf(deadlines: readonly TodayDeadline[], { nextSyncAt: next, context }: UpstreamInput, due: string | undefined) {
  const [first] = [...deadlines].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return first && due && due !== next && first.at === next ? beforeSync(due, context) : first;
}

const CARD = Object.freeze({ current: "ok", unread: "warn", running: "work" } as const);

/** Two or more forks in a state that needs nothing said of each: a count that opens to their names. */
function pillRow(state: Quiet, forks: readonly Fork[]): UpstreamRow {
  const gaps = distinct(forks.flatMap(({ queue }) => queue.gaps));
  const named = [...forks].sort((a, b) => a.queue.id.localeCompare(b.queue.id));
  const lines = named.map(({ queue: { id, up, run, last, gaps: own } }): UpstreamCard["lines"][number] => {
    const shown = state === "running" ? run : last;
    return {
      fork: id,
      ...(state === "unread" ? { notRead: unreadOf(id, own) } : {}),
      ...(state === "current" && up.syncMerged ? { syncedAt: up.syncMerged.at } : {}),
      ...(shown ? { run: runLink(shown), at: state === "running" ? shown.createdAt : shown.updatedAt } : {}),
    };
  });
  return {
    id: rowId(state),
    ids: forks.flatMap(({ queue: { id, ids } }) => [rowId(id), `upstream:${id}`, ...ids]),
    icon: state === "current" ? "tick" : state === "unread" ? "alert" : "upstream",
    tone: CARD[state],
    where: { figure: forksFigure(forks.length) },
    card: { tone: CARD[state], lines },
    what: WHAT[state],
    status: [],
    ...(gaps.length ? { gaps } : {}),
  };
}

const LATE_MS = 90 * 60_000;

/** The next sync, or the one just due that has not reached a fork whose commits it brings. */
function syncDue(forks: readonly Fork[], { now, nextSyncAt: next, facts }: UpstreamInput): string | undefined {
  const due = nextSyncAt(new Date(now.getTime() - LATE_MS));
  if (!due || Date.parse(due) > now.getTime()) return next;
  const late = forks.some(({ state, queue: { up } }) =>
    state === "arriving" &&
    !facts.runs.data?.[up.repo]?.sync.some(({ createdAt }) => Date.parse(createdAt) >= Date.parse(due)));
  return late ? due : next;
}

function cellOf(forks: readonly Fork[]) {
  const of = (...states: State[]) => forks.filter(({ state }) => states.includes(state));
  const at = (section: SectionId) => forks.filter((fork) => fork.section === section);
  const could = (rest: readonly Fork[], sources: Parameters<typeof missing>[1]) =>
    rest.some(({ queue }) => missing(queue, sources).length > 0);
  const moving = at("progress");
  const passive = [...moving, ...at("next")];
  const stopped = count(at("blocked").length, could([...at("waiting"), ...passive], FORGE));
  const todo = count(at("waiting").length, could(passive, ["queue", "judged", "prs"]));
  const queued = of("queued");
  const arriving = count(
    of("arriving").length,
    could(of("unread"), ["queue"]) ||
      could(queued.filter(({ queue: { up } }) => !up.syncBlocked), ["queue", "judged", ...FORGE]) ||
      queued.some(({ queue: { up, members } }) => !up.syncBlocked && members.some(({ merge }) => merge === undefined)),
  );
  const words = at("waiting").map((fork) => TO_DO[chipOf(fork)?.word ?? ""] ?? "to review");
  const word = Object.values(TO_DO).find((one) => words.includes(one)) ?? "to review";
  const named = words.filter((one) => one === word).length;
  const current = of("current");
  const rest: { tone?: UpstreamCell["tone"]; figure: UpstreamFigure; value?: UpstreamFigure; more?: UpstreamFigure }[] = [
    { tone: "bad", figure: { count: stopped, word: "stopped" } },
    {
      tone: "warn",
      figure: { count: todo, word: "to do" },
      value: { count: count(named, todo.atLeast), word },
      more: { count: count(todo.n - named), word: "more to do" },
    },
    { tone: "work", figure: { count: count(moving.length), word: "in progress" } },
    { figure: { count: arriving, word: "arriving" } },
    { figure: { count: count(queued.length), word: "queued" } },
    { figure: { count: count(of("unread").length), word: "not read" } },
    { tone: current.length === forks.length ? "ok" : undefined, figure: { count: count(current.length), word: "up to date" } },
  ];
  const first = rest.findIndex(({ figure }) => figure.count.n > 0);
  const { tone, figure, value, more } = rest[first] ?? { figure: { count: count(0), word: "up to date" } };
  const sub = [...(more ? [more] : []), ...rest.slice(first + 1).map((one) => one.figure)].filter((one) => one.count.n > 0);
  const waiting = forks.flatMap(({ queue: { behind } }) => (behind && behind.n > 0 ? [behind.n] : []));
  const blind = forks.some(({ queue: { behind } }) => !behind || behind.atLeast);
  const total = commits(count(waiting.reduce((sum, n) => sum + n, 0), blind));
  const cell: UpstreamCell = {
    ...(tone ? { tone } : {}),
    value: value ?? figure,
    sub: sub.length || current.length !== forks.length ? sub : [{ text: "no commits waiting" }],
    ...(waiting.length ? { title: `${counted(total.count)} ${total.word} on ${waiting.length === 1 ? "1 fork" : `${waiting.length} forks`}` } : {}),
    gaps: distinct(forks.flatMap(({ queue: { unread } }) => Object.values(unread).flat())),
  };
  return { cell, settled: !stopped.atLeast, known: !todo.atLeast };
}

/** Every fork once, under the one state that says most: what is stopped, what needs you, what moves, and what the next sync finds. */
export function queuedSection(input: UpstreamInput): UpstreamSectionResult {
  const ups = new Map(input.model.upstream.forks.map((up) => [up.service, up]));
  const forks = input.forks.flatMap((fork) => {
    const up = ups.get(fork.id);
    return up ? [forkOf(queueOf(fork, up, input))] : [];
  });
  const due = syncDue(forks, input);
  const rows = (own: readonly Fork[]) => own.map((fork) => rowOf(fork, input, due));
  const at = (section: SectionId) => rows(forks.filter((fork) => fork.section === section)).sort(urgency);
  const of = (state: State) => forks.filter((fork) => fork.state === state);
  const quiet = (state: Quiet) => (of(state).length > 1 ? [pillRow(state, of(state))] : rows(of(state)));
  const sections: UpstreamSection[] = (
    [
      { id: "blocked", label: "Blocked", rows: at("blocked") },
      { id: "waiting", label: "To do", rows: at("waiting") },
      { id: "progress", label: "In progress", rows: [...rows(of("open")), ...quiet("running")] },
      {
        id: "next",
        label: "Next sync",
        ...(due ? { at: due } : {}),
        rows: [...rows([...of("arriving"), ...of("queued")]), ...quiet("unread"), ...quiet("current")],
      },
    ] satisfies UpstreamSection[]
  ).filter((section) => section.rows.length > 0);
  const complete = forks.every(({ queue }) => !missing(queue, ["queue", ...FORGE, "judged"]).length);
  const acts = sections.some(({ id }) => id === "blocked" || id === "waiting");
  return {
    ...cellOf(forks),
    complete,
    fork: { ...(acts ? {} : { calm: complete ? ("clear" as const) : ("partial" as const) }), sections },
  };
}

const time = (at: string | undefined) => (at === undefined ? Number.MAX_SAFE_INTEGER : Date.parse(at));

/** Earliest deadline first, then longest waiting. */
const urgency = (a: UpstreamRow, b: UpstreamRow) =>
  time(a.deadline?.at) - time(b.deadline?.at) || time(a.at) - time(b.at);
