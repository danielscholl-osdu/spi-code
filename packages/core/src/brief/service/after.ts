// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { bumpOf } from "../can-wait-causes.js";
import type { todaySummary } from "../today-summary.js";
import type { ServiceRow } from "@spi-code/contracts";
import { alertRows } from "./alerts.js";
import type { HeldSource } from "./evidence.js";
import type { Gate } from "./gate.js";
import type { ViewInput } from "./index.js";
import { foldRow, foldWhat, gateIn, heldGroups, inOrder, ONE, openRow, type TabSection } from "./request-rows.js";

export type Causes = ReturnType<typeof todaySummary>["causes"];
type Row = ServiceRow & { from?: HeldSource };

/** The release's version in place of its title, with the bump it brings. */
function release({ home }: ViewInput, row: ServiceRow): ServiceRow {
  const version = /\b(\d+\.\d+\.\d+)\b/.exec(row.what)?.[1];
  if (!version) return row;
  const bump = home.bump && home.next?.replace(/^v/, "") === version ? [{ text: `${home.bump} release` }] : [];
  const notes = [...bump, ...(row.notes ?? [])];
  return { ...row, what: `v${version}`, ...(notes.length ? { notes } : {}) };
}

/** A bump as Today's cards say it, the package and its target, else its title. */
function bumpWords(title: string): string {
  const bump = bumpOf(title);
  return bump ? `${bump.artifact} → ${bump.target}` : title;
}

export type Backlog = {
  section?: TabSection;
  /** The pull requests whose checks run: Automation's rows, not Backlog's. */
  checks: ServiceRow[];
  /** What the calm line says it holds: "1 critical, 1 to review". */
  holds?: string;
};
const HOLDS = Object.freeze({ failing: "failing", ready: "ready to merge", review: "to review", update: "to update" } satisfies
  Partial<Record<NonNullable<Gate["kind"]>, string>>);

/** What the calm line names, from rows this sweep read: critical alerts, then the pull requests by gate. */
export function holding(alerts: readonly Pick<ServiceRow, "id" | "status">[], requests: readonly { held: boolean; kind?: Gate["kind"] }[]): string {
  const critical = alerts.find(({ id }) => id === "backlog:critical")?.status[0]?.count.n ?? 0;
  const counts = [
    [critical, "critical"] as const,
    ...Object.entries(HOLDS).map(([own, word]) => [requests.filter(({ held, kind }) => !held && kind === own).length, word] as const),
  ];
  return counts.filter(([n]) => n).map(([n, word]) => `${n} ${word}`).join(", ");
}

/** Today's Backlog for this fork, less what a fresher list proves merged or closed. */
export function backlogSection(input: ViewInput, causes: Causes): Backlog {
  const { fork, requests } = input;
  const listed = new Map([...requests.pulls.rows, ...requests.issues.rows].map((open) => [open.url, open]));
  const ids = causes.rows.filter(({ kind }) => kind !== "alert")
    .flatMap(({ forks }) => forks.filter((entry) => entry.fork === fork)).flatMap((entry) => entry.objects.map(({ id }) => id));
  const objects = ids.filter((id) => !requests.finished(id)).flatMap((id) => listed.get(id) ?? requests.record.get(id) ?? []);
  const all = [...objects].sort(inOrder).map((open) => {
    const list = open.pr ? requests.pulls : requests.issues;
    const held = !list.read || !listed.has(open.url);
    const from: HeldSource = list.read ? "record" : open.pr ? "pulls" : "issues";
    const row = openRow(input, open, held);
    return { open, held, kind: gateIn(input, open, held)?.kind, row: { ...(open.part === "release" ? release(input, row) : row), ...(held ? { from } : {}) } as Row };
  });
  const checks = all.filter(({ kind }) => kind === "running").map(({ row }) => row);
  const rows = all.filter(({ kind }) => kind !== "running");
  type Entry = { open?: (typeof rows)[number]["open"]; row: Row };
  const fold = (own: readonly Entry[], part: "dependabot" | "other", held: boolean): Entry[] => {
    const bumps = own.filter((entry) => entry.open?.part === part);
    if (bumps.length < 2) return [...own];
    const failing = bumps.filter(({ row }) => row.status.length > 1).length;
    const from = bumps[0]?.row.from;
    const row: Row = {
      ...foldRow(
        `backlog:${part}${held ? ":held" : ""}`, part,
        [{ id: "open", rows: bumps.map(({ row: { from: _, ...row } }) => part === "dependabot" ? { ...row, what: bumpWords(row.what) } : row) }],
        foldWhat(part, bumps.flatMap(({ open }) => (open ? [open] : []))),
        [{ count: { n: bumps.length, atLeast: false }, word: "open" }, ...(failing ? [{ count: { ...ONE, n: failing }, word: "failing" }] : [])],
        "oldest",
      ),
      ...(from ? { from } : {}),
    };
    const at = own.findIndex((entry) => entry.open?.part === part);
    const others = own.filter((entry) => entry.open?.part !== part);
    return [...others.slice(0, at), { row }, ...others.slice(at)];
  };
  const folded = [false, true].flatMap((held): Row[] => {
    const own: Entry[] = rows.filter((entry) => entry.held === held).map(({ open, row }) => ({ open, row }));
    return fold(fold(own, "dependabot", held), "other", held).map(({ row }) => row);
  });
  const missing = causes.notRead.alert.filter((text) => text.startsWith(`${fork}: `)).map((text) => text.slice(fork.length + 2));
  const alerts = alertRows(input, causes, missing);
  const drawn = [...folded, ...alerts];
  const held = heldGroups(input, drawn.flatMap((row) => (row.from ? [{ ...row, from: row.from }] : [])));
  const unread = [
    ...(["pulls", "issues"] as const).filter((kind) => !requests[kind].read && !rows.some(({ row }) => row.from === kind))
      .map((kind) => (kind === "pulls" ? "pull requests" : "issues")),
    ...(alerts.some(({ from }) => !from) ? []
      : missing.filter((text) => !alerts.some(({ from }) => text === (from === "code" ? "code scanning" : "vulnerabilities")))),
  ];
  const holds = holding(alerts, rows);
  const said = { checks, ...(holds ? { holds } : {}) };
  if (!drawn.length && !unread.length) return said;
  return { ...said, section: {
    id: "can-wait", label: "Backlog", ...(unread.length ? { gap: `${fork}'s ${[...new Set(unread)].join(" and ")}` } : {}),
    rows: drawn.filter(({ from }) => !from), ...(held.length ? { held } : {}),
  } };
}
