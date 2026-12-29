// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { CASCADE_WORKFLOW } from "../../config.js";
import type { RunFact } from "../../facts.js";
import type { ItemKind } from "../../model/queue.js";
import { failedJobs } from "../../model/rerun-rule.js";
import { workflowRunFailed } from "../../model/workflow-failure.js";
import {
  attemptKey, automation, branchRun, decisiveRun, latestResult, mainRun, readRunHistory, RECENT_LIMIT, runOrder, type ServiceRun,
  type ServiceRunsFact, unfinishedRun, WINDOW_MS, type WorkflowHistory, workflowPath,
} from "../../service-runs.js";
import { plural } from "../../util.js";
import type { ServiceRow, ServiceSection, ServiceView } from "@spi-code/contracts";
import type { ViewInput } from "./index.js";

type Page = NonNullable<ServiceView["runs"]>;
type HeldRow = { row: ServiceRow; at?: string | undefined };
type Workflow = {
  id: number;
  name: string;
  path: string | undefined;
  runs: ServiceRun[];
  state: WorkflowHistory | undefined;
  /** Kept from an older read, or never read by itself. */
  kept: "held" | "never" | undefined;
  folded: boolean;
};
type Failed = {
  run: Pick<ServiceRun, "id" | "attempt" | "name" | "url" | "updatedAt" | "branch">;
  workflow: Workflow | undefined;
  job?: string | undefined;
  step?: string | undefined;
  kept: Workflow["kept"];
  at?: string | undefined;
  /** Overview's row for the same run and attempt. */
  row?: ServiceRow | undefined;
  main?: true;
};

const HOUR = 60 * 60 * 1000;
const ICONS: readonly (readonly [RegExp, ServiceRow["icon"]])[] = Object.freeze([
  [/sync-template/, "layers"], [/sync/, "upstream"], [/cascade/, "merge"], [/validat|build/, "branch"],
  [/codeql/, "shield"], [/release/, "tag"],
]);
const ORDER: readonly string[] = Object.freeze([
  "Sync Upstream", "Sync Template", "Cascade Integration", "Validation", "Build and Test", "CodeQL Analysis",
  "Release Management",
]);
const ONE = Object.freeze({ n: 1, atLeast: false });
const HELD = "Runs not read";
const CASCADE_PATH = `.github/workflows/${CASCADE_WORKFLOW}`;
const STOP_LABELS: Partial<Record<ItemKind, readonly string[]>> = Object.freeze({
  conflict: ["conflict", "cascade-blocked"], cascade: ["cascade-failed"],
});
const iconOf = (path: string | undefined, name: string): ServiceRow["icon"] => {
  const own = (path?.split("/").at(-1) ?? name.replace(" ", "-")).toLowerCase();
  return ICONS.find(([words]) => words.test(own))?.[1] ?? "refresh";
};
const incomplete = (read: ServiceRunsFact["read"] | undefined) => !read || !!read.failure || read.completeness.kind === "cut";
export const attemptUrl = (url: string, attempt: number) => `${url.replace(/\/attempts\/\d+$/, "")}/attempts/${attempt}`;
/** Each run's attempts together, the runs by when their first attempt started. */
function attemptsInOrder(group: ServiceRun[]) {
  const first = new Map<number, number>();
  const start = (run: ServiceRun) => Date.parse(run.startedAt ?? run.createdAt);
  for (const run of group) first.set(run.id, Math.min(first.get(run.id) ?? Infinity, start(run)));
  const key = (run: ServiceRun) => first.get(run.id) ?? start(run);
  return group.sort((a, b) => key(a) - key(b) || a.id - b.id || a.attempt - b.attempt);
}
const startOf = (run: ServiceRun) => run.startedAt ?? (run.attempt === 1 ? run.createdAt : undefined);
const stateOf = ({ status }: ServiceRun) =>
  status === "in_progress" ? "running" : status === "waiting" ? "waiting" : "queued";
