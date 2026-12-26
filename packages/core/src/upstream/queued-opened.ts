// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { parseFilter } from "../model/filter.js";
import { diffVerdicts } from "../model/radar.js";
import { plural } from "../util.js";
import { count, counted, forks, type UpstreamEffect, type UpstreamInput, type UpstreamMember } from "./classify.js";
import type { UpstreamCount, UpstreamGroup, UpstreamItem } from "@spi-code/contracts";

const LEADS: Readonly<Partial<Record<UpstreamMember["effect"], string>>> = Object.freeze({
  "to rule": "To rule",
  "to upgrade": "To upgrade",
  "to adapt": "To adapt",
});
const ORDER = Object.freeze(Object.keys(LEADS));

type Part = "action" | "review" | "arrives" | "dropped" | "merge" | "not read";

/** The library bumps the fork's open sync PR covers, so its review is where they are checked. */
const foldsOf = (fork: string, { model }: UpstreamInput): ReadonlySet<string> =>
  new Set(model.upstream.forks.find(({ service }) => service === fork)?.syncPr?.folds);

/** A merge commit has no effect of its own, and one whose parents were not read may be a merge. */
function partOf({ effect, merge, key }: UpstreamMember, folds: ReadonlySet<string>): Part {
  if (merge) return "merge";
  if (merge === undefined || effect === "not read") return "not read";
  if (effect === "to upgrade" && key.kind === "library" && folds.has(key.value)) return "review";
  if (LEADS[effect]) return "action";
  return effect === "dropped" ? "dropped" : "arrives";
}

const partsOf = (members: readonly UpstreamMember[], folds: ReadonlySet<string>) => {
  const of = (part: Part) =>
    members.filter((member) => partOf(member, folds) === part).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { action: of("action"), review: of("review"), arrives: of("arrives"), dropped: of("dropped"), merges: of("merge"), unread: of("not read") };
};

function oldestOf(members: readonly UpstreamMember[], now: Date): string[] {
  const times = members.map(({ at }) => Date.parse(at)).filter(Number.isFinite);
  if (!times.length) return [];
  const hours = Math.floor((now.getTime() - Math.min(...times)) / 3_600_000);
  return [`oldest ${hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`}`];
}

/** "3 need action · 4 arrive · 6 merges · oldest 60d": every queued commit in one part. */
export function queuedSplit(fork: string, members: readonly UpstreamMember[], behind: UpstreamCount, input: UpstreamInput): string {
  const { action, review, arrives, dropped, merges, unread } = partsOf(members, foldsOf(fork, input));
  const missing = unread.length + Math.max(0, behind.n - members.length);
  return [
    ...(action.length ? [`${action.length} ${action.length === 1 ? "needs" : "need"} action`] : []),
    ...(review.length ? [`${review.length} to check in review`] : []),
    ...(arrives.length ? [`${arrives.length} ${arrives.length === 1 ? "arrives" : "arrive"}`] : []),
    ...(dropped.length ? [`${dropped.length} dropped`] : []),
    ...(merges.length ? [plural(merges.length, "merge")] : []),
    ...(missing ? [`${missing} not read`] : []),
    ...oldestOf(members, input.now),
  ].join(" · ");
}

/** Whether a commit whose effect or parents were not read may have an effect that joins. */
const couldJoin = (members: readonly UpstreamMember[], joins: (effect: UpstreamEffect) => boolean) =>
  members.some(
    ({ effect, merge }) => merge !== true && (effect === "not read" || (merge === undefined && joins(effect))),
  );

/** The other forks with no rule for an entry a commit halts on, from what was read whole: filters, diffs, parents. */
function sameRule(fork: string, members: readonly UpstreamMember[], cut: boolean, input: UpstreamInput): UpstreamGroup[] {
  const ruled = members.filter(({ merge, effect }) => merge === false && effect === "to rule");
  const radar = input.facts.radar.data;
  const filter = radar?.filters[fork];
  if (!ruled.length || !filter) return [];
  const diffs = radar.services[fork]?.queued.filter(({ url }) => ruled.some(({ link }) => link.url === url)) ?? [];
  const halts = new Set(
    diffs.flatMap((diff) => diffVerdicts(parseFilter(filter.text), diff)).map(({ code, entry }) => `${code}:${entry}`),
  );
  const others = input.forks.filter(({ id }) => id !== fork);
  const whole = new Set(others.filter(({ read }) => read.filter === "read").map(({ id }) => id));
  const atLeast = whole.size < others.length;
  const lacking = new Map<string, Set<string>>();
  for (const { code, entry, elsewhere = [] } of input.model.radar?.services[fork]?.certain ?? []) {
    const found = elsewhere.filter((id) => whole.has(id));
    if (!entry || !found.length || !halts.has(`${code}:${entry}`)) continue;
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
  const more = atLeast || cut || couldJoin(members, (effect) => effect === "to rule");
  return n ? [{ id: `${fork}:rule`, label: "Same rule missing", count: count(n, more), items }] : [];
}

/** What a Queued row opens to, in order; a group with nothing in it is left out. */
export function queuedGroups(
  fork: string,
  members: readonly UpstreamMember[],
  behind: UpstreamCount | undefined,
  input: UpstreamInput,
): UpstreamGroup[] {
  const cut = !!behind && (behind.atLeast || behind.n > members.length);
  const { action, review, arrives, dropped, merges, unread } = partsOf(members, foldsOf(fork, input));
  const item = ({ id, link, title, at }: UpstreamMember): UpstreamItem => ({ id, link, title, at });
  const group = (id: string, label: string, n: number, more: boolean, items: UpstreamItem[], tone?: "warn"): UpstreamGroup[] =>
    n ? [{ id: `${fork}:${id}`, label, ...(tone ? { tone } : {}), count: count(n, cut || more), items }] : [];
  return [
    ...sameRule(fork, members, cut, input),
    ...group(
      "action",
      "Needs action",
      action.length,
      couldJoin(members, (effect) => !!LEADS[effect]),
      ORDER.flatMap((effect) => action.filter((member) => member.effect === effect)).map((member) => ({
        ...item(member),
        lead: LEADS[member.effect] ?? "",
      })),
      "warn",
    ),
    ...group(
      "review",
      "Check in review",
      review.length,
      false,
      review.map((member) => ({ ...item(member), detail: member.key.value })),
      "warn",
    ),
    ...group("arrives", "Arrives", arrives.length, couldJoin(members, (effect) => effect === "arrives"), arrives.map(item)),
    ...group("dropped", "Dropped", dropped.length, couldJoin(members, (effect) => effect === "dropped"), dropped.map(item)),
    ...group("merges", "Merge commits", merges.length, members.some(({ merge }) => merge === undefined), []),
    ...group("unread", "Not read", unread.length, false, unread.map(item)),
  ];
}
