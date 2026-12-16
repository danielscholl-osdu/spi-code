// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { IssueFact } from "../../facts.js";
import { failedChecks, prVerdict } from "../../model/checks.js";
import { parseBump } from "../../model/repos.js";
import { SUMMARY_JOB } from "../../model/rerun-rule.js";
import { needsHuman } from "../../model/work.js";
import { plainText } from "../../readings/index.js";
import { gateOf } from "../pr-gate.js";
import { branchWord } from "../service-work.js";
import type { ServiceRow, ServiceView } from "./contract.js";
import type { HeldSource } from "./evidence.js";
import type { ViewInput } from "./index.js";
import { type Done, type DoneList, LOOKS, type Open, PART_ORDER } from "./requests.js";

export type TabSection = NonNullable<ServiceView["work"]>["sections"][number];
type Fold = NonNullable<ServiceRow["fold"]>[number];
type Child = Fold["rows"][number];
type Item = NonNullable<ServiceRow["groups"]>[number]["items"][number];
type Group = Pick<Fold, "id" | "label" | "count"> & { rows: readonly Child[] };

const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const ONE = Object.freeze({ n: 1, atLeast: false });
const time = (at: string | undefined) => Date.parse(at ?? "");
export const dated = (at: string | undefined) => (Number.isFinite(time(at)) ? { at } : {});
export const newest = (a: Pick<Child, "at" | "id">, b: Pick<Child, "at" | "id">) =>
  (time(b.at) || 0) - (time(a.at) || 0) || a.id.localeCompare(b.id);
const item = (lead: string, title: string | undefined): Item[] => (title ? [{ id: lead.toLowerCase(), lead, title }] : []);
const linkOf = ({ route, number, url }: Pick<Open, "route" | "number" | "url">): NonNullable<ServiceRow["link"]> =>
  route.startsWith("pulls") ? { kind: "pr", label: `PR #${number}`, url } : { kind: "issue", label: `Issue #${number}`, url };

/** What the old tabs and folds called it: their saved links and the flow's targets still resolve. */
const aliases = ({ url, part }: Pick<Open, "url" | "part">): string[] =>
  [url, `can:${part === "release" ? "releases" : "repositories"}:${url}`];

function issueItems(issue: IssueFact): Item[] {
  return [
    ...item("Author", issue.author ?? "not read"), ...item("Labels", issue.labels.join(", ")),
    ...item("Halt", issue.halt && plainText(issue.halt)),
  ];
}

/** An open request's row where no Today member speaks for it. */
export function openRow({ line }: ViewInput, open: Open, held: boolean): Child {
  const { route, title, part, pr, issue } = open;
  const { one, icon } = LOOKS[part];
  const gate = pr && gateOf(pr, pr.url === line.cascadePr?.pr.url);
  const red = !!pr && prVerdict(pr) === "red";
  const failed = red ? [...new Set(failedChecks(pr).map(({ name }) => name))].filter((name) => name !== SUMMARY_JOB).join(", ") : "";
  const notes = (pr ? [gate, failed] : [issue.labels.join(", ")]).flatMap((text) => (text ? [{ text }] : []));
  return {
    id: route, ids: aliases(open), part: one, icon, what: title,
    ...(notes.length ? { notes } : {}),
    status: [{ count: ONE, word: "open" }, ...(red ? [{ count: ONE, word: "failing" }] : [])],
    link: linkOf(open), ...dated((pr ?? issue).createdAt),
    ...(issue ? { groups: [{ id: "issue", items: issueItems(issue) }] } : {}),
    ...(held ? { held: true as const } : {}),
  };
}

const rank = ({ part, issue }: Open) => [PART_ORDER.indexOf(part), issue && needsHuman(issue) ? 0 : 1];
/** Backlog's order: by part, an issue that waits on a person first, then newest. */
export const inOrder = (a: Open, b: Open) => {
  const [[partA = 0, humanA = 0], [partB = 0, humanB = 0]] = [rank(a), rank(b)];
  return partA - partB || humanA - humanB || b.number - a.number;
};

