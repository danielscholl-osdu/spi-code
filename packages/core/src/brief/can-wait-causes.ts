// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CanWaitCause, CanWaitCauses } from "@spi-code/contracts";
import { z } from "zod";
import type { ProgramPrGate } from "../model/queue.js";
import type { AlertGroup, RepoRow, SeverityPart } from "../model/repos.js";
import { plainText } from "../readings/index.js";
import { age } from "../util.js";
import { sentenceHeadline } from "./headline.js";

type CauseKind = CanWaitCause["kind"];
export type CauseObject = {
  id: string;
  repo: string;
  fork: string;
  group: NonNullable<CanWaitCause["forks"][number]["group"]>;
  notRead?: true;
  putOff?: true;
  label: string;
  url: string;
  title: string;
  since?: string | undefined;
  count?: number;
  /** Of an alert: it stands for criticals upstream has to fix. */
  critical?: true;
  package?: { ecosystem: string; name: string };
  rule?: string;
  gate?: ProgramPrGate;
  what?: string;
};

/** How a program repository's kind was read: whole, a lower bound, not at all, or kept from an earlier read. */
export type ProgramRead =
  | { kind: "complete" }
  | { kind: "partial" }
  | { kind: "unread" }
  | { kind: "retained"; at: string };

/** One program repository's open objects, by the same kinds a fork's go to, and how each kind was read. */
export type ProgramObjects = {
  repository: string;
  name: string;
  home: NonNullable<CanWaitCause["home"]>;
  read: Readonly<Record<Exclude<CauseKind, "alert">, ProgramRead>>;
  objects: Readonly<Record<Exclude<CauseKind, "alert">, readonly CauseObject[]>>;
};

const OpenedAtSchema = z.iso.datetime({ offset: true });

/** The kinds whose objects carry when they opened, for the window's new mark. */
const MARKED: ReadonlySet<CauseKind> = new Set(["dependabot", "other"]);
/** A program repository's row marks its release PRs too. */
const PROGRAM_MARKED: ReadonlySet<CauseKind> = new Set(["release", "dependabot", "other"]);
const PROGRAM_NAMES = Object.freeze({ release: "Release PRs", dependabot: "Dependabot PRs", other: "Other PRs", issue: "Issues" } as const);
const CONVENTIONAL_PREFIX = /^[\p{L}][\p{L}\d_-]*(?:\([^()\r\n]+\))?!?:\s/u;

const GROUP_BUMP = /\bbump the (\S+) group\b/i;
/** What a program row's objects are: a bump's package or group, else the title. */
function programDetail(kind: Exclude<CauseKind, "alert">, entries: readonly CauseObject[]): string | undefined {
  const words = entries.map(({ package: pkg, title, what }) => {
    const group = kind === "dependabot" ? GROUP_BUMP.exec(title)?.[1] : undefined;
    return pkg?.name ?? (group ? `${group} group` : what ?? plainText(title));
  });
  return words.length ? [...new Set(words)].join(" · ") : undefined;
}

const normalized = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
const when = (at: string | undefined) => {
  const time = Date.parse(at ?? "");
  return Number.isFinite(time) ? time : Infinity;
};
const byName = (a: string, b: string) => a.localeCompare(b, "en");
const countOf = (objects: readonly CauseObject[]) =>
  objects.reduce((sum, object) => sum + (object.count ?? 1), 0);

function grouped<T>(objects: readonly T[], keyOf: (object: T) => string): Map<string, [T, ...T[]]> {
  const groups = new Map<string, [T, ...T[]]>();
  for (const object of objects) {
    const key = keyOf(object);
    const group = groups.get(key);
    if (group) group.push(object);
    else groups.set(key, [object]);
  }
  return groups;
}

function headline(title: string): string {
  const text = plainText(title);
  const words = text.split(/\s+/);
  const clipped = words.length > 12 ? `${words.slice(0, 11).join(" ")}…` : words.join(" ");
  return CONVENTIONAL_PREFIX.test(text) ? clipped : sentenceHeadline(clipped);
}

function sharedPackages(
  objects: readonly CauseObject[],
): NonNullable<CanWaitCause["packages"]> {
  const named = objects.flatMap(({ package: pkg, fork, group, notRead }) =>
    pkg && group === "fork" && !notRead ? [{ ...pkg, fork }] : []);
  return [...grouped(named, ({ ecosystem, name }) => JSON.stringify([ecosystem, name])).values()]
    .flatMap(([pkg, ...rest]) => {
      if (!pkg) return [];
      const forks = [...new Set([pkg, ...rest].map(({ fork }) => fork))];
      return forks.length > 1 ? [{ ecosystem: pkg.ecosystem, name: pkg.name, forks }] : [];
    })
    .sort((a, b) => byName(a.ecosystem, b.ecosystem) || byName(a.name, b.name));
}

