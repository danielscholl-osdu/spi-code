// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayLine, TodayMember } from "../lines.js";
import type { ForkEvidence, HeldSource } from "./evidence.js";

/** One Today member as its fork counts it. The dispatch line has none to give a fork. */
export interface ForkMember {
  id: string;
  line: TodayLine;
  member?: TodayMember;
  n: number;
  word: string;
  atLeast: boolean;
  /** What it was kept from, when the sweep did not read all it stands on. */
  held?: readonly HeldSource[];
}

const isPort = ({ ids }: TodayMember) => ids.some((id) => id.startsWith("port:"));

export const isAlert = ({ id }: { id: string }) => id.startsWith("security:");

/** A fork's part of Today: its own members, its dispatch, and what one fleet count names it in; less what the page reads finished. */
export function forkMembers(
  lines: readonly TodayLine[], fork: string, { heldFrom }: Pick<ForkEvidence, "heldFrom">,
  finished: (url: string | undefined) => boolean = () => false,
): ForkMember[] {
  const found = new Map<string, ForkMember>();
  const add = (line: TodayLine, id: string, n: number, member?: TodayMember, exact = false) => {
    if (found.has(id) || finished(member?.primary?.url)) return;
    const word = line.status?.[0]?.word ?? (line.section === "blocked" ? "blocked" : "to do");
    const atLeast = !exact && (line.status?.[0]?.atLeast ?? false);
    const held = heldFrom(id, member);
    found.set(id, {
      id,
      line,
      n,
      word,
      atLeast,
      ...(held.length ? { held } : {}),
      ...(member ? { member } : {}),
    });
  };
  for (const line of lines) {
    const members = line.members.filter((member) => !isPort(member));
    if (line.members.length > 0 && members.length === 0) continue;
    const first = line.status?.[0];
    const own = members.filter((member) => member.fork === fork);
    for (const member of own)
      add(
        line,
        member.id,
        first?.n === 0 ? 0 : members.length === 1 && !line.rollout ? (first?.n ?? 1) : 1,
        member,
        !!line.rollout && first?.n !== 0,
      );
    if (own.length > 0 || !line.forks?.includes(fork)) continue;
    if (line.rollout) add(line, `rollout:${fork}`, first?.n === 0 ? 0 : 1, undefined, first?.n !== 0);
    else if (first?.n === 1 && members[0]) add(line, members[0].id, 1, members[0]);
  }
  return [...found.values()];
}

/** What a fork's current members sum to by section; a held one is in no total. */
export function statusSums(members: readonly ForkMember[]) {
  const sum = (section: TodayLine["section"]) =>
    members.reduce((n, entry) => n + (entry.line.section === section && !entry.held ? entry.n : 0), 0);
  return { blocked: sum("blocked"), waiting: sum("waiting") };
}
