// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CanWaitCause, CanWaitCauses } from "@spi-code/contracts";
import { z } from "zod";
import type { ProgramPrGate } from "../model/queue.js";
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
  label: string;
  url: string;
  title: string;
  since?: string | undefined;
  count?: number;
  package?: { ecosystem: string; name: string };
  rule?: string;
  gate?: ProgramPrGate;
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
  const words = entries.map(({ package: pkg, title }) => {
    const group = kind === "dependabot" ? GROUP_BUMP.exec(title)?.[1] : undefined;
    return pkg?.name ?? (group ? `${group} group` : plainText(title));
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
    const groups = [...grouped(entries, (entry) => entry.repo).values()];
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
      id, kind, headline: headline(title), count: countOf(programOnly ? entries : counted),
      forkCount: new Set(counted.map(({ repo }) => repo)).size,
      ...(oldest ? { age: age(oldest, now) } : {}),
      forks: groups.map((members) => ({
        fork: members[0].fork, group: members[0].group, count: countOf(members),
        ...(members[0].notRead ? { notRead: true as const } : {}),
        objects: members.map(({ id, url, label, since, count, gate }) => ({
          id, url, label, age: age(since, now), count: count ?? 1,
          ...(marked.has(kind) && OpenedAtSchema.safeParse(since).success ? { since } : {}),
          ...(gate ? { gate } : {}),
        })),
      })),
    };
  };
  const singular = (kind: "other" | "issue") =>
    [...grouped(objects[kind], ({ title }) => normalized(title))].flatMap(([key, entries]) => {
      const first = entries[0];
      if (!first) return [];
      const row = make(kind, `${kind}:${encodeURIComponent(key)}`, first.title, entries);
      return [{ row, oldest: Math.min(...entries.map(({ since }) => when(since))) }];
    });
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
    rows.push({ ...make("dependabot", "dependabot", "Dependabot PRs", objects.dependabot), packages: sharedPackages(objects.dependabot), remainder: remainders.dependabot });
  rows.push(...programRows("dependabot"));
  rows.push(...[...singular("other"), ...singular("issue")].sort((a, b) =>
    b.row.forkCount - a.row.forkCount || a.oldest - b.oldest || byName(a.row.id, b.row.id),
  ).map(({ row }) => row));
  rows.push(...programRows("other"), ...programRows("issue"));
  if (objects.alert.length)
    rows.push({ ...make("alert", "alert", "High alerts", objects.alert), place: "security",
      rules: topRules(objects.alert.filter(({ group }) => group === "fork")) });
  return { rows, notRead };
}
