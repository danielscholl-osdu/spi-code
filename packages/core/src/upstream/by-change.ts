// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { forks as forksFigure, count, distinct, gapOf, newestFirst, type Readiness, type UpstreamEffect, undrafted, type UpstreamInput, type UpstreamMember } from "./classify.js";
import type { UpstreamGap, UpstreamItem, UpstreamLens, UpstreamPair, UpstreamRow, UpstreamSection, UpstreamStageId } from "@spi-code/contracts";
import { openSection } from "./open.js";
import { queuedSection } from "./queued.js";
import { type SyncedMember, syncForks, syncedMembers, syncedSection } from "./synced.js";

type Change = SyncedMember & Partial<Pick<UpstreamMember, "readiness" | "effect" | "diff">>;
/** A source that was not read whole, and could add a change of this fork to a count. */
interface Unread {
  fork: string;
  gap: UpstreamGap;
}
interface Changes {
  stage: UpstreamStageId;
  /** No known merge commit: it joins no group, so it could raise none. */
  members: readonly Change[];
  /** Lists, queues and ranges: any of them could raise any count. */
  lists: readonly Unread[];
  /** Unread diffs and filters: a change keyed by its title only for want of them could join a named group. */
  effects: readonly Unread[];
}

const READY: readonly Readiness[] = Object.freeze(["near merge", "in review", "in conflict", "not read", "draft", "quiet"]);
const ACTIONS: readonly UpstreamEffect[] = Object.freeze(["to rule", "to upgrade", "to adapt"]);
const EFFECTS: readonly UpstreamEffect[] = Object.freeze([...ACTIONS, "arrives", "dropped"]);
const acts = ({ effect }: Change) => !!effect && ACTIONS.includes(effect);

const forksOf = (members: readonly Change[]) => [...new Set(members.map(({ fork }) => fork))];

const readiest = (members: readonly Change[]): Readiness =>
  READY.find((readiness) => members.some((member) => member.readiness === readiness)) ?? "not read";

/** Every key with changes in two or more forks, and the changes no other fork shares; newest first. */
function grouped(changes: readonly Change[]): { groups: Change[][]; singles: Change[] } {
  const keys = new Map<string, Change[]>();
  for (const change of [...changes].sort(newestFirst)) {
    const key = `${change.key.kind}:${change.key.value}`;
    keys.set(key, [...(keys.get(key) ?? []), change]);
  }
  const shared = (members: Change[]) => forksOf(members).length > 1;
  return {
    groups: [...keys.values()].filter(shared),
    singles: [...keys.values()].filter((members) => !shared(members)).flat(),
  };
}

const effectGaps = ({ effect, fork, diff }: Change, filterRead: boolean, stage: UpstreamStageId): UpstreamGap[] =>
  effect !== "not read"
    ? []
    : [
        ...(filterRead ? [] : [gapOf(fork, "filter")]),
        ...(diff === "read" ? [] : [gapOf(fork, stage === "open" ? "mrDiffs" : "commitDiffs")]),
      ];

/** What a change's own sources did not give. */
const ownGaps = ({ stage, effects }: Changes, members: readonly Change[]): UpstreamGap[] => [
  ...members.flatMap(({ readiness, fork }) => (readiness === "not read" ? [gapOf(fork, "status")] : [])),
  ...effects.filter(({ fork }) => members.some((member) => member.fork === fork && member.effect === "not read")).map(({ gap }) => gap),
  ...(stage === "open" ? [] : members.flatMap(({ merge, fork }) => (merge === undefined ? [gapOf(fork, "parents")] : []))),
];

/** The readiest members, or what the sync does with them; "+" when an unread source could raise the count. */
function statusOf(stage: UpstreamStageId, members: readonly Change[], atLeast: boolean): UpstreamPair[] {
  const unreadEffect = members.some(({ effect }) => effect === "not read");
  const effects = (words: readonly UpstreamEffect[]) =>
    words.flatMap((word): UpstreamPair[] => {
      const n = members.filter(({ effect }) => effect === word).length;
      return n ? [{ count: count(n, atLeast || unreadEffect), word: word === "arrives" ? "arriving" : word }] : [];
    });
  if (stage === "synced") return [{ count: count(members.length, atLeast), word: "synced" }];
  if (stage === "queued") {
    const pairs = effects(EFFECTS).slice(0, 2);
    return pairs.length ? pairs : [{ count: count(members.length, atLeast), word: "queued" }];
  }
  const first = readiest(members);
  const unreadStatus = first !== "not read" && members.some(({ readiness }) => readiness === "not read");
  const n = members.filter(({ readiness }) => readiness === first).length;
  return [
    { count: count(n, atLeast || unreadStatus), word: first === "not read" ? "open" : first },
    ...effects(ACTIONS).slice(0, 1),
  ];
}

