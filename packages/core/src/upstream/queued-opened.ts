// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Verdict } from "../model/radar.js";
import { plural } from "../util.js";
import { count, type UpstreamMember } from "./classify.js";
import type { UpstreamCount, UpstreamGroup, UpstreamItem } from "./contract.js";

const LEADS: Readonly<Partial<Record<UpstreamMember["effect"], string>>> = Object.freeze({
  "to rule": "To rule",
  "to upgrade": "To upgrade",
  "to adapt": "To adapt",
});

type Part = "action" | "arrives" | "dropped" | "merge" | "not read";

/** A merge commit has no effect of its own, and one whose parents were not read may be a merge. */
function partOf({ effect, merge }: UpstreamMember): Part {
  if (merge) return "merge";
  if (merge === undefined || effect === "not read") return "not read";
  if (LEADS[effect]) return "action";
  return effect === "dropped" ? "dropped" : "arrives";
}

const partsOf = (members: readonly UpstreamMember[]) => {
  const of = (part: Part) =>
    members.filter((member) => partOf(member) === part).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { action: of("action"), arrives: of("arrives"), dropped: of("dropped"), merges: of("merge"), unread: of("not read") };
};

function oldestOf(members: readonly UpstreamMember[], now: Date): string[] {
  const times = members.map(({ at }) => Date.parse(at)).filter(Number.isFinite);
  if (!times.length) return [];
  const hours = Math.floor((now.getTime() - Math.min(...times)) / 3_600_000);
  return [`oldest ${hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`}`];
}

/** "3 need action · 4 arrive · 6 merges · oldest 60d": every queued commit in one part. */
export function queuedSplit(members: readonly UpstreamMember[], behind: UpstreamCount, now: Date): string {
  const { action, arrives, dropped, merges, unread } = partsOf(members);
  const missing = unread.length + Math.max(0, behind.n - members.length);
  return [
    ...(action.length ? [`${action.length} ${action.length === 1 ? "needs" : "need"} action`] : []),
    ...(arrives.length ? [`${arrives.length} ${arrives.length === 1 ? "arrives" : "arrive"}`] : []),
    ...(dropped.length ? [`${dropped.length} dropped`] : []),
    ...(merges.length ? [plural(merges.length, "merge")] : []),
    ...(missing ? [`${missing} not read`] : []),
    ...oldestOf(members, now),
  ].join(" · ");
}

/** What a Queued row opens to, in order; a group with nothing in it is left out. */
export function queuedGroups(
  fork: string,
  members: readonly UpstreamMember[],
  behind: UpstreamCount | undefined,
  certain: readonly Verdict[],
): UpstreamGroup[] {
  const { action, arrives, dropped, merges, unread } = partsOf(members);
  const item = ({ id, link, title, at }: UpstreamMember): UpstreamItem => ({ id, link, title, at });
  const group = (id: string, label: string, n: number, items: UpstreamItem[], tone?: "warn"): UpstreamGroup[] =>
    n
      ? [{ id: `${fork}:${id}`, label, ...(tone ? { tone } : {}), count: count(n, !!behind?.atLeast), items }]
      : [];
  const ruled = [
    ...new Map(
      certain.flatMap(({ bucket, entry, elsewhere }) =>
        bucket === "Halt" && entry && members.length
          ? (elsewhere ?? []).map((other) => [`${other}:${entry}`, { other, entry }] as const)
          : [],
      ),
    ).values(),
  ].map(({ other, entry }) => ({
    id: `rule:${fork}:${other}:${entry}`,
    lead: other,
    title: `no filter rule for ${entry}`,
  }));
  return [
    ...(ruled.length
      ? [{ id: `${fork}:rule`, label: "Same rule missing", count: count(ruled.length), items: ruled }]
      : []),
    ...group(
      "action",
      "Needs action",
      action.length,
      action.map((member) => ({ ...item(member), lead: LEADS[member.effect] ?? "" })),
      "warn",
    ),
    ...group("arrives", "Arrives", arrives.length, arrives.map(item)),
    ...group("dropped", "Dropped", dropped.length, dropped.map(item)),
    ...group("merges", "Merge commits", merges.length, []),
    ...group("unread", "Not read", unread.length, unread.map(item)),
  ];
}
