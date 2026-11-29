// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Verdict } from "../model/radar.js";
import { plural } from "../util.js";
import { count, counted, forks, type UpstreamFork, type UpstreamMember } from "./classify.js";
import type { UpstreamCount, UpstreamGroup, UpstreamItem } from "./contract.js";

const LEADS: Readonly<Partial<Record<UpstreamMember["effect"], string>>> = Object.freeze({
  "to rule": "To rule",
  "to upgrade": "To upgrade",
  "to adapt": "To adapt",
});
const ORDER = Object.freeze(Object.keys(LEADS));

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

/** The other forks with no rule for a queued halt's entry, from the filters that were read whole. */
function sameRule(fork: string, certain: readonly Verdict[], fleet: readonly UpstreamFork[]): UpstreamGroup[] {
  const others = fleet.filter(({ id }) => id !== fork);
  const whole = new Set(others.filter(({ read }) => read.filter === "read").map(({ id }) => id));
  const atLeast = whole.size < others.length;
  const lacking = new Map<string, Set<string>>();
  for (const { bucket, entry, elsewhere = [] } of certain) {
    const found = elsewhere.filter((id) => whole.has(id));
    if (bucket !== "Halt" || !entry || !found.length) continue;
    lacking.set(entry, new Set([...(lacking.get(entry) ?? []), ...found]));
  }
  const items = [...lacking].flatMap(([entry, ids]): UpstreamItem[] => {
    const title = `no filter rule for ${entry}`;
    const id = `rule:${fork}:${entry}`;
    const names = [...ids];
    if (names.length < 4) return names.map((lead) => ({ id: `${id}:${lead}`, lead, title }));
    const figure = forks(names.length, atLeast);
    return [{ id, lead: `${counted(figure.count)} ${figure.word}`, title, detail: names.join(", ") }];
  });
  const n = [...lacking.values()].reduce((sum, ids) => sum + ids.size, 0);
  return n ? [{ id: `${fork}:rule`, label: "Same rule missing", count: count(n, atLeast), items }] : [];
}

/** What a Queued row opens to, in order; a group with nothing in it is left out. */
export function queuedGroups(
  fork: string,
  members: readonly UpstreamMember[],
  behind: UpstreamCount | undefined,
  certain: readonly Verdict[],
  fleet: readonly UpstreamFork[],
): UpstreamGroup[] {
  const { action, arrives, dropped, merges, unread } = partsOf(members);
  const item = ({ id, link, title, at }: UpstreamMember): UpstreamItem => ({ id, link, title, at });
  const group = (id: string, label: string, n: number, items: UpstreamItem[], tone?: "warn"): UpstreamGroup[] =>
    n
      ? [{ id: `${fork}:${id}`, label, ...(tone ? { tone } : {}), count: count(n, !!behind?.atLeast), items }]
      : [];
  return [
    ...(members.length ? sameRule(fork, certain, fleet) : []),
    ...group(
      "action",
      "Needs action",
      action.length,
      ORDER.flatMap((effect) => action.filter((member) => member.effect === effect)).map((member) => ({
        ...item(member),
        lead: LEADS[member.effect] ?? "",
      })),
      "warn",
    ),
    ...group("arrives", "Arrives", arrives.length, arrives.map(item)),
    ...group("dropped", "Dropped", dropped.length, dropped.map(item)),
    ...group("merges", "Merge commits", merges.length, []),
    ...group("unread", "Not read", unread.length, unread.map(item)),
  ];
}
