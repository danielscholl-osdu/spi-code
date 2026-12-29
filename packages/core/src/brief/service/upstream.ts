// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow, ServiceSection, ServiceView, UpstreamGap } from "@spi-code/contracts";
import { GITLAB_HOST } from "../../config.js";
import { plainText } from "../../readings/index.js";
import { count, distinct, gapOf, newestFirst, type Readiness, type UpstreamMember } from "../../upstream/classify.js";
import { EFFECTS, SHOWN } from "../../upstream/open.js";
import { isMergeRequestListObject } from "../../upstream/branch.js";
import { queuedGroups } from "../../upstream/queued-opened.js";
import { rangeGroups } from "../../upstream/synced.js";
import { plural } from "../../util.js";
import { readOf } from "../read-of.js";
import { STATIONS, type Work } from "./automation.js";
import type { ViewInput } from "./index.js";
import type { ForkMember } from "./members.js";
import { heldBand, UPSTREAM } from "./overview.js";
import { inWords } from "./present.js";
import { covers, DAY, heldGroups, ONE, openRow, type TabSection, windowOf } from "./request-rows.js";

type Page = NonNullable<ServiceView["sync"]>;
type Group = NonNullable<ServiceRow["groups"]>[number];
type Held = NonNullable<TabSection["held"]>;

/** The unread sources that hide an action row, by its section; a merge request or a past one hides none. */
const HIDES: Readonly<Record<"blocked" | "todo", ReadonlySet<string>>> = Object.freeze({
  blocked: new Set(["pull requests", "issues", "runs", "checks"]),
  todo: new Set(["pull requests", "issues", "runs", "checks", "approvals"]),
});

const note = (text: string | undefined) => (text ? [{ text }] : []);
const some = <T>(key: string, list: readonly T[]) => (list.length ? { [key]: list } : {});

/** What was not read of these queued commits. */
function unjudged({ fork, at }: ViewInput, members: readonly UpstreamMember[]): UpstreamGap[] {
  return [
    ...(members.length && at.read.filter !== "read" ? [gapOf(fork, "filter")] : []),
    ...(members.some(({ diff }) => diff !== "read") ? [gapOf(fork, "commitDiffs")] : []),
    ...(members.some(({ merge }) => merge === undefined) ? [gapOf(fork, "parents")] : []),
  ];
}

/** The place's own groups of these commits. */
const commitGroups = ({ fork, place }: ViewInput, members: readonly UpstreamMember[], atLeast = false): Group[] =>
  queuedGroups(fork, members, count(members.length, atLeast), place);

/** A row as this tab draws it: no way back to the tab it is on. */
function onTab({ opens, tabs, ...row }: ServiceRow): ServiceRow {
  return { ...row, ...(opens && opens !== "upstream" ? { opens } : {}), ...some("tabs", (tabs ?? []).filter((tab) => tab !== "upstream")) };
}

/** The sync PR's row: its commits in the place's groups, or that they were not read. */
function pullRow(input: ViewInput, { groups = [], gaps = [], notes = [], ...row }: ServiceRow, title: string): ServiceRow {
  const { fork, waits: { inPr } } = input;
  const unread = row.held ? [] : [{ ...gapOf(fork, "queue"), text: `${fork}'s sync PR commits` }];
  const carried = inPr ? commitGroups(input, inPr) : [];
  const acts = Math.max(0, ...carried.map(({ id }, at) => (id === `${fork}:action` || id === `${fork}:review` ? at + 1 : 0)));
  const then = groups.filter(({ id }) => id === "then");
  return {
    ...row, what: inPr ? plural(inPr.length, "commit") : title,
    ...some("notes", [...notes, ...note(inPr ? undefined : "commits not read")]),
    ...some("gaps", distinct([...gaps, ...(inPr ? unjudged(input, inPr) : unread)])),
    ...some("groups", [...carried.slice(0, acts), ...then, ...carried.slice(acts), ...groups.filter(({ id }) => id !== "needs" && id !== "then")]),
  };
}

type Pull = { number: number; url: string } | undefined;
const QUEUED = /^\d+ queued$/;