const endedAs = ({ conclusion, status }: ServiceRun) => (conclusion || status).replaceAll("_", " ");
const lastOf = (times: readonly string[]) => [...times].sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
const whole = (state: WorkflowHistory | undefined, observedAt: string) =>
  !!state?.wholeSince && Date.parse(state.wholeSince) <= Date.parse(observedAt) - WINDOW_MS;
const unplaced = ({ event, branch }: ServiceRun) => !event || (!event.startsWith("pull_request") && !branch);
const newestAttempt = (run: ServiceRun, runs: readonly ServiceRun[]) =>
  !runs.some((other) => other.id === run.id && other.attempt > run.attempt);

function whereOf(run: ServiceRun): string | undefined {
  if (run.event?.startsWith("pull_request")) return run.prNumber ? `PR #${run.prNumber}` : "a pull request";
  return branchRun(run) ? run.branch : undefined;
}

function workflowsOf(fact: ServiceRunsFact, stale: boolean, listRead: boolean): Workflow[] {
  const history = readRunHistory(fact);
  const found = new Map<number, Workflow>();
  for (const state of history?.workflows ?? []) {
    const kept = !state.lastReadAt ? "never"
      : stale || (state.unread && Date.parse(state.lastReadAt) < Date.parse(fact.read.observedAt)) ? "held" : undefined;
    found.set(state.id, { ...state, state, kept, runs: [], folded: automation(state) });
  }
  for (const run of [...(history?.runs ?? []), ...(history?.failures ?? []).map((failure) => failure.run)]) {
    const known = found.get(run.workflowId);
    const path = workflowPath(run.path);
    if (known) known.path ??= path;
    else found.set(run.workflowId, {
      id: run.workflowId, name: run.name, path, runs: [], state: undefined, kept: "never",
      folded: listRead || automation({ name: run.name, path: path ?? "" }),
    });
  }
  for (const run of history?.runs ?? []) found.get(run.workflowId)?.runs.push(run);
  for (const { run } of history?.failures ?? []) {
    const workflow = found.get(run.workflowId);
    if (workflow) workflow.folded = false;
  }
  return [...found.values()].map((workflow) => ({ ...workflow, runs: attemptsInOrder(workflow.runs) }));
}

/** The recent page itself shows the attempt as its run's newest and its branch's latest result. */
function onPageNow(run: ServiceRun, { runs }: Workflow, onPage: ReadonlySet<number>): boolean {
  const latest = latestResult(runs.filter((other) =>
    onPage.has(other.id) && branchRun(other) && other.branch === run.branch));
  return !!latest && attemptKey(latest) === attemptKey(run) && newestAttempt(run, runs);
}

/** The newest run that decides the workflow has an attempt GitHub no longer gives. */
function newestLost({ runs, state }: Workflow): boolean {
  const newest = runs.filter(state?.scope === "off-main" ? branchRun : mainRun).at(-1);
  return !!newest && !!state?.missingAttempts?.some((key) => key.startsWith(`${newest.id}#`));
}

/** The run attempt a current Blocked row of a failed sync stands on. */
function blockedRun({ queue, runs }: ViewInput, row: ServiceRow): Pick<RunFact, "id" | "attempt"> | undefined {
  const item = queue.find(({ id }) => id === row.id);
  const list = item?.kind === "sync-run" ? runs?.sync : item?.kind === "template-run" ? runs?.template : undefined;
  return list?.find(({ url }) => url === item?.url);
}

/** A current Blocked row whose issue this sweep's own list has open, with the label that stops the cascade. */
function stopsIntegration({ queue, requests }: ViewInput, { id, held }: ServiceRow): boolean {
  const item = held || !requests.issues.read ? undefined : queue.find((own) => own.id === id);
  const labels = item && STOP_LABELS[item.kind];
  if (!labels) return false;
  return !!requests.issues.rows.find(({ url }) => url === item.url)?.issue?.labels.some((label) => labels.includes(label));
}