function topRules(objects: readonly CauseObject[]): CanWaitCause["rules"] {
  const rules = [...grouped(objects, ({ rule, title }) => rule ?? title).values()]
    .flatMap((entries) => {
      const first = entries[0];
      return first ? [{
        name: first.title, alerts: countOf(entries),
        forks: new Set(entries.filter(({ group }) => group === "fork").map(({ fork }) => fork)).size,
      }] : [];
    });
  const most = (field: "alerts" | "forks") => {
    const first = [...rules].sort((a, b) => b[field] - a[field] || byName(a.name, b.name))[0];
    return first ? { name: plainText(first.name), count: first[field] } : undefined;
  };
  const mostAlerts = most("alerts");
  const mostForks = most("forks");
  return mostAlerts && mostForks ? { mostAlerts, mostForks } : undefined;
}

const BUMP = /\bbump (\S+) from (\S+) to (\S+?)(?:\s+in\s+\S+)?\s*$/i;

/** A bump's artifact, family and target from its title: io.netty:netty-all to 4.1.142.Final is netty-all, netty, 4.1.142.Final. */
export function bumpOf(title: string): { artifact: string; family: string; target: string } | undefined {
  const match = BUMP.exec(plainText(title));
  const [, name, , target] = match ?? [];
  if (!name || !target) return undefined;
  const bare = name.replace(/\.version$/i, "");
  const colon = bare.lastIndexOf(":");
  if (colon > 0) {
    const group = bare.slice(0, colon);
    return { artifact: bare.slice(colon + 1), family: group.split(".").at(-1) ?? group, target };
  }
  return { artifact: bare, family: bare.split(".")[0] ?? bare, target };
}

/** Dependabot PRs grouped for the card: one family and target on two or more forks, then the rest. */
function bumpGroups(objects: readonly CauseObject[]) {
  const parsed = objects.map((entry) => ({ entry, bump: bumpOf(entry.title) }));
  const keyed = grouped(parsed.filter(({ bump }) => bump), ({ bump }) => `${bump?.family}\u0000${bump?.target}`);
  const shared = [...keyed.values()]
    .filter((members) => new Set(members.map(({ entry }) => entry.repo)).size > 1)
    .map((members) => ({ label: `${members[0].bump?.family} → ${members[0].bump?.target}`, members }))
    .sort((a, b) => b.members.length - a.members.length || byName(a.label, b.label));
  const inShared = new Set(shared.flatMap(({ members }) => members.map(({ entry }) => entry.id)));
  const rest = parsed.filter(({ entry }) => !inShared.has(entry.id));
  const what = new Map(parsed.map(({ entry, bump }) => [entry.id,
    !bump ? plainText(entry.title) : inShared.has(entry.id) ? bump.artifact : `${bump.artifact} → ${bump.target}`]));
  const groups = [
    ...shared.map(({ label, members }) => ({ label, objects: members.map(({ entry }) => entry.id) })),
    ...(rest.length
      ? [{ ...(shared.length ? { label: "Others" } : {}), objects: rest.map(({ entry }) => entry.id) }]
      : []),
  ];
  return {
    entries: objects.map((entry) => {
      const words = what.get(entry.id);
      return words ? { ...entry, what: words } : entry;
    }),
    groups,
  };
}

export type AlertPart = SeverityPart & { id: string; critical?: true };
/** A group's critical and high alerts as Backlog's objects: a fork's upstream criticals apart from its highs, any other group whole. */
export function alertParts({ repo, group }: Pick<RepoRow, "repo" | "group">, alerts: AlertGroup): AlertPart[] {
  const id = `alert:${repo}:${alerts.id}`;
  const { critical, high } = alerts.severities;
  if (critical && group === "fork" && alerts.owner === "upstream")
    return [{ ...critical, critical: true, id: high ? `${id}:critical` : id }, ...(high ? [{ ...high, id }] : [])];
  const only = critical && high ? undefined : critical ?? high;
  if (only) return [{ ...only, id }];
  if (!critical || !high) return [];
  const since = critical.since && high.since && (when(critical.since) < when(high.since) ? critical.since : high.since);
  return [{ id, count: critical.count + high.count, ...(since ? { since } : {}) }];
}

