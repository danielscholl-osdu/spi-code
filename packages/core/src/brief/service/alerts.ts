// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow } from "@spi-code/contracts";
import type { AlertGroup } from "../../model/repos.js";
import { plainText } from "../../readings/index.js";
import { type AlertPart, alertParts } from "../can-wait-causes.js";
import type { Causes } from "./after.js";
import type { HeldSource } from "./evidence.js";
import type { ViewInput } from "./index.js";
import { oldestOf } from "./request-rows.js";

type Row = ServiceRow & { from?: HeldSource };

type NamedAlert = Causes["rows"][number]["forks"][number]["objects"][number] & { group: AlertGroup | undefined; part: AlertPart | undefined };

/** This fork's Critical and High alerts, Today's groups of them each with its own link: one row of each, and one for each scanner whose alerts are held. */
export function alertRows({ model, fork, line }: ViewInput, causes: Causes, missing: readonly string[]): Row[] {
  const repository = model.repositories.rows.find(({ repo }) => repo === line.fork.repo);
  const parts = new Map(repository?.alerts.flatMap((group) => alertParts(repository, group).map((part) => [part.id, { group, part }])));
  const named = causes.rows.filter(({ kind }) => kind === "alert").flatMap(({ id: row, forks }) =>
    forks.filter((entry) => entry.fork === fork).flatMap(({ notRead, objects }) => objects.map((object) => {
      const { group, part } = parts.get(object.id) ?? {};
      return { ...object, group, part, critical: row === "critical", from: notRead && group?.source };
    })));
  return ([undefined, "dependabot", "code"] as const).flatMap((from) => [true, false].flatMap((critical) =>
    alertsRow(fork, critical, named.filter((entry) => entry.from === from && entry.critical === critical), missing, from)));
}

function alertsRow(fork: string, critical: boolean, objects: readonly NamedAlert[], missing: readonly string[], from?: AlertGroup["source"]): Row[] {
  if (!objects.length) return [];
  const named = [...objects].sort((a, b) => b.count - a.count);
  const counts = new Map<string, number>();
  for (const { group, count } of named) {
    const name = group && plainText(group.name).split(":").at(-1);
    if (name) counts.set(name, (counts.get(name) ?? 0) + count);
  }
  const names = [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name));
  const n = named.reduce((sum, { count }) => sum + count, 0);
  const atLeast = !from && missing.length > 0;
  const label = critical ? (n === 1 && !atLeast ? "Critical alert" : "Critical alerts") : "High alerts";
  const fix = critical && n === 1 ? named[0]?.part?.fix : undefined;
  const times = named.map(({ part }) => part?.since);
  const at = times.every(Boolean) ? oldestOf(times) : undefined;
  const alias = ({ id, url }: NamedAlert) => `can:security:${url}${critical && id.endsWith(":critical") ? ":critical" : ""}`;
  return [{
    id: `backlog:${critical ? "critical" : "alerts"}${from ? `:${from}` : ""}`, ids: [...objects.map(({ id }) => id), ...objects.map(alias)],
    part: label, icon: "shield",
    what: names.length > 3 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`
      : names.length ? `${names.join(", ")}${fix ? ` → ${fix}` : ""}` : label,
    ...(critical ? { notes: [{ text: "upstream's to fix" }] } : {}),
    status: [{ count: { n, atLeast }, word: "open" }],
    ...(atLeast ? { gaps: [{ id: fork, text: `${fork}'s ${missing.join(" and ")}` }] } : {}),
    opens: "security", ...(at ? { at } : {}),
    groups: [{ id: "alerts", items: named.map(({ id, url, label, count, group }) => ({
      id, lead: label, title: plainText(group?.name ?? label), link: { kind: "other" as const, label, url },
      detail: `${count} open`,
    })) }],
    ...(from ? { held: true as const, from } : {}),
  }];
}
