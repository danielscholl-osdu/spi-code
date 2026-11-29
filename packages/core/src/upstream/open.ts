// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { UpstreamSectionResult } from "./cells.js";
import { count, counted as prose, distinct, forks as forksFigure, gapOf, newestFirst, type Readiness, type UpstreamFork, type UpstreamInput, type UpstreamMember } from "./classify.js";
import type { UpstreamGap, UpstreamItem, UpstreamPair, UpstreamRow, UpstreamSection } from "./contract.js";

const SHOWN: readonly Readiness[] = Object.freeze(["near merge", "in review", "in conflict", "not read"]);
const ACTIONS = Object.freeze(["to rule", "to upgrade", "to adapt"] as const);

/** The forks of these changes, at least when a list not read whole is of a fork not among them. */
function forksFigureOf(members: readonly UpstreamMember[], lists: readonly UpstreamFork[]) {
  const ids = new Set(members.map(({ fork }) => fork));
  return forksFigure(ids.size, lists.some(({ id }) => !ids.has(id)));
}

const rowId = (id: string) => `upstream:open:${id}`;
const listGap = (fork: string) => gapOf(fork, "merge requests");
const filterGap = (fork: string) => gapOf(fork, "filter");

/** One fork's non-draft merge requests that moved in 30 days: the readiest first, then what they would do. */
function forkRow({ id: fork, read }: UpstreamFork, members: readonly UpstreamMember[]): UpstreamRow | undefined {
  const of = (readiness: Readiness) => members.filter((member) => member.readiness === readiness);
  const present = SHOWN.filter((readiness) => of(readiness).length > 0);
  const [first, second] = present;
  if (!first) return undefined;
  const lead = of(first).sort(newestFirst)[0] as UpstreamMember;
  const shown = members.filter(({ readiness }) => readiness && SHOWN.includes(readiness));
  const unread = shown.some(({ readiness }) => readiness === "not read");
  const cut = read.list === "partial";
  const unreadEffect = shown.some(({ effect }) => effect === "not read");
  const rest = (["draft", "quiet"] as const).flatMap((readiness) => {
    const n = of(readiness).length;
    if (!n) return [];
    return [`${prose(count(n, cut))} ${readiness === "draft" && (n > 1 || cut) ? "drafts" : readiness}`];
  });
  const pair = (readiness: Readiness): UpstreamPair => ({
    count: count(of(readiness).length, cut || (unread && readiness !== "not read")),
    word: readiness === "not read" ? "open" : readiness,
  });
  const action = ACTIONS.find((word) => shown.some(({ effect }) => effect === word));
  const gaps = [
    ...(cut ? [listGap(fork)] : []),
    ...(unread ? [gapOf(fork, "merge status")] : []),
    ...(read.filter === "read" ? [] : [filterGap(fork)]),
    ...(shown.some(({ diff }) => diff !== "read") ? [gapOf(fork, "merge request diffs")] : []),
  ];
  return {
    id: rowId(fork),
    icon: "pr",
    where: { fork },
    what: lead.title,
    status: [
      pair(first),
      ...(action
        ? [{ count: count(shown.filter(({ effect }) => effect === action).length, cut || unreadEffect), word: action }]
        : second && !unread
          ? [pair(second)]
          : []),
    ],
    ...(gaps.length ? { gaps } : {}),
    link: lead.link,
    at: lead.at,
    groups: [
      { id: "open", items: present.flatMap((readiness) => of(readiness).sort(newestFirst).map(itemOf)) },
    ],
    ...(rest.length ? { rest: rest.join(" · ") } : {}),
  };
}

const EFFECTS: ReadonlySet<UpstreamMember["effect"]> = new Set([...ACTIONS, "dropped"]);

function itemOf({ id, title, at, link, readiness = "not read", effect }: UpstreamMember): UpstreamItem {
  const words = [
    readiness === "not read" ? "merge status not read" : readiness,
    ...(EFFECTS.has(effect) ? [effect] : effect === "not read" ? ["effect not read"] : []),
  ];
  return { id, link, title, detail: words.join(" · "), at };
}

function unreadRow(where: UpstreamRow["where"], id: string, gaps: UpstreamGap[]): UpstreamRow {
  return {
    id: rowId(id),
    icon: "pr",
    where,
    what: "Merge requests",
    status: [{ count: count(0, true), word: "open" }],
    gaps,
  };
}

function backlogRow(
  id: string,
  what: string,
  detail: string | undefined,
  members: readonly UpstreamMember[],
  lists: readonly UpstreamFork[],
): UpstreamRow[] {
  const oldest = [...members].sort(newestFirst).at(-1);
  if (!oldest) return [];
  const atLeast = lists.length > 0;
  return [
    {
      id: rowId(id),
      icon: "pr",
      where: { figure: forksFigureOf(members, lists) },
      what,
      ...(detail ? { detail } : {}),
      status: [{ count: count(members.length, atLeast), word: "open" }],
      ...(atLeast ? { gaps: lists.map((fork) => listGap(fork.id)) } : {}),
      at: oldest.at,
    },
  ];
}

export function openSection({ forks, members }: UpstreamInput): UpstreamSectionResult {
  const open = members.filter(({ stage, read }) => stage === "open" && read);
  const of = (readiness: Readiness) => open.filter((member) => member.readiness === readiness);
  const lists = forks.filter(({ read }) => read.list !== "read");
  const rows = forks
    .flatMap((fork) => forkRow(fork, open.filter((member) => member.fork === fork.id)) ?? [])
    .sort((a, b) => newestFirst({ at: a.at ?? "", id: a.id }, { at: b.at ?? "", id: b.id }));
  const near = rows.filter(({ status }) => status[0]?.word === "near merge");
  const review = rows.filter((row) => !near.includes(row));
  const drawn = new Set(rows.map(({ id }) => id));
  const bare = lists.filter(({ id }) => !drawn.has(rowId(id)));
  const unreadRows =
    bare.length > 1 && bare.length === forks.length
      ? [unreadRow({ figure: forksFigure(forks.length) }, "unread", bare.map(({ id }) => listGap(id)))]
      : bare.map(({ id }) => unreadRow({ fork: id }, id, [listGap(id)]));
  const sections = [
    { id: "near", label: "Near merge", rows: near },
    { id: "review", label: "In review", rows: [...review, ...unreadRows] },
    {
      id: "backlog",
      label: "Backlog",
      rows: [
        ...backlogRow("drafts", "Drafts", undefined, of("draft"), lists),
        ...backlogRow("quiet", "Quiet merge requests", "no update in 30d", of("quiet"), lists),
      ],
    },
  ] satisfies UpstreamSection[];
  const shown = sections.filter(({ rows }) => rows.length > 0);
  const counted = [
    ...lists.map(({ id }) => listGap(id)),
    ...of("not read").map(({ fork }) => gapOf(fork, "merge status")),
  ];
  const filters = forks.filter(({ id, read }) => read.filter !== "read" && drawn.has(rowId(id)));
  const gaps = [...counted, ...filters.map(({ id }) => filterGap(id))];
  const complete = rows.every((row) => !row.gaps) && lists.length === 0;
  return {
    cell: {
      value: { count: count(open.length, lists.length > 0), word: "open", spoken: true },
      ...(open.length > 0 || lists.length === 0
        ? { more: { count: count(of("near merge").length, counted.length > 0), word: "near merge" } }
        : {}),
      sub: [forksFigureOf(open, lists)],
      gaps: distinct(gaps),
    },
    complete,
    fork: { ...(shown.length === 0 ? { calm: complete ? "clear" : "partial" } : {}), sections: shown },
  };
}
