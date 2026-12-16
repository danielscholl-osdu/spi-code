// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { SYNC_TEMPLATE_WORKFLOW } from "../../config.js";
import type { ForkRuns, RunFact } from "../../facts.js";
import { workflowRunFailed } from "../../model/workflow-failure.js";
import { plainText } from "../../readings/index.js";
import { bumpOf } from "../can-wait-causes.js";
import { mainRun, readRunHistory, type ServiceRunsFact, workflowPath } from "../../service-runs.js";
import type { todaySummary } from "../today-summary.js";
import type { ServiceRow } from "./contract.js";
import type { HeldSource } from "./evidence.js";
import type { ViewInput } from "./index.js";
import { CASCADE, MAIN, TEMPLATE, UPSTREAM } from "./overview.js";
import { activity, DAY, foldRow, foldWhat, heldGroups, inOrder, ONE, openRow, oldestOf, type RunList, type TabSection } from "./request-rows.js";
import { attemptUrl } from "./runs.js";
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

/** A bump as Today's cards say it, the package and its target, else its title. */
function bumpWords(title: string): string {
  const bump = bumpOf(title);
  return bump ? `${bump.artifact} → ${bump.target}` : title;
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

type Kind = "sync" | "cascade" | "template" | "main";
const WORKFLOWS: Readonly<Record<Kind, { part: typeof MAIN; file: string; cap?: number }>> = Object.freeze({
  sync: { part: UPSTREAM, file: "sync.yml" },
  cascade: { part: CASCADE, file: "cascade.yml", cap: 5 },
  template: { part: TEMPLATE, file: SYNC_TEMPLATE_WORKFLOW },
  main: { part: MAIN, file: "validate.yml", cap: 5 },
});
const KINDS: readonly Kind[] = Object.freeze(["sync", "cascade", "template", "main"]);
const FAILED: ReadonlySet<string> = new Set(["failure", "timed_out", "startup_failure"]);

/** The lists a runs read recorded as cut: those its reason names, all of them when it names none. */
function cutLists({ reads, line }: Pick<ViewInput, "reads" | "line">, runs: ForkRuns): ReadonlySet<Kind> {
  const cut = (reads.runs ?? []).flatMap(({ source, object, completeness }) => {
    const own = source === line.fork.repo ? ["fork-runs", "template-runs"].includes(object) : source === "runs" && object === "runs";
    if (!own || completeness.kind !== "cut") return [];
    const named = KINDS.filter((kind) => completeness.reason.includes(`/${WORKFLOWS[kind].file}/`));
    return named.length ? named : KINDS;
  });
  return new Set([...cut, ...(runs.cascadeReadAt === null ? ["cascade" as const] : [])]);
}

function sinceRuns(runs: ForkRuns, kind: Kind, cut: ReadonlySet<Kind>): string | null | undefined {
  const oldest = oldestOf(runs[kind].map(({ createdAt }) => createdAt));
  if (cut.has(kind)) return oldest;
  const history = kind === "sync" || kind === "template" ? runs.history?.[kind] : undefined;
  if (history) return history.complete ? null : history.from;
  const { cap } = WORKFLOWS[kind];
  return cap !== undefined && runs[kind].length < cap ? null : oldest;
}

type Attempt = Pick<RunFact, "id" | "attempt" | "name" | "url" | "status"> &
  { conclusion?: string | undefined; updatedAt?: string | undefined };
type Kept = { kind: Kind; run: Attempt };

/** The same workflows' attempts in the fork's run history; its recent lists hold only each run's newest. */
function historyRuns(fact: ServiceRunsFact | undefined): Kept[] {
  const { runs = [], failures = [], workflows = [] } = readRunHistory(fact) ?? {};
  const paths = new Map(workflows.map(({ id, path }) => [id, path]));
  return [...runs, ...failures.map(({ run }) => run), ...workflows.flatMap(({ result }) => result ?? [])].flatMap((run) => {
    const file = workflowPath(run.path ?? paths.get(run.workflowId))?.split("/").at(-1);
    const kind = KINDS.find((own) => WORKFLOWS[own].file === file);
    if (!kind || (kind === "main" && !(mainRun(run) && run.event === "push"))) return [];
    return [{ kind, run: { ...run, url: attemptUrl(run.url, run.attempt) } }];
  });
}

/** The fork's workflows that finished in the last day, each run and attempt once, as Today's Activity words them. */
function finishedRuns({ facts, reads, runs, sources, line, evidence, now }: ViewInput, empty: ReadonlySet<string>): RunList[] {
  const to = now.getTime();
  const word = ({ id, attempt, conclusion }: Attempt) => FAILED.has(conclusion ?? "") ? { word: "failed", tone: "bad" as const }
    : conclusion === "action_required" ? { word: "waiting for approval" }
      : conclusion !== "success" ? { word: "effect unknown" }
        : empty.has(`${id}#${attempt}`) ? { word: "nothing new" } : { word: "passed", tone: "ok" as const };
  const cut = runs && cutLists({ reads, line }, runs);
  const bounds = KINDS.map((kind) => runs && cut && sinceRuns(runs, kind, cut));
  const [latest] = bounds.flatMap((at) => at ?? []).sort((a, b) => Date.parse(b) - Date.parse(a));
  const fact = facts.serviceRuns?.[line.fork.repo];
  const red = line.mainRed?.run;
  const recent = {
    rows: [] as ServiceRow[], read: sources.runs, at: evidence.held.runs.at,
    since: bounds.includes(undefined) ? undefined : latest ?? null,
  };
  const history = {
    rows: [] as ServiceRow[], read: !facts.runs.error && fact?.read.failure === undefined,
    at: fact?.read.failure === undefined ? fact?.read.observedAt : fact.read.retainedFrom, since: null,
  };
  const found = new Set<string>();
  const lists: [typeof recent | typeof history, Kept[]][] = [
    [recent, runs ? KINDS.flatMap((kind) => runs[kind].map((run) => ({ kind, run }))) : []],
    [history, historyRuns(fact)],
    [recent, red && runs ? [{ kind: "main", run: red }] : []],
  ];
  for (const [list, kept] of lists.sort(([a], [b]) => Number(b.read) - Number(a.read))) {
    for (const { kind, run } of kept) {
      const at = Date.parse(run.updatedAt ?? "");
      const id = `run:${run.id}#${run.attempt}`;
      if (run.status !== "completed" || !(at >= to - DAY && at <= to) || found.has(id)) continue;
      if (kind === "main" && !workflowRunFailed(run)) continue;
      found.add(id);
      const { part } = WORKFLOWS[kind];
      list.rows.push({
        id, part: part.part, icon: part.icon, what: kind === "main" ? `${run.name} on main` : run.name,
        status: [{ count: ONE, ...word(run) }], link: { kind: "run", label: run.name, url: run.url },
        ...(run.updatedAt ? { at: run.updatedAt } : {}), ...(list.read ? {} : { held: true as const }),
      });
    }
  }
  if (!history.rows.length) return [recent];
  if (recent.read || history.read) return [recent, history];
  return [{ ...recent, rows: [...recent.rows, ...history.rows], at: oldestOf([recent.at, history.at]) }];
}

/** Overview's Backlog and what happened in the last day. */
export function afterSections(input: ViewInput, causes: Causes, empty: ReadonlySet<string>): TabSection[] {
  const { merges } = pastLists(input.requests);
  const backlog = backlogSection(input, causes);
  const done = activity(input, "24h", [merges], new Map(), finishedRuns(input, empty));
  return [...(backlog ? [backlog] : []), ...(done ? [done] : [])];
}
