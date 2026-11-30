// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ForkRuns, RunFact } from "../../facts.js";
import { workflowRunFailed } from "../../model/workflow-failure.js";
import { plainText } from "../../readings/index.js";
import { sinceOf } from "../since.js";
import type { todaySummary } from "../today-summary.js";
import type { ServiceRow } from "./contract.js";
import type { HeldSource } from "./evidence.js";
import type { ViewInput } from "./index.js";
import { CASCADE, MAIN, TEMPLATE, UPSTREAM } from "./overview.js";
import { activity, DAY, foldRow, foldWhat, heldGroups, inOrder, ONE, openRow, oldestOf, type TabSection } from "./request-rows.js";
import { pastLists } from "./work.js";

export type Causes = ReturnType<typeof todaySummary>["causes"];
type Row = ServiceRow & { from?: HeldSource };

/** The release's version in place of its title, with the bump it brings. */
function release({ home }: ViewInput, row: ServiceRow): ServiceRow {
  const version = /\b(\d+\.\d+\.\d+)\b/.exec(row.what)?.[1];
  if (!version) return row;
  const bump = home.bump && home.next?.replace(/^v/, "") === version ? [{ text: home.bump }] : [];
  const notes = [...bump, ...(row.notes ?? [])];
  return { ...row, what: `v${version}`, ...(notes.length ? { notes } : {}) };
}

/** This fork's High alerts as one row: Today's groups of them, each with its own link. */
function alertsRow({ model, fork, line, evidence }: ViewInput, causes: Causes): Row[] {
  const objects = causes.rows.filter(({ kind }) => kind === "alert")
    .flatMap(({ forks }) => forks.filter((entry) => entry.fork === fork)).flatMap((entry) => entry.objects);
  if (!objects.length) return [];
  const groups = model.repositories.rows.find(({ repo }) => repo === line.fork.repo)?.alerts ?? [];
  const named = objects.map((object) => ({
    ...object, group: groups.find(({ id }) => object.id === `alert:${line.fork.repo}:${id}`),
  })).sort((a, b) => b.count - a.count);
  const names = [...new Set(named.flatMap(({ group }) => (group ? plainText(group.name) : [])))];
  const held = !evidence.held.security.read;
  const missing = causes.notRead.alert.filter((text) => text.startsWith(`${fork}: `)).map((text) => text.slice(fork.length + 2));
  const at = oldestOf(named.map(({ group }) => group?.since));
  return [{
    id: "backlog:alerts", ids: [...objects.map(({ id }) => id), ...objects.map(({ url }) => `can:security:${url}`)],
    part: "High alerts", icon: "shield",
    what: names.length > 3 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(", ") || "High alerts",
    status: [{ count: { n: objects.reduce((n, { count }) => n + count, 0), atLeast: missing.length > 0 && !held }, word: "open" }],
    ...(missing.length ? { gaps: [{ id: fork, text: `${fork}'s ${missing.join(" and ")}` }] } : {}),
    opens: "security", ...(at ? { at } : {}),
    groups: [{ id: "alerts", items: named.map(({ id, url, label, count, group }) => ({
      id, lead: label, title: plainText(group?.name ?? label), link: { kind: "other" as const, label, url },
      detail: `${count} open`,
    })) }],
    ...(held ? { held: true as const, from: "security" as const } : {}),
  }];
}

/** Today's Backlog for this fork, less what a fresher list proves merged or closed. */
export function backlogSection(input: ViewInput, causes: Causes): TabSection | undefined {
  const { fork, requests, evidence } = input;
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
  const folded = [false, true].flatMap((held): Row[] => {
    const own = rows.filter((entry) => entry.held === held);
    const bumps = own.filter(({ open }) => open.part === "dependabot");
    if (bumps.length < 2) return own.map(({ row }) => row);
    const failing = bumps.filter(({ row }) => row.status.length > 1).length;
    const from = bumps[0]?.row.from;
    const fold: Row = {
      ...foldRow(
        `backlog:dependabot${held ? ":held" : ""}`, "dependabot",
        [{ id: "open", rows: bumps.map(({ row: { from: _, ...row } }) => row) }],
        foldWhat("dependabot", bumps.map(({ open }) => open)),
        [{ count: { n: bumps.length, atLeast: false }, word: "open" }, ...(failing ? [{ count: { ...ONE, n: failing }, word: "failing" }] : [])],
      ),
      ...(from ? { from } : {}),
    };
    const at = own.findIndex(({ open }) => open.part === "dependabot");
    const others = own.filter(({ open }) => open.part !== "dependabot").map(({ row }) => row);
    return [...others.slice(0, at), fold, ...others.slice(at)];
  });
  const alerts = alertsRow(input, causes);
  const all = [...folded, ...alerts];
  const held = heldGroups(input, all.flatMap((row) => (row.from ? [{ ...row, from: row.from }] : [])));
  const unread = [
    ...(["pulls", "issues"] as const).filter((kind) => !requests[kind].read && !rows.some(({ row }) => row.from === kind))
      .map((kind) => (kind === "pulls" ? "pull requests" : "issues")),
    ...(alerts.length ? [] : causes.notRead.alert.filter((text) => text.startsWith(`${fork}: `)).map((text) => text.slice(fork.length + 2))),
    ...(alerts.length || evidence.held.security.read ? [] : ["security"]),
  ];
  if (!all.length && !unread.length) return undefined;
  return {
    id: "can-wait", label: "Backlog", ...(unread.length ? { gap: `${fork}'s ${[...new Set(unread)].join(" and ")}` } : {}),
    rows: all.filter(({ from }) => !from), ...(held.length ? { held } : {}),
  };
}

