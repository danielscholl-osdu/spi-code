// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Facts } from "../../facts.js";
import type { SweepReads } from "../../sweep/index.js";
import type { TodayLine, TodayMember } from "../lines.js";
import { listReads } from "../service-work.js";

/** One Today member as its fork counts it. The dispatch line has none to give a fork. */
export interface ForkMember {
  id: string;
  line: TodayLine;
  member?: TodayMember;
  n: number;
  word: string;
  held: boolean;
}

export type HeldObjects = ReadonlyMap<string, "pulls" | "issues">;

/** The urls of the open pull requests and issues kept from a list this sweep did not read. */
export function heldObjects(facts: Facts, reads: SweepReads, repo: string): HeldObjects {
  const github = facts.github.data?.repos[repo];
  const { lists, pulls, issues } = listReads(facts, reads, repo);
  const held = new Map<string, "pulls" | "issues">();
  if (!pulls.read)
    for (const { url } of lists ? (lists.pullRequests.data?.rows ?? []) : (github?.prs ?? [])) held.set(url, "pulls");
  if (!issues.read)
    for (const { url } of lists ? (lists.issues.data?.rows ?? []) : (github?.issues ?? [])) held.set(url, "issues");
  return held;
}

const isPort = ({ ids }: TodayMember) => ids.some((id) => id.startsWith("port:"));

/** A fork's part of Today: its own members, its dispatch, and what one fleet count names it in. */
export function forkMembers(lines: readonly TodayLine[], fork: string, held: HeldObjects): ForkMember[] {
  const found = new Map<string, ForkMember>();
  const add = (line: TodayLine, id: string, n: number, member?: TodayMember) => {
    if (found.has(id)) return;
    const word = line.status?.[0]?.word ?? (line.section === "blocked" ? "blocked" : "to do");
    const url = member?.subject ?? member?.primary?.url;
    found.set(id, { id, line, n, word, held: !!url && held.has(url), ...(member ? { member } : {}) });
  };
  for (const line of lines) {
    const members = line.members.filter((member) => !isPort(member));
    if (line.members.length > 0 && members.length === 0) continue;
    const first = line.status?.[0];
    const own = members.filter((member) => member.fork === fork);
    for (const member of own) add(line, member.id, members.length === 1 ? (first?.n ?? 1) : 1, member);
    if (own.length > 0 || !line.forks?.includes(fork)) continue;
    if (line.rollout && first?.word === "to dispatch") add(line, `rollout:${fork}`, 1);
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