/** An Upstream sync row: one link to the sync PR and, where it owns the queue, the commits outside it. */
function queueRow(input: ViewInput, { groups = [], gaps = [], notes = [], also = [], ...row }: ServiceRow, pull: Pull, owns: boolean): ServiceRow {
  const { fork, at, waits: { inPr, outside, members, beyond, behind } } = input;
  const links = pull && (owns || groups.some(({ id }) => id === "queued"));
  const held: Group[] = links ? [{
    id: "queued", label: "Queued", items: [{
      id: "queued", link: { kind: "pr", label: `PR #${pull.number}`, url: pull.url },
      title: !inPr ? "commits not read" : `holds ${inPr.length === members.length ? "all " : ""}${plural(inPr.length, "commit")}`,
    }],
  }] : [];
  return {
    ...row,
    ...some("notes", [
      ...notes.filter(({ text }) => !QUEUED.test(text ?? "")),
      ...note(owns && inPr && beyond.n ? `${beyond.n}${beyond.atLeast ? "+" : ""} queued` : undefined),
    ]),
    ...some("gaps", owns ? distinct([...gaps, ...(behind.atLeast ? [gapOf(fork, "queue")] : []), ...unjudged(input, outside)]) : gaps),
    ...some("groups", [
      ...groups.filter(({ id }) => id !== "needs" && id !== "queued"), ...held,
      ...(owns ? commitGroups(input, outside, at.read.queue === "partial") : []),
    ]),
    ...some("also", links ? also.filter(({ url }) => url !== pull.url) : also),
    ...(owns ? { ids: [...(row.ids ?? []), `upstream:${fork}`, `upstream:queued:${fork}`] } : {}),
  };
}

type Claim = { sections: TabSection[]; moving: TabSection | undefined };

/** Overview's rows at the sync's stations, with every queued commit under one of them. */
function actions(input: ViewInput, members: readonly ForkMember[], needs: readonly ServiceSection[], work: Work): Claim {
  const { fork, waits, requests, at, facts, reads, line } = input;
  const entries = members.filter(({ member }) => STATIONS.has(member?.station));
  const aliased = (row: ServiceRow): ServiceRow => {
    const ids = (entries.find(({ id }) => id === row.id)?.member?.ids ?? []).filter((id) => id !== row.id);
    return onTab({ ...row, ...some("ids", [...(row.ids ?? []), ...ids]) });
  };
  const claimed = needs.map((section) => {
    const own = entries.filter(({ id }) => section.rows.some((row) => row.id === id));
    return { section, own, rows: section.rows.filter(({ id }) => own.some((entry) => entry.id === id)).map(aliased) };
  }).filter(({ rows }) => rows.length);
  const moving = (work.section?.rows ?? []).filter(({ id }) => work.upstream.has(id)).map(onTab);

  const open = requests.pulls.rows.filter(({ part }) => part === "sync");
  const urlOf = (row: ServiceRow) => entries.find(({ id }) => id === row.id)?.member?.primary?.url ?? row.link?.url;
  const acting = claimed.flatMap(({ rows }) => rows);
  const owners = new Map(open.map((request) => [request.url, [...acting, ...moving].find((row) => urlOf(row) === request.url)?.id ?? request.route]));
  const passive = open.filter(({ url, route }) => owners.get(url) === route).map((request) => ({
    ...openRow(input, request, !requests.pulls.read), from: "pulls" as const,
  }));
  const titles = new Map([
    ...acting.filter(({ part }) => part === "Sync PR").map((row): [string, string] => [row.id, requests.record.get(urlOf(row) ?? "")?.title ?? row.what]),
    ...open.map(({ url, title }): [string, string] => [owners.get(url) ?? url, title]),
  ]);

  const syncing = ({ part }: ServiceRow) => part === UPSTREAM.part;
  const known = at.read.queue !== "not read";
  const waiting = known && (waits.outside.length > 0 || (at.read.queue === "partial" && !waits.members.length));
  const owner = !known ? undefined : acting.find((row) => syncing(row) && !row.held) ?? moving.find(({ id, due }) => due && id.startsWith("automation:sync:"));
  const pull = open.find(({ url }) => url === input.upFork.syncPr?.url) ?? open[0];
  const made = (held: boolean): ServiceRow => ({
    id: `upstream:queued:${fork}`, part: UPSTREAM.part, icon: UPSTREAM.icon, what: waits.outside.length ? plural(waits.outside.length, "commit") : "Upstream sync",
    status: [{ count: held ? count(waits.members.length) : waits.behind, word: "behind" }],
    ...(held ? { ids: [`upstream:${fork}`], held: true as const, groups: commitGroups(input, waits.outside) } : {}),
  });
  const own = (row: ServiceRow): ServiceRow =>
    titles.has(row.id) ? pullRow(input, row, titles.get(row.id) ?? row.what)
      : syncing(row) ? queueRow(input, row, pull, row.id === owner?.id) : row;

  const sections = claimed.map(({ section, own: kept, rows }): TabSection => {
    const held = rows.filter((row) => row.held);
    const band = heldBand(input, kept).held;
    return {
      id: section.id, label: section.label, rows: rows.filter((row) => !row.held).map(own),
      ...(held.length && band ? { held: [{ ...band, rows: held.map(own) }] } : {}),
    };
  });
  const flying = [
    ...moving.filter(({ due }) => !due).map(own),
    ...passive.filter(({ held }) => !held).map(({ from: _, ...row }) => own(row)),
    ...(waiting && !owner ? [queueRow(input, made(false), pull, true)] : []),
    ...moving.filter(({ due }) => due).map(own),
  ];
  const kept = at.read.queue === "not read" && waits.members.length > 0;
  const { at: from } = readOf(facts.upstream, reads.upstream, ({ source }) => source === line.fork.upstream, true);
  const held: Held = [
    ...heldGroups(input, passive.filter((row) => row.held).map((row) => ({ ...own(row), from: row.from }))),
    ...(kept ? [{ text: "Upstream queue not read", ...(from ? { at: from } : {}), rows: [made(true)] }] : []),
  ];
  return {
    sections,
    moving: flying.length || held.length
      ? { id: "moving", label: "Automation", rows: flying, ...(held.length ? { held } : {}) } : undefined,
  };
}

