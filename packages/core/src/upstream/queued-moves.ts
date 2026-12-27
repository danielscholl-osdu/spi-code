// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayLine, TodayMember } from "../brief/lines.js";
import type { RunFact } from "../facts.js";
import type { UpFork } from "../model/upstream.js";
import { count, gapOf, type UpstreamFork, type UpstreamInput, type UpstreamMember } from "./classify.js";
import type { UpstreamCount, UpstreamGap } from "@spi-code/contracts";

export type Held = { line: TodayLine; member: TodayMember };
/** Something the fork needs from the operator, most urgent first. */
const MOVES = Object.freeze(["halted", "failed", "rule", "upgrade", "pr"] as const);
export interface Move {
  state: (typeof MOVES)[number];
  /** Today's member, absent where only core's own facts say it. */
  held?: Held;
  /** What a sync PR waits for, in Today's words. */
  word?: string;
}
export type State = Move["state"] | "open" | "running" | "arriving" | "queued" | "unread" | "current";
export type Source = "queue" | "prs" | "issues" | "runs" | "judged";

export const FORGE = Object.freeze(["prs", "issues", "runs"] as const);

/** A fork's queue, what Today says of it, and each of its own sources that was not read. */
export interface Queue {
  id: string;
  up: UpFork;
  read: UpstreamFork["read"];
  /** Today's members whose own source was read; the rest keep only their ids. */
  held: Held[];
  ids: string[];
  run?: RunFact | undefined;
  /** Its newest finished Sync Upstream run. */
  last?: RunFact | undefined;
  members: UpstreamMember[];
  /** Absent when the queue was not read: a retained one is outside every count. */
  behind?: UpstreamCount;
  unread: Readonly<Record<Source, readonly UpstreamGap[]>>;
  gaps: UpstreamGap[];
}

export const missing = ({ unread }: Queue, sources: readonly Source[]) => sources.flatMap((source) => unread[source]);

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
const kindOf = ({ member }: Held) => member.id.split(":")[0] ?? "";
const wordOf = ({ line }: Held) => line.status?.[0]?.word;

/** Whether the source a Today member rests on was read, whole or cut; a prediction rests on the diffs that say it. */
function proved(held: Held, { id, read }: UpstreamFork, members: readonly UpstreamMember[], input: UpstreamInput) {
  const source = PROOF[kindOf(held)];
  if (source) return read[source] !== "not read";
  if (read.queue === "not read" || read.filter === "not read") return false;
  const word = wordOf(held);
  const verdicts = input.model.radar?.services[id]?.certain.filter(({ bucket }) => bucket === (word === "to rule" ? "Halt" : "Toolchain"));
  const urls = verdicts?.map(({ commit }) => commit?.url) ?? [];
  const own = members.filter(({ effect, link }) => effect === word || urls.includes(link.url));
  return !own.length || own.some(({ diff }) => diff !== "not read");
}

export function queueOf(fork: UpstreamFork, up: UpFork, input: UpstreamInput): Queue {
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
      ...gap(read.queue !== "not read" && read.filter !== "read", "filter"),
      ...gap(members.some(({ diff }) => diff !== "read"), "commitDiffs"),
    ],
  };
  const parents = gap(members.some(({ merge }) => merge === undefined), "parents");
  const runs = read.runs === "not read" ? [] : (input.facts.runs.data?.[up.repo]?.sync ?? []);
  return {
    id,
    up,
    read,
    held: today.filter((one) => proved(one, fork, members, input)),
    ids: [...new Set(today.flatMap(({ member }) => [member.id, ...member.ids]))],
    run: runs.find(({ status }) => status !== "completed"),
    last: runs
      .filter(({ status }) => status === "completed")
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.id - a.id)[0],
    members,
    ...(read.queue === "not read" || up.behind === undefined
      ? {}
      : { behind: count(up.behind, read.queue === "partial") }),
    unread,
    gaps: [...Object.values(unread).flat(), ...parents],
  };
}

const CHECKS: Readonly<Record<string, string>> = Object.freeze({ red: "failing", pending: "checking" });

/** One Today member's moves: a sync PR that needs a version pinned on the fork first is two. */
function movesIn(held: Held, { up }: Queue): Move[] {
  const kind = kindOf(held);
  const word = wordOf(held);
  if (kind === "halt") return [{ state: "halted", held }];
  if (kind === "sync-run") return [{ state: "failed", held }];
  if (word === "to upgrade") {
    const pr = [held.member.id, ...held.member.ids].some((id) => id.startsWith("gate1:")) && up.syncPr;
    return [
      { state: "upgrade", held },
      ...(pr ? [{ state: "pr" as const, held, word: CHECKS[pr.verdict] ?? "to review" }] : []),
    ];
  }
  if (kind === "radar") return [{ state: "rule", held }];
  return [{ state: "pr", held, ...(word ? { word } : {}) }];
}

/** Everything the fork needs, once each, the most urgent first. */
export function movesOf(queue: Queue): Move[] {
  const { up, read, held } = queue;
  const moves = held.flatMap((one) => movesIn(one, queue));
  const has = (state: Move["state"]) => moves.some((move) => move.state === state);
  if (up.halt?.open && read.issues !== "not read" && !has("halted")) moves.push({ state: "halted" });
  if (up.phase === "halted" && !up.halt?.open && !has("rule") && !missing(queue, ["queue", "judged"]).length)
    moves.push({ state: "rule" });
  return MOVES.flatMap((state) => moves.filter((move) => move.state === state));
}

/** A commit the filter lets through, and known to be no merge of others. */
export const passes = ({ merge, effect }: UpstreamMember) =>
  merge === false && effect !== "not read" && effect !== "dropped" && effect !== "to rule";

/** Whether the next sync is proved to take the fork's commits up: everything it checks was read, and nothing stops it. */
function arrives({ up, members, unread }: Queue): boolean {
  return (
    !Object.values(unread).flat().length &&
    !up.syncBlocked &&
    !members.some(({ merge, effect }) => merge !== true && effect === "to rule") &&
    members.some(passes)
  );
}

/** The one state a fork is counted under, the first that applies. */
export function stateOf(queue: Queue, [lead]: readonly Move[]): State {
  const { up, read, run, behind } = queue;
  if (lead) return lead.state;
  if (up.syncPr && read.prs !== "not read") return "open";
  if (run) return "running";
  if (!behind || (behind.n === 0 && behind.atLeast)) return "unread";
  if (behind.n > 0) return arrives(queue) ? "arriving" : "queued";
  return missing(queue, [...FORGE, "judged"]).length ? "unread" : "current";
}