function failedRuns(
  input: ViewInput, fact: ServiceRunsFact | undefined, workflows: readonly Workflow[], sections: readonly ServiceSection[],
  onPage: ReadonlySet<number>,
): Failed[] {
  const { line, fork, evidence } = input;
  const entries = new Map<string, Failed>();
  const blocked = sections.find(({ id }) => id === "blocked")?.rows ?? [];
  const failures = readRunHistory(fact)?.failures ?? [];
  for (const { run, job, step } of failures) {
    const workflow = workflows.find(({ id }) => id === run.workflowId);
    const kept = workflow?.state?.unread && onPageNow(run, workflow, onPage) ? undefined : workflow?.kept;
    entries.set(attemptKey(run), { run, workflow, job, step, kept, at: workflow?.state?.lastReadAt });
  }
  const main = sections.flatMap(({ id, rows }) => (id === "moving" ? [] : rows)).find(({ id }) => id === `main:${fork}`);
  const red = line.mainRed;
  if (main && red) {
    const { run } = red;
    const key = `${run.id}#${run.attempt}`;
    const path = workflowPath(run.path);
    const known = entries.get(key);
    // A kept re-run's record carries the later attempt's times; the failed attempt's jobs carry its own.
    const retried = !red.later && input.runs?.main.some(({ id, attempt }) => id === run.id && attempt > run.attempt);
    entries.set(key, {
      workflow: workflows.find((entry) => entry.runs.some(({ id }) => id === run.id)) ??
        workflows.find((entry) => path && workflowPath(entry.path) === path),
      ...known,
      run: {
        ...known?.run, ...run, branch: "main",
        updatedAt: (retried ? lastOf(failedJobs(red.jobs).flatMap(({ completedAt }) => completedAt ?? [])) : red.failedAt) ??
          known?.run.updatedAt,
      },
      job: red.job?.name ?? known?.job, step: red.job?.failedStep ?? known?.step,
      kept: main.held ? known ? known.kept : "held" : undefined,
      at: known?.kept ? known.at : evidence.held.runs.at,
      row: main, main: true,
    });
  }
  for (const row of blocked) {
    const run = row.held || row === main ? undefined : blockedRun(input, row);
    const entry = run && entries.get(`${run.id}#${run.attempt}`);
    if (entry && !entry.kept) entry.row = row;
  }
  const cascade = failures.filter(({ run }) => mainRun(run)).flatMap(({ run }) => entries.get(attemptKey(run)) ?? [])
    .find(({ workflow, kept }) => !kept && workflow?.path === CASCADE_PATH);
  const stop = cascade && blocked.find((row) => stopsIntegration(input, row));
  if (stop) cascade.row = stop;
  return [...entries.values()].map((entry) => {
    const own = entry.workflow?.runs.find((run) =>
      run.id === entry.run.id && run.attempt === entry.run.attempt && decisiveRun(run));
    return { ...entry, run: { ...entry.run, updatedAt: entry.run.updatedAt ?? own?.updatedAt } };
  });
}