/** One merge request: its readiness, then what the next sync would do with it. */
function changeRow({ fork, at }: ViewInput, { id, title, at: moved, link, readiness = "not read", effect, diff, read }: UpstreamMember): ServiceRow {
  const unsaid = [
    ...(readiness === "not read" ? ["merge status not read"] : []), ...(effect === "not read" ? ["effect not read"] : []),
  ];
  const gaps = [
    ...(readiness === "not read" ? [gapOf(fork, "status")] : []),
    ...(at.read.filter !== "read" ? [gapOf(fork, "filter")] : []),
    ...(diff !== "read" ? [gapOf(fork, "mrDiffs")] : []),
  ];
  return {
    id, part: "Merge request", icon: "pr", what: plainText(title),
    ...some("notes", unsaid.flatMap(note)),
    status: [
      { count: ONE, word: SHOWN.includes(readiness) && readiness !== "not read" ? readiness : "open" },
      ...(EFFECTS.has(effect) ? [{ count: ONE, word: effect }] : []),
    ],
    ...some("gaps", gaps), link, at: moved,
    ...(read ? {} : { held: true as const }),
  };
}

const FOLDS = Object.freeze({ draft: "drafts", quiet: "no update in 30d" });

/** Every open merge request once: the readiest first, then drafts and quiet ones as a row each. */
function openSection(input: ViewInput): TabSection | undefined {
  const { fork, line, changes, at, facts, reads } = input;
  const { upstream } = line.fork;
  const rowsOf = (members: readonly UpstreamMember[]): ServiceRow[] => {
    const of = (readiness: Readiness) =>
      members.filter((member) => member.readiness === readiness).sort(newestFirst).map((member) => changeRow(input, member));
    const held = members.some(({ read }) => !read);
    const fold = (readiness: keyof typeof FOLDS): ServiceRow[] => {
      const rows = of(readiness).map((row) => ({ ...row, notes: [...(row.notes ?? []), ...row.status.slice(1).map(({ word }) => ({ text: word }))] }));
      return rows.length ? [{
        id: `open:${readiness}`, part: "Merge requests", icon: "pr", what: FOLDS[readiness],
        status: [{ count: count(rows.length, at.read.list === "partial"), word: "open" }],
        link: { kind: "other", label: "GitLab", url: `https://${GITLAB_HOST}/${upstream}/-/merge_requests${readiness === "draft" ? "?draft=yes" : ""}` },
        ...(rows[0]?.at ? { at: rows[0].at } : {}),
        fold: [{ id: readiness, rows: rows.map(({ notes, ...row }) => ({ ...row, ...some("notes", notes) })) }],
        ...(held ? { held: true as const } : {}),
      }] : [];
    };
    return [...SHOWN.flatMap(of), ...fold("draft"), ...fold("quiet")];
  };
  const members = changes.filter(({ stage }) => stage === "open");
  const rows = rowsOf(members.filter(({ read }) => read));
  const kept = rowsOf(members.filter(({ read }) => !read));
  const whole = at.read.list === "read";
  if (whole && !rows.length) return undefined;
  const { at: from } = readOf(facts.radar, reads.radar, ({ source, object }) => source === upstream && isMergeRequestListObject(object), true);
  return {
    id: "open", label: "Open upstream", rows,
    ...(whole || kept.length ? {} : { gap: gapOf(fork, "list").text }),
    ...(at.read.list === "partial" && rows.length ? { count: count(members.length, true) } : {}),
    ...(kept.length ? { held: [{ text: "Merge requests not read", ...(from ? { at: from } : {}), rows: kept }] } : {}),
  };
}

