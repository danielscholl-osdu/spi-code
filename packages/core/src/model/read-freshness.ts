// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { SECURITY_EVERY_MS, SWEEP_MS } from "../config.js";
import type { ReadRecord } from "../evidence/index.js";
import type { AlertSource, AlertSources, CodeAlertFact, DependencyAlertFact, Facts, RepoAlerts } from "../facts.js";
import type { SweepReads } from "../sweep/index.js";
import { deferred } from "../upstream/source-read.js";

export function inFlightReadFresh(
  area: "runs" | "github",
  repo: string | undefined,
  facts: Pick<Facts, "runs" | "github">,
  reads?: SweepReads,
): boolean {
  if (!repo || facts[area].error !== undefined) return false;
  return !reads?.[area]?.some((read) =>
    read.failure !== undefined && (area === "runs"
      ? read.source === repo && read.object === "fork-runs"
      : read.object === repo),
  );
}

/** Whether the newest of these reads is at most two sweeps old at `now`; one dated ahead of it proves nothing. */
export function readLately(now: Date, ...reads: (string | null | undefined)[]): boolean {
  const age = now.getTime() - Math.max(...reads.map((at) => Date.parse(at ?? "")).filter(Number.isFinite));
  return age >= 0 && age <= 2 * SWEEP_MS;
}

/**
 * Whether a fork's main runs were read lately enough to call its merge settled: the last sweep to read them did not
 * fail, and that read or a later one-minute rollout read, which writes no record when it works, is recent at `now`.
 */
export function mainRunsRead(
  repo: string, facts: Pick<Facts, "runs" | "github" | "rolloutRead">, now: Date, reads?: SweepReads,
): boolean {
  if (!inFlightReadFresh("runs", repo, facts, reads)) return false;
  if (!reads) return true;
  const own = reads.runs?.filter((read) => read.source === repo && read.object === "fork-runs") ?? [];
  return own.every((read) => !read.inferred && read.retainedFrom === undefined) &&
    readLately(now, ...own.map((read) => read.observedAt), facts.rolloutRead?.forks[repo]?.readAt);
}

/** How a repository's open list was read: whole, cut short, not read, or kept from an earlier read. */
export type ListRead =
  | { kind: "complete" }
  | { kind: "capped" }
  | { kind: "unread" }
  | { kind: "retained"; at: string };

/** Stale by envelopeOf's bound when the sweep ended, so a saved snapshot reads the same however late it is opened. */
export function oldRead(read: Pick<ReadRecord, "observedAt">, intervalMs: number, { sweep }: Pick<Facts, "sweep">, now: Date): boolean {
  const at = sweep ? Date.parse(sweep.at) + sweep.ms : now.getTime();
  return at - Date.parse(read.observedAt) > 2 * intervalMs;
}

/** From the list's own read alone: rows held with none, or with one that failed or is old, are kept from earlier. */
export function openListRead(
  repo: string,
  list: "pulls" | "issues",
  facts: Pick<Facts, "github" | "sweep">,
  now: Date,
): ListRead {
  const github = facts.github.data?.repos[repo];
  if (!github) return { kind: "unread" };
  const key = list === "pulls" ? "pullRequests" : "issues";
  const own = facts.github.data?.lists?.[repo]?.[key];
  const record = facts.github.data?.programReads?.[repo]?.[key] ?? own?.read;
  if (!record || facts.github.error !== undefined || record.failure !== undefined || oldRead(record, SWEEP_MS, facts, now)) {
    const at = !record ? facts.github.at : record.failure === undefined ? record.observedAt : record.retainedFrom;
    return at ? { kind: "retained", at } : { kind: "unread" };
  }
  if (own) {
    if (!own.data) return { kind: "unread" };
    // A fork keeps its whole record when any list fails, so a list read now can sit beside older rows.
    const held = new Set((list === "pulls" ? github.prs : github.issues).map(({ number }) => number));
    if (held.size !== own.data.rows.length || own.data.rows.some(({ number }) => !held.has(number)))
      return { kind: "retained", at: facts.github.at ?? own.read.observedAt };
    return own.data.total === own.data.rows.length ? { kind: "complete" } : { kind: "capped" };
  }
  const [unread, total, rows] = list === "pulls"
    ? [github.prsUnread, github.openPrs, github.prs.length]
    : [github.issuesUnread, github.openIssues, github.issues.length];
  if (unread) return { kind: "unread" };
  return total === undefined || total === rows ? { kind: "complete" } : { kind: "capped" };
}