const FAILED: ReadonlySet<string> = new Set(["failure", "timed_out", "startup_failure"]);
const CAPS = Object.freeze({ cascade: 5, main: 5 });

function sinceRuns(runs: ForkRuns, kind: "sync" | "template" | "cascade" | "main"): string | null | undefined {
  const history = kind === "sync" || kind === "template" ? runs.history?.[kind] : undefined;
  if (history) return history.complete ? null : history.from;
  if (kind === "cascade" || kind === "main") {
    if (runs[kind].length < CAPS[kind]) return null;
  }
  return oldestOf(runs[kind].map(({ createdAt }) => createdAt));
}

/** The fork's workflows that finished in the last day, each run and attempt once, as Today's Activity words them. */
function finishedRuns(input: ViewInput, empty: ReadonlySet<string>) {
  const { runs, sources, line, evidence, now } = input;
  if (!runs) return { rows: [], read: false, at: undefined, since: undefined };
  const to = now.getTime();
  const word = (run: RunFact) => FAILED.has(run.conclusion ?? "") ? { word: "failed", tone: "bad" as const }
    : run.conclusion === "action_required" ? { word: "waiting for approval" }
      : run.conclusion !== "success" ? { word: "effect unknown" }
        : empty.has(`${run.id}#${run.attempt}`) ? { word: "nothing new" } : { word: "passed", tone: "ok" as const };
  const red = line.mainRed?.run;
  const mains = [...runs.main, ...(red ? [red] : [])].filter(workflowRunFailed);
  const found = new Map<string, ServiceRow>();
  for (const [part, list] of [[UPSTREAM, runs.sync], [CASCADE, runs.cascade], [TEMPLATE, runs.template], [MAIN, mains]] as const) {
    for (const run of list) {
      const at = Date.parse(run.updatedAt);
      const id = `run:${run.id}#${run.attempt}`;
      if (run.status !== "completed" || !(at >= to - DAY && at <= to) || found.has(id)) continue;
      found.set(id, {
        id, part: part.part, icon: part.icon, what: part === MAIN ? `${run.name} on main` : run.name,
        status: [{ count: ONE, ...word(run) }], link: { kind: "run", label: run.name, url: run.url }, at: run.updatedAt,
        ...(sources.runs ? {} : { held: true as const }),
      });
    }
  }
  const bounds = (["sync", "template", "cascade", "main"] as const).map((kind) => sinceRuns(runs, kind));
  const [latest] = bounds.flatMap((at) => at ?? []).sort((a, b) => Date.parse(b) - Date.parse(a));
  const since = bounds.includes(undefined) ? undefined : latest ?? null;
  return { rows: [...found.values()], read: sources.runs, at: evidence.held.runs.at, since };
}

/** The sync runs of the last day that reads made after them prove brought nothing, as Today's Activity has it. */
export function emptySyncs({ model, facts, reads, now }: Pick<ViewInput, "model" | "facts" | "reads" | "now">): ReadonlySet<string> {
  const since = sinceOf(model, facts, now, Number.MAX_SAFE_INTEGER, new Date(now.getTime() - DAY).toISOString(), reads);
  const slots = since?.rows.find(({ workflow }) => workflow === "sync")?.slots ?? [];
  return new Set(model.lines.flatMap(({ fork }) => {
    if (!slots.some(({ service, state }) => service === fork.id && state === "empty")) return [];
    const [run] = (facts.runs.data?.[fork.repo]?.sync ?? []).filter(({ status }) => status === "completed")
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return run ? [`${run.id}#${run.attempt}`] : [];
  }));
}

/** Overview's Backlog and what happened in the last day. */
export function afterSections(input: ViewInput, causes: Causes, empty: ReadonlySet<string>): TabSection[] {
  const { merges } = pastLists(input.requests);
  const backlog = backlogSection(input, causes);
  const done = activity(input, "24h", [merges], new Map(), finishedRuns(input, empty));
  return [...(backlog ? [backlog] : []), ...(done ? [done] : [])];
}