/** One row for each sync PR merged in the last 14 days, and how far back they were read. */
function syncedSection(input: ViewInput): TabSection | undefined {
  const { fork, now, requests: { past }, syncs } = input;
  const to = now.getTime();
  const from = to - 14 * DAY;
  const recent = syncs.filter(({ done: { at } }) => Date.parse(at) >= from && Date.parse(at) <= to);
  const rows = recent.map(({ done, range, unread }, index): ServiceRow => {
    const groups = range ? rangeGroups(fork, range.commits) : [{ id: "range", items: [{ id: "range", lead: "Range", title: unread }] }];
    const lead = range && groups[0]?.items[0];
    const gaps = [
      ...(past.read ? [] : [gapOf(fork, "history")]),
      ...(range?.commits.some(({ merge }) => merge === undefined) ? [gapOf(fork, "parents")] : []),
      ...(unread && unread !== "not asked for" ? [{ ...gapOf(fork, "range"), text: `${gapOf(fork, "range").text}, ${unread}` }] : []),
    ];
    return {
      id: `synced:${done.number}`, ids: [...(index ? [] : [`upstream:synced:${fork}`]), done.url],
      part: "Sync PR", icon: "syncPr", what: range ? plural(range.commits.length, "commit") : "range not read",
      ...some("notes", note(lead?.title)),
      status: [{ count: ONE, word: "synced" }], ...some("gaps", gaps),
      link: { kind: "pr", label: `PR #${done.number}`, url: done.url }, at: done.at,
      ...some("groups", groups), ...(past.read ? {} : { held: true as const }),
    };
  });
  const undated = past.rows.some(({ part, end, at, fact }) =>
    part === "sync" && (!end || !at) && !(Date.parse(fact.updatedAt ?? "") < from));
  const whole = past.read && covers(past.since, from) && !undated;
  if (whole && !rows.length) return undefined;
  if (!past.read && rows.length) return {
    id: "synced", label: "Synced", rows: [],
    held: [{ text: "Merged pull requests not read", ...(past.at ? { at: past.at } : {}), rows }],
  };
  const proved = past.read && rows.length ? windowOf([past.since], to) : undefined;
  const window = undated && proved === "14d" ? undefined : proved;
  return {
    id: "synced", label: "Synced", ...(window ? { window } : {}), rows,
    ...(whole ? {} : { gap: `${fork}'s ${past.read && past.since === past.bound ? "older " : ""}merged pull requests` }),
    ...(whole || !rows.length ? {} : { count: count(rows.length, true) }),
  };
}