/** Several requests of one part as the one row that folds them, dated by its newest or its oldest. */
export function foldRow(
  id: string, part: Open["part"], groups: readonly Group[], what: string, status: ServiceRow["status"],
  dating: "newest" | "oldest" = "newest",
): ServiceRow {
  const rows = groups.flatMap((group) => group.rows);
  const at = dating === "oldest" ? oldestOf(rows.map((row) => row.at)) : [...rows].sort(newest)[0]?.at;
  return {
    id, part: LOOKS[part].many, icon: LOOKS[part].icon, what, status,
    ...(at ? { at } : {}),
    fold: groups.filter((group) => group.rows.length).map((group) => ({ ...group, rows: [...group.rows] })),
    ...(rows.every(({ held }) => held) ? { held: true as const } : {}),
  };
}

/** The packages a fold's bumps name, else the requests' numbers. */
export function foldWhat(part: Open["part"], requests: readonly Pick<Open, "number" | "title">[]): string {
  const said = [...new Set(requests.map(({ number, title }) =>
    (part === "dependabot" ? parseBump(title)?.package.split(":").at(-1) : undefined) ?? `#${number}`))];
  return said.length > 4 ? `${said.slice(0, 3).join(", ")} and ${said.length - 3} more` : said.join(", ");
}

function doneItems(done: Done, tracker: Open | undefined): Item[] {
  const { fact } = done;
  const items = "head" in fact
    ? [...item("Author", fact.author ?? "not read"), ...item("Branch", `${fact.head} into ${branchWord(fact.base)}`)]
    : issueItems(fact);
  return tracker ? [...items, { id: "issue", title: "Tracking issue", link: linkOf(tracker) }] : items;
}

type Ended = Done & { end: "merged" | "closed"; at: string };
function doneRow(done: Ended, held: boolean, tracker: Open | undefined): Child {
  const { route, title, part, end, at } = done;
  return {
    id: route, ids: [...aliases(done), ...(tracker ? [tracker.route, ...aliases(tracker)] : [])],
    part: LOOKS[part].one, icon: LOOKS[part].icon, what: title,
    status: [{ count: ONE, word: end, ...(end === "merged" ? { tone: "ok" as const } : {}) }],
    link: linkOf(done), at, groups: [{ id: "request", items: doneItems(done, tracker) }],
    ...(held ? { held: true as const } : {}),
  };
}

export type Past = DoneList & { source: string; heldAs: string };
/** The merges and closes in the window that are proved to have a finish. */
export const within = (rows: readonly Done[], from: number, to: number): Ended[] =>
  rows.filter((done): done is Ended => !!done.end && !!done.at && time(done.at) >= from && time(done.at) <= to);

/** What finished in the window as one row for each part, folded when there are several. */
function doneRows(list: Past, from: number, to: number, trackers: ReadonlyMap<string, Open>): ServiceRow[] {
  const rows = within(list.rows, from, to);
  const missing = !covers(list.since, from);
  return PART_ORDER.flatMap((part): ServiceRow[] => {
    const own = rows.filter((done) => done.part === part);
    const atLeast = (end: Ended["end"]) => missing ||
      list.rows.some((done) => done.part === part && (done.end ? done.end === end && !done.at : true));
    const children = own.map((done) => ({ done, row: doneRow(done, !list.read, trackers.get(done.url)) }))
      .sort((a, b) => newest(a.row, b.row));
    const [only] = children;
    if (!only) return [];
    if (children.length === 1 && !atLeast(only.done.end)) return [only.row];
    const ends = (["merged", "closed"] as const).map((end) => ({ end, rows: children.filter(({ done }) => done.end === end).map(({ row }) => row) }))
      .filter((group) => group.rows.length);
    const count = (group: (typeof ends)[number]) => ({ n: group.rows.length, atLeast: atLeast(group.end) });
    return [foldRow(
      `activity:${part}`, part,
      ends.map((group) => ({
        id: group.end, rows: group.rows,
        ...(ends.length > 1 ? { label: group.end === "merged" ? "Merged" : "Closed", count: count(group) } : {}),
      })),
      foldWhat(part, children.map(({ done }) => done)),
      ends.map((group) => ({ count: count(group), word: group.end, ...(group.end === "merged" ? { tone: "ok" as const } : {}) })),
    )];
  });
}