function failedRow(input: ViewInput, entry: Failed, red: boolean): ServiceRow {
  const { run, workflow, job, step, row, main, kept } = entry;
  const name = workflow?.name ?? run.name;
  const newest = workflow && !workflow.kept ? workflow.runs.filter(({ id }) => id === run.id).at(-1) : undefined;
  const later = kept ? undefined : newest && newest.attempt > run.attempt
    ? unfinishedRun(newest) ? newest.attempt : undefined
    : main && row && !row.held ? input.line.mainRed?.later : undefined;
  const bare = (text: string) => text.replace(`${name} › `, "").replace(`${name} · `, "");
  const own = [job, step].filter(Boolean).join(" · ");
  const what = row ? bare(row.what) : step ?? job ?? "Cause not read";
  const cause = row ? (main ? bare(row.notes?.[0]?.text ?? "") : own) : step ? job : undefined;
  const notes = [...(cause && cause !== what ? [{ text: cause }] : []),
    ...(run.branch && run.branch !== "main" ? [{ text: run.branch }] : [])];
  const verdict = main ? input.line.mainRed?.rerun.verdict : undefined;
  const detail = [`Attempt ${run.attempt}`, ...(verdict === "Environment" || verdict === "Real" ? [verdict] : [])].join(" · ");
  const { tone: _, ...jobs } = row?.groups?.find(({ id }) => id === "jobs") ?? {
    id: "jobs", label: "Failed job",
    items: [{ id: "job", ...(job ? { lead: job } : {}), title: job ? step ?? "Step not read" : "Not read" }],
  };
  const groups: NonNullable<ServiceRow["groups"]> = [
    { ...jobs, ...(red ? { tone: "bad" as const } : {}), items: jobs.items.map((item) => ({ ...item, detail })) },
  ];
  const status = row ? row.status.filter(({ word }) => word !== "running") : [{ count: ONE, word: "failed" }];
  return {
    id: row?.id ?? `run:${run.id}#${run.attempt}`,
    icon: iconOf(workflow?.path ?? (main ? input.line.mainRed?.run.path : undefined), name), part: name,
    ...(red ? { tone: "bad" as const } : {}),
    what, ...(notes.length ? { notes } : {}),
    status: later ? [...status.slice(0, 1), { count: ONE, word: "running" }] : status,
    link: {
      kind: "run", url: attemptUrl(run.url, run.attempt),
      label: later || main || run.attempt > 1 ? `Attempt ${run.attempt}` : "Run",
    },
    ...(later ? { retry: { kind: "run" as const, label: `Attempt ${later}`, url: attemptUrl(run.url, later) } } : {}),
    ...(run.updatedAt ? { at: run.updatedAt } : {}),
    groups,
    ...(kept ? { held: true as const } : {}),
    ...(red ? { tabs: ["overview" as const], ...(row?.item ? { item: row.item } : {}) } : {}),
  };
}

const wordOf = (run: ServiceRun) => (workflowRunFailed(run) ? "failed" : "passed");
const runLink = (label: string, { url, attempt }: Pick<ServiceRun, "url" | "attempt">) =>
  ({ kind: "run" as const, label, url: attemptUrl(url, attempt) });

/** The one run a workflow's Status, Open, When and branch are all about. */
function namedRun(state: WorkflowHistory | undefined, kept: Workflow["kept"], failing: Failed | undefined) {
  const own = state?.result;
  if (failing && (!failing.kept || kept || !own)) return { run: failing.run, word: "Failed", kept: !!failing.kept };
  return own && { run: own, word: workflowRunFailed(own) ? "Failed" : "Passed", kept: false };
}

const LIVE = Object.freeze({
  running: { text: "Running", tone: "work", mark: "run" }, queued: { text: "Queued", tone: "quiet" },
  waiting: { text: "Waiting", tone: "quiet" },
} as const);

/** Where a run in flight is, and how long it has run when its start is known. */
function liveNote(run: ServiceRun) {
  const state = stateOf(run);
  const text = `${state} on ${whereOf(run)}`;
  return state === "running" && run.startedAt ? { text: `${text} for`, at: run.startedAt, as: "age" as const } : { text };
}

function workflowRow(
  workflow: Workflow, onPage: ReadonlySet<number>, failing: Failed | undefined, red: boolean, fork: string,
): ServiceRow {
  const { id, name, runs, state, kept } = workflow;
  const live = runs.filter((run) => !kept && unfinishedRun(run) && newestAttempt(run, runs) &&
    (mainRun(run) || (onPage.has(run.id) && whereOf(run)))).sort(runOrder).reverse();
  const [newest] = live;
  const named = namedRun(state, kept, failing);
  const bars = runs.filter((run) => mainRun(run) || live.includes(run)).map((run) => {
    const moving = live.includes(run);
    const at = moving ? startOf(run) : unfinishedRun(run) ? undefined : run.updatedAt;
    return {
      id: attemptKey(run),
      state: moving ? "running" as const : workflowRunFailed(run) ? "failed" as const
        : decisiveRun(run) ? "passed" as const : "other" as const,
      result: moving ? stateOf(run)
        : unfinishedRun(run) ? "result not read" : endedAs(run),
      ...(at ? { at } : {}), attempt: run.attempt, on: whereOf(run) ?? "main",
      url: attemptUrl(run.url, run.attempt),
    };
  });
  // A kept scope can be older than a main run the recent page brought.
  const offMain = kept !== "never" && state?.scope === "off-main" && !runs.some(mainRun);
  const branch = named?.run.branch;
  const notes = [
    ...(offMain ? [{ text: "No runs on main" }] : []),
    ...(branch && branch !== "main" ? [{ text: branch }] : []),
    ...live.map(liveNote),
  ];
  return {
    id: `workflow:${id}`,
    icon: iconOf(workflow.path, name), part: name,
    ...(kept === "held" ? {} : red ? { tone: "bad" as const } : newest ? { tone: "work" as const } : {}),
    what: "", bars, ...(notes.length ? { notes } : {}),
    status: [],
    states: [...(named ? [{ text: named.word, tone: "quiet" as const }] : []), ...(newest ? [LIVE[stateOf(newest)]] : [])],
    ...(named ? { link: runLink("Run", named.run) } : {}),
    ...(newest ? { live: runLink("Live run", newest) } : {}),
    ...(!named || named.kept || kept || state?.unread || newestLost(workflow)
      ? { gaps: [{ id: `${fork}:runs`, text: name }] } : {}),
    ...(named?.run.updatedAt ? { at: named.run.updatedAt } : {}),
    ...(kept === "held" ? { held: true as const } : {}),
  };
}

