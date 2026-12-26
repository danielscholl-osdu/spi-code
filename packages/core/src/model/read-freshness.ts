// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { SECURITY_EVERY_MS, SWEEP_MS } from "../config.js";
import type { ReadRecord } from "../evidence/index.js";
import type { AlertSource, Facts, RepoAlerts } from "../facts.js";
import type { SweepReads } from "../sweep/index.js";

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

/** How a repository's open list was read: whole, cut short, not read, or kept from an earlier read. */
export type ListRead =
  | { kind: "complete" }
  | { kind: "capped" }
  | { kind: "unread" }
  | { kind: "retained"; at: string };

/** Stale by envelopeOf's bound when the sweep ended, so a saved snapshot reads the same however late it is opened. */
function old(read: ReadRecord, intervalMs: number, { sweep }: Pick<Facts, "sweep">, now: Date): boolean {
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
  if (!record || facts.github.error !== undefined || record.failure !== undefined || old(record, SWEEP_MS, facts, now)) {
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

/** A repository's alerts by scanner, each with its own read; rows held with none still show, and prove nothing of the rest. */
export function alertLists(
  repo: string, facts: Pick<Facts, "security" | "securitySources" | "sweep">, now: Date,
): { rows: RepoAlerts; reads: Pick<OpenReads, "dependabot" | "code"> } {
  const own = facts.securitySources?.[repo];
  const of = (source: AlertSource<unknown> | undefined): OpenRead => {
    if (!source) return "unread";
    if (source.hidden) return "hidden";
    if (!source.rows) return "unread";
    if (source.read.failure !== undefined) return source.read.retainedFrom ? "retained" : "capped";
    if (old(source.read, SECURITY_EVERY_MS, facts, now)) return "retained";
    return source.read.completeness.kind === "complete" ? "complete" : "capped";
  };
  const reads = { dependabot: of(own?.dependabot), code: of(own?.code) };
  if (!own) return { rows: facts.security.data?.[repo] ?? {}, reads };
  const [dependabot, code] = [own.dependabot.rows, own.code.rows];
  return { rows: { ...(dependabot ? { dependabot } : {}), ...(code ? { code } : {}) }, reads };
}