/** A list at its cap may have left out what ties with its oldest row. */
export const covers = (since: string | null | undefined, from: number) =>
  since === null || (since !== undefined && time(since) < from);

export function windowOf(bounds: readonly (string | null | undefined)[], length: "24h" | "14d", now: number): string | undefined {
  const from = now - (length === "14d" ? 14 : 1) * DAY;
  if (bounds.every((since) => covers(since, from))) return length;
  if (bounds.includes(undefined)) return undefined;
  const oldest = Math.max(...bounds.flatMap((since) => since ?? []).map(time));
  const proved = now - oldest - 1;
  const hours = Math.floor(proved / HOUR);
  const minutes = Math.floor(proved / 60_000);
  if (minutes < 1) return undefined;
  if (hours < 1) return `${minutes}m`;
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export type RunList = { rows: ServiceRow[]; read: boolean; at: string | undefined; since: string | null | undefined };
/** Activity over its window: each list's own rows, and what each did not cover. */
export function activity(
  { fork, now }: Pick<ViewInput, "fork" | "now">, length: "24h" | "14d", lists: readonly Past[],
  trackers: ReadonlyMap<string, Open>, runs: readonly RunList[] = [],
): TabSection | undefined {
  const to = now.getTime();
  const from = to - (length === "14d" ? 14 : 1) * DAY;
  const drawn = [
    ...lists.map((list) => ({
      ...list, rows: doneRows(list, from, to, trackers),
      short: !covers(list.since, from) ? `older ${list.source}`
        : list.rows.some(({ end, at }) => !end || !at) ? `${list.source.replace(/s$/, "")} times` : undefined,
    })),
    ...runs.map((list) => ({ ...list, source: "runs", heldAs: "Runs", short: covers(list.since, from) ? undefined : "older runs" })),
  ];
  const gaps = drawn.flatMap(({ read, source, short }) => (read ? short ?? [] : source));
  const rows = drawn.flatMap((list) => (list.read ? list.rows : [])).sort(newest);
  const held = drawn.filter((list) => !list.read && list.rows.length).map((list) => ({
    text: `${list.heldAs} not read`, ...(list.at ? { at: list.at } : {}), rows: [...list.rows].sort(newest),
  }));
  if (!rows.length && !held.length && !gaps.length) return undefined;
  const window = drawn.every(({ read }) => read) ? windowOf(drawn.map(({ since }) => since), length, to) : undefined;
  return {
    id: "history", label: "Activity", ...(window ? { window } : {}),
    ...(gaps.length ? { gap: `${fork}'s ${gaps.join(" and ")}` } : {}),
    rows, ...(held.length ? { held } : {}),
  };
}

/** Held rows grouped under what each was kept from, its band naming the source and the read it shows. */
export function heldGroups(
  { evidence }: Pick<ViewInput, "evidence">, rows: readonly (ServiceRow & { from: HeldSource })[],
): NonNullable<TabSection["held"]> {
  return [...new Set(rows.map(({ from }) => from))].map((from) => {
    const { word, at } = evidence.held[from];
    return {
      text: `${word.charAt(0).toUpperCase()}${word.slice(1)} not read`, ...(at ? { at } : {}),
      rows: rows.filter((row) => row.from === from).map(({ from: _, ...row }) => row),
    };
  });
}

export const oldestOf = (times: readonly (string | undefined)[]) =>
  times.filter((at): at is string => Number.isFinite(time(at))).sort((a, b) => time(a) - time(b))[0];