/** The lifecycle runs whose unread result hides a gate red on the environment alone: from Blocked a failed refresh or upgrade, from To do a reset. */
const LIFECYCLE = Object.freeze({ blocked: ["refresh", "upgrade"], todo: ["reset"] } as const);

/** Whether a lifecycle run this sweep did not read could bring such a gate in beside those drawn. */
function environmentHides(
  { fork, model: { stack }, line, requests, evidence }: ViewInput, kind: keyof typeof LIFECYCLE, drawn: ReadonlySet<string>,
): boolean {
  const unread = evidence.gaps.some(({ text }) => text === "environment") ||
    LIFECYCLE[kind].some((run) => stack.unread.includes(run) || stack.retainedFrom?.[run] !== undefined);
  return unread && Object.entries({ gate1: line.syncPr, gate2: line.cascadePr }).some(([gate, own]) =>
    own && !drawn.has(`${gate}:${fork}`) && !requests.finished(own.pr.url) &&
    own.failures.some(({ cls }) => cls === "ENV") && own.failures.every(({ cls }) => cls === "ENV" || cls === "POLICY"));
}

type Addressed = Pick<ServiceRow, "id" | "ids">;
/** Each row under its own id and the aliases that are no other row's. */
function addressed(sections: readonly TabSection[]): TabSection[] {
  const rows = sections.flatMap((section) => [...section.rows, ...(section.held ?? []).flatMap((group) => group.rows)]);
  const all: Addressed[] = [...rows, ...rows.flatMap(({ fold }) => (fold ?? []).flatMap((group) => group.rows))];
  const uses = new Map<string, number>();
  for (const id of all.flatMap((row) => [...new Set([row.id, ...(row.ids ?? [])])])) uses.set(id, (uses.get(id) ?? 0) + 1);
  const alone = (row: ServiceRow): ServiceRow => {
    const { ids = [], ...rest } = row;
    return { ...rest, ...some("ids", [...new Set(ids)].filter((id) => id !== row.id && uses.get(id) === 1)) };
  };
  return sections.map((section) => ({
    ...section, rows: section.rows.map(alone),
    ...(section.held ? { held: section.held.map((group) => ({ ...group, rows: group.rows.map(alone) })) } : {}),
  }));
}

/** Upstream: the Upstream place for one fork, from the place's one classification and Overview's own rows. */
export function upstreamPage(input: ViewInput, members: readonly ForkMember[], needs: readonly ServiceSection[], work: Work): Page {
  const { fork, at, waits, requests, evidence } = input;
  const { sections, moving } = actions(input, members, needs, work);
  const drawn = (...ids: string[]) => new Set(sections.filter(({ id }) => ids.includes(id)).flatMap(({ rows }) => rows.map(({ id }) => id)));
  const unread = at.read.queue === "not read" && !waits.members.length;
  const sum = (id: TabSection["id"]) => sections.filter((section) => section.id === id)
    .flatMap(({ rows }) => rows).reduce((n, { status: [pair] }) => n + (pair?.count.n ?? 0), 0);
  const hides = (kind: keyof typeof HIDES) => evidence.gaps.some(({ text }) => HIDES[kind].has(text)) ||
    !requests.pulls.whole || !requests.issues.whole;
  const predicted = at.read.queue === "read" && (!waits.members.length ||
    (at.read.filter === "read" && waits.members.every(({ diff }) => diff === "read")));
  return {
    chip: {
      blocked: { n: sum("blocked"), atLeast: hides("blocked") || environmentHides(input, "blocked", drawn("blocked")) },
      todo: { n: sum("waiting"), atLeast: hides("todo") || !predicted || environmentHides(input, "todo", drawn("blocked", "waiting")) },
      queued: waits.beyond,
    },
    sections: addressed([
      ...sections, moving ?? [],
      unread ? { id: "queue" as const, label: "Upstream queue", gap: gapOf(fork, "queue").text, rows: [] } : [],
      openSection(input) ?? [], syncedSection(input) ?? [],
    ].flat()).map(inWords),
  };
}
