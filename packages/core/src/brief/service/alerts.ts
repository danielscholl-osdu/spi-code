// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow } from "@spi-code/contracts";
import type { AlertGroup } from "../../model/repos.js";
import { plainText } from "../../readings/index.js";
import type { Causes } from "./after.js";
import type { HeldSource } from "./evidence.js";
import type { ViewInput } from "./index.js";
import { oldestOf } from "./request-rows.js";

type Row = ServiceRow & { from?: HeldSource };

/** This fork's High alerts, Today's groups of them each with its own link: one row, and one for each scanner whose alerts are held. */
export function alertRows({ model, fork, line }: ViewInput, causes: Causes, missing: readonly string[]): Row[] {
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
