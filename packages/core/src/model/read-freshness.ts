// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readOf } from "../brief/read-of.js";
import { SECURITY_EVERY_MS } from "../config.js";
import type { AlertSource, AlertSources, Facts, RepoAlerts } from "../facts.js";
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

export function openListRead(
  repo: string,
  list: "pulls" | "issues",
  facts: Pick<Facts, "github">,
  reads?: SweepReads,
): ListRead {
  const github = facts.github.data?.repos[repo];
  if (!github) return { kind: "unread" };
  const key = list === "pulls" ? "pullRequests" : "issues";
  const own = facts.github.data?.lists?.[repo]?.[key];
  const record = facts.github.data?.programReads?.[repo]?.[key] ?? own?.read ??
    reads?.github?.find(({ source, object }) => source === "github" && object === repo);
  if (facts.github.error !== undefined || record?.failure !== undefined) {
    const at = record?.failure === undefined ? record?.observedAt ?? facts.github.at : record.retainedFrom;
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

/** Whether these lists may say they hold none: only where this sweep read every one of them whole. */
export const mayBeNone = (reads: OpenReads, ...lists: readonly OpenList[]): boolean =>
  lists.every((list) => reads[list] === "complete");

/** A repository's alerts by scanner, each with its own read; the one read for both counts only before they were kept apart. */
export function alertLists(
  repo: string, facts: Pick<Facts, "security" | "securitySources">, now: Date, reads?: SweepReads,
): { rows: RepoAlerts; reads: Pick<OpenReads, "dependabot" | "code"> } {
  if (!facts.securitySources) {
    const rows = facts.security.data?.[repo] ?? {};
    const of = (list: keyof RepoAlerts): OpenRead => {
      const { read } = readOf(facts.security, reads?.security, (r) => r.source === repo && r.object === "security", !!rows[list]);
      if (rows[list]) return read ? "complete" : "retained";
      return facts.security.data?.[repo] && !facts.security.error ? "hidden" : "unread";
    };
    return { rows, reads: { dependabot: of("dependabot"), code: of("code") } };
  }
  const own: AlertSources | undefined = facts.securitySources[repo];
  const of = (source: AlertSource<unknown> | undefined): OpenRead => {
    if (!source) return "unread";
    if (source.hidden) return "hidden";
    if (!source.rows) return "unread";
    if (source.read.failure !== undefined) return source.read.retainedFrom ? "retained" : "capped";
    if (now.getTime() - Date.parse(source.read.observedAt) > 2 * SECURITY_EVERY_MS) return "retained";
    return source.read.completeness.kind === "complete" ? "complete" : "capped";
  };
  const [dependabot, code] = [own?.dependabot.rows, own?.code.rows];
  return {
    rows: { ...(dependabot ? { dependabot } : {}), ...(code ? { code } : {}) },
    reads: { dependabot: of(own?.dependabot), code: of(own?.code) },
  };
}
