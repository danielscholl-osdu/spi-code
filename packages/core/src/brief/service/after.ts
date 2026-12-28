// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { plainText } from "../../readings/index.js";
import { bumpOf } from "../can-wait-causes.js";
import type { todaySummary } from "../today-summary.js";
import type { ServiceRow } from "@spi-code/contracts";
import type { AlertGroup } from "../../model/repos.js";
import type { HeldSource } from "./evidence.js";
import type { ViewInput } from "./index.js";
import { foldRow, foldWhat, heldGroups, inOrder, ONE, openRow, oldestOf, type TabSection } from "./request-rows.js";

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

/** This fork's High alerts, Today's groups of them each with its own link: one row, and one for each scanner whose alerts are held. */
function alertRows({ model, fork, line }: ViewInput, causes: Causes, missing: readonly string[]): Row[] {
  const groups = model.repositories.rows.find(({ repo }) => repo === line.fork.repo)?.alerts ?? [];
  const named = causes.rows.filter(({ kind }) => kind === "alert")
    .flatMap(({ forks }) => forks.filter((entry) => entry.fork === fork))
    .flatMap(({ notRead, objects }) => objects.map((object) => {
      const group = groups.find(({ id }) => object.id === `alert:${line.fork.repo}:${id}`);
      return { ...object, group, from: notRead && group?.source };
    }));
  return ([undefined, "dependabot", "code"] as const)
    .flatMap((from) => alertsRow(fork, named.filter((entry) => entry.from === from), missing, from));
}

type NamedAlert = Causes["rows"][number]["forks"][number]["objects"][number] & { group: AlertGroup | undefined };

function alertsRow(fork: string, objects: readonly NamedAlert[], missing: readonly string[], from?: AlertGroup["source"]): Row[] {
  if (!objects.length) return [];
  const named = [...objects].sort((a, b) => b.count - a.count);
  const counts = new Map<string, number>();
  for (const { group, count } of named) {
    const name = group && plainText(group.name).split(":").at(-1);
    if (name) counts.set(name, (counts.get(name) ?? 0) + count);
  }
  const names = [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name));
  const at = oldestOf(named.map(({ group }) => group?.since));
  return [{
    id: `backlog:alerts${from ? `:${from}` : ""}`, ids: [...objects.map(({ id }) => id), ...objects.map(({ url }) => `can:security:${url}`)],
    part: "High alerts", icon: "shield",
    what: names.length > 3 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(", ") || "High alerts",
    status: [{ count: { n: named.reduce((n, { count }) => n + count, 0), atLeast: !from && missing.length > 0 }, word: "open" }],
    ...(!from && missing.length ? { gaps: [{ id: fork, text: `${fork}'s ${missing.join(" and ")}` }] } : {}),
    opens: "security", ...(at ? { at } : {}),
    groups: [{ id: "alerts", items: named.map(({ id, url, label, count, group }) => ({
      id, lead: label, title: plainText(group?.name ?? label), link: { kind: "other" as const, label, url },
      detail: `${count} open`,
    })) }],
    ...(from ? { held: true as const, from } : {}),
  }];
}

/** A bump as Today's cards say it, the package and its target, else its title. */
function bumpWords(title: string): string {
  const bump = bumpOf(title);
  return bump ? `${bump.artifact} → ${bump.target}` : title;
}

/** Today's Backlog for this fork, less what a fresher list proves merged or closed. */
export function backlogSection(input: ViewInput, causes: Causes): TabSection | undefined {
  const { fork, requests } = input;
  const listed = new Map([...requests.pulls.rows, ...requests.issues.rows].map((open) => [open.url, open]));
  const ids = causes.rows.filter(({ kind }) => kind !== "alert")
    .flatMap(({ forks }) => forks.filter((entry) => entry.fork === fork)).flatMap((entry) => entry.objects.map(({ id }) => id));
  const objects = ids.filter((id) => !requests.finished(id)).flatMap((id) => listed.get(id) ?? requests.record.get(id) ?? []);
  const rows = [...objects].sort(inOrder).map((open) => {
    const list = open.pr ? requests.pulls : requests.issues;
    const held = !list.read || !listed.has(open.url);
    const from: HeldSource = list.read ? "record" : open.pr ? "pulls" : "issues";
    const row = openRow(input, open, held);
    return { open, held, row: { ...(open.part === "release" ? release(input, row) : row), ...(held ? { from } : {}) } as Row };
  });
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
  const all = [...folded, ...alerts];
  const held = heldGroups(input, all.flatMap((row) => (row.from ? [{ ...row, from: row.from }] : [])));
  const unread = [
    ...(["pulls", "issues"] as const).filter((kind) => !requests[kind].read && !rows.some(({ row }) => row.from === kind))
      .map((kind) => (kind === "pulls" ? "pull requests" : "issues")),
    ...(alerts.some(({ from }) => !from) ? []
      : missing.filter((text) => !alerts.some(({ from }) => text === (from === "code" ? "code scanning" : "vulnerabilities")))),
  ];
  if (!all.length && !unread.length) return undefined;
  return {
    id: "can-wait", label: "Backlog", ...(unread.length ? { gap: `${fork}'s ${[...new Set(unread)].join(" and ")}` } : {}),
    rows: all.filter(({ from }) => !from), ...(held.length ? { held } : {}),
  };
}