function itemOf(change: Change, named: "fork" | "both" | "title"): UpstreamItem {
  const { id, fork, title, link, at, readiness, effect } = change;
  const says = [
    readiness === "not read" ? "merge status not read" : readiness,
    effect === "not read" ? "effect not read" : readiness && !acts(change) ? undefined : effect,
  ];
  const detail = says.filter(Boolean).join(" · ");
  return {
    id,
    link,
    ...(named === "both" ? { lead: fork } : {}),
    title: named === "fork" ? fork : readiness === "draft" ? undrafted(title) : title,
    ...(detail ? { detail } : {}),
    at,
  };
}

const ICONS = Object.freeze({ open: "pr", queued: "upstream", synced: "branch" } as const);

/** Look-alikes in two or more forks, named by the entry or value they share, else by the newest title. */
function groupRow(all: Changes, members: readonly Change[]): UpstreamRow {
  const { stage } = all;
  const newest = members[0] as Change;
  const { kind, value } = newest.key;
  const ids = forksOf(members);
  const raisers = kind === "title" ? all.lists : [...all.lists, ...all.effects];
  const gaps = distinct([...raisers.map(({ gap }) => gap), ...ownGaps(all, members)]);
  const first = stage === "open" ? readiest(members) : undefined;
  const backlog = first === "draft" || first === "quiet";
  const id = `upstream:${stage}:change:${kind}:${value}`;
  return {
    id,
    icon: ICONS[stage],
    ...(stage === "queued" && members.some(acts) ? { tone: "warn" as const } : {}),
    where: { figure: forksFigure(ids.length, raisers.some(({ fork }) => !ids.includes(fork))) },
    what: kind !== "title" ? value : first === "draft" ? undrafted(newest.title) : newest.title,
    ...(kind === "halt" ? { detail: `${ids.join(", ")} · no filter rule` } : {}),
    names: ids,
    status: statusOf(stage, members, raisers.length > 0),
    ...(gaps.length ? { gaps } : {}),
    at: (backlog ? members.at(-1) : newest)?.at ?? newest.at,
    groups: [{ id: `${id}:members`, items: members.map((member) => itemOf(member, kind === "title" ? "fork" : "both")) }],
  };
}

/** One open merge request no other fork shares. */
function singleRow(all: Changes, change: Change): UpstreamRow {
  const gaps = distinct(ownGaps(all, [change]));
  return {
    id: change.id,
    icon: ICONS[all.stage],
    where: { fork: change.fork },
    what: change.title,
    status: statusOf(all.stage, [change], false),
    ...(gaps.length ? { gaps } : {}),
    link: change.link,
    at: change.at,
    groups: [{ id: `${change.id}:members`, items: [itemOf(change, "title")] }],
  };
}

/** The changes no other fork shares, as one row. */
function singlesRow(
  all: Changes,
  members: readonly Change[],
  { id, what, word, detail, oldest }: { id: string; what: string; word: string; detail?: string; oldest?: boolean },
): UpstreamRow[] {
  const at = (oldest ? members.at(-1) : members[0])?.at;
  if (!at) return [];
  const ids = forksOf(members);
  const gaps = distinct([...all.lists.map(({ gap }) => gap), ...(all.stage === "open" ? [] : ownGaps(all, members))]);
  const row = `upstream:${all.stage}:change:${id}`;
  return [
    {
      id: row,
      icon: ICONS[all.stage],
      where: { figure: forksFigure(ids.length, all.lists.some(({ fork }) => !ids.includes(fork))) },
      what,
      ...(detail ? { detail } : {}),
      status: [{ count: count(members.length, all.lists.length > 0), word }],
      ...(gaps.length ? { gaps } : {}),
      at,
      groups: [{ id: `${row}:members`, items: members.map((member) => itemOf(member, "both")) }],
    },
  ];
}