function foldedRow(folded: readonly Workflow[], held: boolean, recentGap: boolean): ServiceRow {
  const items = folded.map(({ id, name, runs, state, kept }) => {
    const own = runs.filter(branchRun);
    const result = state?.result ?? latestResult(own);
    const unread = state ? kept || state.unread : recentGap;
    const other = result || unread ? undefined : own.filter((run) => !unfinishedRun(run)).at(-1) ?? own.at(-1);
    const ended = result ?? (other && !unfinishedRun(other) ? other : undefined);
    return {
      id: `${id}`, lead: name,
      title: result ? wordOf(result) : unread ? "Result not read" : ended ? endedAs(ended) : other ? stateOf(other) : "No result",
      ...(ended?.updatedAt ? { at: ended.updatedAt } : {}),
    };
  });
  const newest = lastOf(items.flatMap(({ at }) => at ?? []));
  const [first, ...rest] = folded;
  return {
    id: "workflows:folded", icon: "refresh", part: plural(folded.length, "more workflow"),
    what: `${first?.name}${rest.length ? ` and ${plural(rest.length, "other")}` : ""}`,
    status: [], groups: [{ id: "folded", items }],
    ...(newest ? { at: newest } : {}),
    ...(held ? { held: true as const } : {}),
  };
}

/** Rows split into this sweep's and, under each older read's time, those it gave. */
function heldGroups(rows: readonly HeldRow[]): Pick<Page["sections"][number], "rows" | "held"> {
  const times = [...new Set(rows.flatMap(({ row, at }) => (row.held ? [at ?? ""] : [])))].sort().reverse();
  const held = times.map((at) => ({
    text: HELD, ...(at ? { at } : {}),
    rows: rows.flatMap((entry) => (entry.row.held && (entry.at ?? "") === at ? [entry.row] : [])),
  }));
  return { rows: rows.flatMap(({ row }) => (row.held ? [] : [row])), ...(held.length ? { held } : {}) };
}

function windowOf(shown: readonly Workflow[], observedAt: string, now: Date): string | undefined {
  if (shown.length && shown.every(({ kept, state }) => !kept && whole(state, observedAt))) return "14d";
  const oldest = Math.min(...shown.flatMap(({ runs }) => runs.filter(mainRun).map(({ createdAt }) => Date.parse(createdAt))));
  if (!Number.isFinite(oldest)) return undefined;
  const hours = Math.max(1, Math.floor((now.getTime() - oldest) / HOUR));
  return hours < 24 ? `${hours}h` : `${Math.min(13, Math.floor(hours / 24))}d`;
}

