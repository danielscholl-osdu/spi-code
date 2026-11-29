// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { UpstreamSectionResult } from "./cells.js";
import { count, forks as forksFigure, gapOf, newestFirst, type Readiness, type UpstreamInput, type UpstreamMember } from "./classify.js";
import type { UpstreamGap, UpstreamPair, UpstreamRow, UpstreamSection } from "./contract.js";

const SHOWN: readonly Readiness[] = Object.freeze(["near merge", "in review", "in conflict", "not read"]);
const ACTIONS = Object.freeze(["to rule", "to upgrade", "to adapt"] as const);

const forksOf = (members: readonly UpstreamMember[]) => new Set(members.map(({ fork }) => fork)).size;

/** One fork's non-draft merge requests that moved in 30 days: the readiest first, then what they would do. */
function forkRow(fork: string, members: readonly UpstreamMember[]): UpstreamRow | undefined {
  const of = (readiness: Readiness) => members.filter((member) => member.readiness === readiness);
  const present = SHOWN.filter((readiness) => of(readiness).length > 0);
  const [first, second] = present;
  if (!first) return undefined;
  const lead = of(first).sort(newestFirst)[0] as UpstreamMember;
  const shown = members.filter(({ readiness }) => readiness && SHOWN.includes(readiness));
  const unread = shown.some(({ readiness }) => readiness === "not read");
  const unreadEffect = shown.some(({ effect }) => effect === "not read");
  const pair = (readiness: Readiness): UpstreamPair => ({
    count: count(of(readiness).length, unread && readiness !== "not read"),
    word: readiness === "not read" ? "open" : readiness,
  });
  const action = ACTIONS.find((word) => shown.some(({ effect }) => effect === word));
  const gaps = [
    ...(unread ? [gapOf(fork, "merge status")] : []),
    ...(unreadEffect ? [gapOf(fork, "merge request diffs")] : []),
  ];
  return {
    id: `upstream:open:${fork}`,
    icon: "pr",
    where: { fork },
    what: lead.title,
    status: [
      pair(first),
      ...(action
        ? [{ count: count(shown.filter(({ effect }) => effect === action).length, unreadEffect), word: action }]
        : second
          ? [pair(second)]
          : []),
    ],
    ...(gaps.length ? { gaps } : {}),
    link: lead.link,
    at: lead.at,
  };
}

function unreadRow(where: UpstreamRow["where"], id: string, gaps: UpstreamGap[]): UpstreamRow {
  return {
    id: `upstream:open:${id}`,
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
  gaps: readonly UpstreamGap[],
): UpstreamRow[] {
  const [newest] = [...members].sort(newestFirst);
  if (!newest) return [];
  const atLeast = gaps.length > 0;
  return [
    {
      id: `upstream:open:${id}`,
      icon: "pr",
      where: { figure: forksFigure(forksOf(members), atLeast) },
      what,
      ...(detail ? { detail } : {}),
      status: [{ count: count(members.length, atLeast), word: "open" }],
      ...(atLeast ? { gaps: [...gaps] } : {}),
      at: newest.at,
    },
  ];
}

export function openSection({ forks, members }: UpstreamInput): UpstreamSectionResult {
  const open = members.filter(({ stage, read }) => stage === "open" && read);
  const of = (readiness: Readiness) => open.filter((member) => member.readiness === readiness);
  const unread = forks.filter(({ read }) => !read.list);
  const lists = unread.map(({ id }) => gapOf(id, "merge requests"));
  const rows = forks
    .flatMap(({ id }) => forkRow(id, open.filter(({ fork }) => fork === id)) ?? [])
    .sort((a, b) => newestFirst({ at: a.at ?? "", id: a.id }, { at: b.at ?? "", id: b.id }));
  const near = rows.filter(({ status }) => status[0]?.word === "near merge");
  const review = rows.filter((row) => !near.includes(row));
  const unreadRows =
    unread.length > 1 && unread.length === forks.length
      ? [unreadRow({ figure: forksFigure(forks.length) }, "unread", lists)]
      : unread.map(({ id }) => unreadRow({ fork: id }, id, [gapOf(id, "merge requests")]));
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
  const statuses = of("not read").map(({ fork }) => gapOf(fork, "merge status"));
  const gaps = [...new Map([...lists, ...statuses].map((gap) => [gap.id, gap])).values()];
  const complete = rows.every((row) => !row.gaps) && lists.length === 0;
  return {
    cell: {
      value: { count: count(open.length, lists.length > 0), word: "open", spoken: true },
      ...(open.length > 0 || lists.length === 0
        ? { more: { count: count(of("near merge").length, gaps.length > 0), word: "near merge" } }
        : {}),
      sub: [forksFigure(forksOf(open), lists.length > 0)],
      gaps,
    },
    complete,
    fork: { ...(shown.length === 0 ? { calm: complete ? "clear" : "partial" } : {}), sections: shown },
  };
}