const byAge = (a: UpstreamRow, b: UpstreamRow) => newestFirst({ at: a.at ?? "", id: a.id }, { at: b.at ?? "", id: b.id });

function openSections(all: Changes): UpstreamSection[] {
  const { groups, singles } = grouped(all.members);
  const rows: { readiness: Readiness; row: UpstreamRow }[] = [
    ...groups.map((members) => ({ readiness: readiest(members), row: groupRow(all, members) })),
    ...singles
      .filter(({ readiness }) => readiness !== "draft" && readiness !== "quiet")
      .map((change) => ({ readiness: readiest([change]), row: singleRow(all, change) })),
  ];
  const of = (...readiness: Readiness[]) =>
    rows.filter((entry) => readiness.includes(entry.readiness)).map(({ row }) => row).sort(byAge);
  const alone = (readiness: Readiness) => singles.filter((change) => change.readiness === readiness);
  return [
    { id: "near", label: "Near merge", rows: of("near merge") },
    { id: "review", label: "In review", rows: of("in review", "in conflict", "not read") },
    {
      id: "backlog",
      label: "Backlog",
      rows: [
        ...of("draft"),
        ...singlesRow(all, alone("draft"), { id: "drafts", what: "Single drafts", word: "draft", oldest: true }),
        ...of("quiet"),
        ...singlesRow(all, alone("quiet"), { id: "quiet", what: "Single quiet merge requests", word: "open", detail: "no update in 30d", oldest: true }),
      ],
    },
  ];
}

function sharedSections(all: Changes): UpstreamSection[] {
  const { groups, singles } = grouped(all.members);
  const rows = (members: readonly Change[][]) => members.map((group) => groupRow(all, group)).sort(byAge);
  const alone = singlesRow(all, singles, { id: "singles", what: "Single changes", word: all.stage });
  if (all.stage === "synced")
    return [{ id: "history", label: "Activity", window: "14d", rows: [...rows(groups), ...alone] }];
  return [
    { id: "waiting", label: "To do", rows: rows(groups.filter((group) => group.some(acts))) },
    { id: "moving", label: "Automation", rows: [...rows(groups.filter((group) => !group.some(acts))), ...alone] },
  ];
}

function changesOf(input: UpstreamInput, stage: UpstreamStageId): Changes {
  if (stage === "synced") {
    const forks = syncForks(input);
    const lists = forks.flatMap(({ id, latest, unread, unreadRange }) => {
      const gap = unreadRange ?? (latest ? undefined : unread.history[0]);
      return gap ? [{ fork: id, gap }] : [];
    });
    return { stage, members: syncedMembers(forks).filter(({ merge }) => merge !== true), lists, effects: [] };
  }
  // A commit whose parents were not read may be a merge, which has no effect of its own.
  const members = input.members
    .filter((member) => member.stage === stage && member.read && member.merge !== true)
    .map((member) => (stage === "queued" && member.merge === undefined ? { ...member, effect: "not read" as const } : member));
  const source = stage === "open" ? "list" : "queue";
  const filters = new Map(input.forks.map(({ id, read }) => [id, read.filter === "read"]));
  return {
    stage,
    members,
    lists: input.forks
      .filter(({ read }) => read[source] !== "read")
      .map(({ id }) => ({ fork: id, gap: gapOf(id, source) })),
    effects: members.flatMap((member) =>
      effectGaps(member, filters.get(member.fork) ?? false, stage).map((gap) => ({ fork: member.fork, gap })),
    ),
  };
}

const SECTION = Object.freeze({ open: openSection, queued: queuedSection, synced: syncedSection });

/** One stage's changes by the one key each has; with none, By fork's rows that need nothing. */
export function byChange(input: UpstreamInput, stage: UpstreamStageId): UpstreamLens {
  const all = changesOf(input, stage);
  const sections = (stage === "open" ? openSections(all) : sharedSections(all)).filter(({ rows }) => rows.length > 0);
  const { calm, sections: byFork } = SECTION[stage](input).fork;
  return {
    ...(calm && !sections.some(({ id }) => id === "waiting") ? { calm } : {}),
    sections: sections.length ? sections : byFork.filter(({ id }) => id !== "blocked" && id !== "waiting"),
  };
}