/** Runs: what failed and stands, then each workflow's strip. */
export function runsPage(
  input: ViewInput, fact: ServiceRunsFact | undefined, stale: boolean, sections: readonly ServiceSection[],
): Page {
  const history = readRunHistory(fact);
  const list = fact?.workflowReads?.find(({ object }) => object.endsWith("/actions/workflows?per_page=100"));
  const listGap = incomplete(list);
  const recentGap = stale || incomplete(fact?.read);
  const workflows = fact ? workflowsOf(fact, stale, !listGap) : [];
  const onPage = new Set(recentGap ? [] : [...new Map((history?.runs ?? []).map((run) => [run.id, run])).values()]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id).slice(0, RECENT_LIMIT).map(({ id }) => id));
  const failed = failedRuns(input, fact, workflows, sections, onPage);
  const blocked = sections.find(({ id }) => id === "blocked")?.rows ?? [];
  const isRed = ({ row }: Failed) => !!row && !row.held && blocked.includes(row);

  const order = (entry: Failed) => (isRed(entry) && entry.row ? blocked.indexOf(entry.row) : Infinity);
  const rows = [...failed].sort((a, b) => (order(a) === order(b)
    ? a.run.name.localeCompare(b.run.name) || a.run.id - b.run.id || a.run.attempt - b.run.attempt : order(a) - order(b)));

  const current = failed.filter(({ kept }) => !kept);
  const idsOf = (entries: readonly Failed[]) => new Set(entries.flatMap(({ workflow }) => workflow?.id ?? []));
  const proved = idsOf(current);
  const reds = idsOf(current.filter(isRed));
  const unresolved = current.filter(({ workflow }) => !workflow);
  const shownBlocked = Math.max(reds.size, unresolved.some(isRed) ? 1 : 0);
  const total = Math.max(proved.size, unresolved.length ? 1 : 0);
  const hidden = workflows.some(({ id, state, folded, runs }) => !proved.has(id) && (state
    ? state.unread || (!state.scope && runs.some(unplaced)) ||
      (!state.result && (!whole(state, fact?.read.observedAt ?? "") || !!state.missingAttempts?.length)) : !folded));
  const cutReads = fact?.workflowReads?.some(({ object, completeness }) => {
    const id = Number(/\/workflows\/(\d+)\/runs/.exec(object)?.[1]);
    return id && !proved.has(id) && completeness.kind === "cut";
  });
  const atLeast = listGap || recentGap || unresolved.length > 0 || hidden || !!cutReads;

  const shown = workflows.filter(({ folded }) => !folded);
  const folded = workflows.filter((workflow) => workflow.folded).sort((a, b) => a.name.localeCompare(b.name));
  const failing = (id: number) => rows.filter(({ workflow }) => workflow?.id === id);
  const placeOf = (name: string) => blocked.length + 1 + (ORDER.includes(name) ? ORDER.indexOf(name) : ORDER.length);
  const ranks = new Map(shown.map(({ id, name }) =>
    [id, Math.min(placeOf(name), ...failing(id).map((entry) => (isRed(entry) ? order(entry) : blocked.length)))]));
  const rank = ({ id }: Workflow) => ranks.get(id) ?? 0;
  const strips = [...shown].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.id - b.id)
    .map((workflow): HeldRow => ({
      row: workflowRow(workflow, onPage, failing(workflow.id).find((entry) => entry.main || isRed(entry)), reds.has(workflow.id), input.fork),
      at: workflow.state?.lastReadAt,
    }));
  if (folded.length) strips.push({
    row: foldedRow(folded, stale || !!fact?.read.failure, recentGap), at: fact?.read.retainedFrom ?? (stale ? fact?.read.observedAt : undefined),
  });

  const window = fact && windowOf(shown, fact.read.observedAt, input.now);
  const gap = !history ? "workflows" : listGap ? "workflow list" : recentGap && !stale ? "recent runs" : undefined;
  return {
    chip: { blocked: shownBlocked, other: total - shownBlocked, atLeast },
    sections: [
      ...(rows.length ? [{
        id: rows.some(isRed) ? "blocked" as const : "failed" as const, label: "Failed",
        ...heldGroups(rows.map((entry) => ({ row: failedRow(input, entry, isRed(entry)), at: entry.at }))),
      }] : []),
      ...(strips.length || gap ? [{
        id: "workflows" as const, label: "Workflows", ...(window ? { window } : {}), ...(gap ? { gap } : {}), ...heldGroups(strips),
      }] : []),
    ],
  };
}