/** The open lists of one repository, and how each was read; hidden is one GitHub does not show this token, or off. */
export type OpenList = "dependabot" | "code" | "pulls" | "issues";
export type OpenRead = ListRead["kind"] | "hidden";
export type OpenReads = Readonly<Record<OpenList, OpenRead>>;

/** Whether these lists may say they hold none: only where every one of them was lately read whole. */
export const mayBeNone = (reads: OpenReads, ...lists: readonly OpenList[]): boolean =>
  lists.every((list) => reads[list] === "complete");

/** One scanner's list in one repository: its open alerts, how they were read, and when, for rows kept from an earlier read. */
export interface AlertList<T> {
  read: OpenRead;
  rows?: T[];
  record?: ReadRecord;
  at?: string;
}

export interface AlertLists {
  dependabot: AlertList<DependencyAlertFact>;
  code: AlertList<CodeAlertFact>;
}

/** Whether a list's rows are this sweep's, whole or in part; rows held in any other state are an earlier read's. */
export const readNow = (read: OpenRead): boolean => read === "complete" || read === "capped";

/** A repository's alert lists, each by its own read; a store with none holds the combined rows as history. */
export function alertLists(
  repo: string, facts: Pick<Facts, "security" | "securitySources" | "sweep">, now: Date, reads?: SweepReads,
): AlertLists {
  const own = facts.securitySources?.[repo];
  if (!own) {
    const held = facts.security.data?.[repo];
    const record = reads?.security?.find(({ source, object }) => source === repo && object === "security");
    const at = record ? record.retainedFrom ?? (record.failure === undefined ? record.observedAt : undefined) : facts.security.at;
    const history = <T>(rows: T[] | undefined): AlertList<T> =>
      ({ read: "unread", ...(record ? { record } : {}), ...(rows ? { rows, ...(at ? { at } : {}) } : {}) });
    return { dependabot: history(held?.dependabot), code: history(held?.code) };
  }
  const list = <T>({ read: record, hidden, rows }: AlertSource<T>): AlertList<T> => {
    if (hidden || !rows) return { read: hidden ? "hidden" : "unread", record };
    const kept = record.retainedFrom ?? (oldRead(record, SECURITY_EVERY_MS, facts, now) ? record.observedAt : undefined);
    if (kept) return { read: "retained", rows, record, at: kept };
    const whole = record.failure === undefined && record.completeness.kind === "complete" && !deferred(reads?.security);
    return { read: whole ? "complete" : "capped", rows, record };
  };
  return { dependabot: list(own.dependabot), code: list(own.code) };
}

/** When the alerts held from a list were read. */
export const listAt = ({ at, record, rows }: AlertList<unknown>): string | undefined =>
  at ?? (rows ? record?.observedAt : undefined);

/** The security area's reads as its lists' own, for each repository's combined record and for a failure of them all. */
export function alertReads(
  sources: Facts["securitySources"], records: readonly ReadRecord[],
): readonly ReadRecord[] {
  const reads = (own: AlertSources) => [own.dependabot.read, own.code.read];
  // A whole-area throw rewrites the previous roster's records. The lists cover this sweep's roster.
  if (sources && records.length && records.every((record) => record.failure !== undefined))
    return [...Object.values(sources).flatMap(reads), ...records.filter((record) => deferred([record]))];
  return records.flatMap((record) => {
    const own = record.object === "security" ? sources?.[record.source] : undefined;
    return own ? reads(own) : [record];
  });
}

/** The alerts to draw from a repository's lists, whatever their read. */
export const openAlerts = ({ dependabot, code }: AlertLists): RepoAlerts => ({
  ...(dependabot.rows ? { dependabot: dependabot.rows } : {}), ...(code.rows ? { code: code.rows } : {}),
});