export function canWaitCauses(
  objects: Readonly<Record<CauseKind, readonly CauseObject[]>>,
  notRead: CanWaitCauses["notRead"],
  remainders: Record<"release" | "dependabot", NonNullable<CanWaitCause["remainder"]>>,
  now: Date,
  program: readonly ProgramObjects[] = [],
): CanWaitCauses {
  const make = (kind: CauseKind, id: string, title: string, entries: readonly CauseObject[],
    own = false): CanWaitCause => {
    const marked = own ? PROGRAM_MARKED : MARKED;
    // One scanner's alerts can be kept beside the other's read now, so a repository can have a group of each.
    const groups = [...grouped(entries, ({ repo, notRead }) => `${repo} ${!!notRead}`).values()];
    const counted = entries.filter(({ group, notRead }) => group === "fork" && !notRead);
    const programOnly = entries.every(({ group }) => group === "program");
    const oldest =
      (own || notRead[kind].length === 0) &&
      entries.every(({ since, group, notRead }) =>
        !!since && group !== "unknown" && !notRead && Number.isFinite(Date.parse(since)),
      )
      ? [...entries].sort((a, b) => Date.parse(a.since ?? "") - Date.parse(b.since ?? ""))[0]?.since
      : undefined;
    return {
      id, kind, headline: headline(title),
      count: countOf(!programOnly ? counted : own ? entries : entries.filter(({ notRead }) => !notRead)),
      forkCount: new Set(counted.map(({ repo }) => repo)).size,
      ...(oldest ? { age: age(oldest, now) } : {}),
      forks: groups.map((members) => ({
        fork: members[0].fork, group: members[0].group, count: countOf(members),
        ...(members[0].notRead ? { notRead: true as const } : {}),
        ...(members[0].putOff ? { putOff: true as const } : {}),
        objects: members.map(({ id, url, label, since, count, gate, what }) => ({
          id, url, label, age: age(since, now), count: count ?? 1,
          ...(marked.has(kind) && OpenedAtSchema.safeParse(since).success ? { since } : {}),
          ...(gate ? { gate } : {}),
          ...(what ? { what } : {}),
        })),
      })),
    };
  };
  // Every fork object of a kind is one row; its card groups them by title.
  const byTitle = (kind: "other" | "issue", title: string) => {
    const entries = objects[kind].map((entry) => ({ ...entry, what: plainText(entry.title) }));
    if (!entries.length) return [];
    const groups = [...grouped(entries, ({ title }) => normalized(title)).values()]
      .map((members) => ({
        label: headline(members[0].title),
        objects: members.map(({ id }) => id),
        forks: new Set(members.map(({ repo }) => repo)).size,
        oldest: Math.min(...members.map(({ since }) => when(since))),
      }))
      .sort((a, b) => b.forks - a.forks || a.oldest - b.oldest || byName(a.label, b.label))
      .map(({ label, objects: ids }) => ({ label, objects: ids }));
    return [{ ...make(kind, kind, title, entries), headline: title, groups }];
  };
  // A list not read whole draws what it showed as a lower bound, or a row of its own that says not read;
  // a list kept from an earlier read draws what it held then, as last known, and counts nothing.
  const programRows = (kind: Exclude<CauseKind, "alert">) => program.flatMap(({ repository, name, home, read, objects }) => {
    const state = read[kind];
    const entries = state.kind === "unread" ? [] : objects[kind];
    if (!entries.length && state.kind === "complete") return [];
    const kept = state.kind === "retained" && entries.length > 0;
    const row = make(kind, `${kind}:${repository}`, PROGRAM_NAMES[kind], entries.map((entry) =>
      state.kind === "complete"
        ? entry
        : {
            ...entry,
            notRead: true as const,
            ...(kept ? { since: undefined, gate: undefined } : {}),
          }), true);
    const detail = programDetail(kind, entries);
    return [{
      ...row, repository, home, ...(detail ? { detail } : {}),
      ...(kept ? { count: 0, retainedFrom: state.at } : {}),
      ...(entries.length ? {} : { forks: [{ fork: name, group: "program" as const, count: 0, notRead: true as const, objects: [] }] }),
    }];
  });
  const rows: CanWaitCause[] = [];
  const hasRemainder = (kind: "release" | "dependabot") => remainders[kind].blocked || remainders[kind].waiting;
  if (objects.release.length || hasRemainder("release"))
    rows.push({ ...make("release", "release", "Release PRs", objects.release), place: "releases", remainder: remainders.release });
  rows.push(...programRows("release"));
  if (objects.dependabot.length || hasRemainder("dependabot"))
  {
    const { entries, groups } = bumpGroups(objects.dependabot);
    rows.push({ ...make("dependabot", "dependabot", "Dependabot PRs", entries), packages: sharedPackages(objects.dependabot), remainder: remainders.dependabot, ...(groups.length ? { groups } : {}) });
  }
  rows.push(...programRows("dependabot"));
  rows.push(...byTitle("other", "Other PRs"), ...byTitle("issue", "Issues"));
  rows.push(...programRows("other"), ...programRows("issue"));
  const alerts = (id: string, title: string, entries: readonly CauseObject[]) => {
    if (entries.length)
      rows.push({ ...make("alert", id, title, entries), place: "security",
        rules: topRules(entries.filter(({ group, notRead }) => group === "fork" && !notRead)) });
  };
  const critical = objects.alert.filter((alert) => alert.critical);
  const high = objects.alert.filter((alert) => !alert.critical);
  alerts("critical", "Critical alerts", critical);
  // A program repository's alerts count only when no fork has any, of either severity.
  if (!critical.length || high.some(({ group }) => group === "fork")) alerts("alert", "High alerts", high);
  return { rows, notRead };
}
