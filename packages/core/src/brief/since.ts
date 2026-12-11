// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { PAST_PR_PAGE } from "../config.js";
import type { ReadRecord } from "../evidence/index.js";
import type { Facts, ForkRuns, PastPrFact, RunFact } from "../facts.js";
import { classifyPr } from "../model/attribution.js";
import type { Model } from "../model/index.js";
import type { LineModel } from "../model/lines.js";

export interface SinceSlot {
  service: string;
  state:
    | "empty"
    | "occupied"
    | "done"
    | "waiting"
    | "broken"
    | "due"
    | "running"
    | "no-run"
    | "unknown"
    | "not-read";
  text: string;
}

export interface SinceRow {
  workflow: string;
  label: string;
  countText: string;
  slots: SinceSlot[];
}

export interface Since {
  basis: "seen" | "fallback" | "history-short" | "stale";
  from: string;
  asOf?: string;
  rows: SinceRow[];
}

const DAY_MS = 86_400_000;
const WORKFLOWS = Object.freeze([
  { workflow: "sync", label: "Sync Upstream" },
  { workflow: "template", label: "Sync Template" },
] as const);
type Workflow = (typeof WORKFLOWS)[number]["workflow"];

function completed(runs: readonly RunFact[], from: number, to: number): RunFact | undefined {
  return runs
    .filter((run) => run.status === "completed" && Date.parse(run.updatedAt) > from && Date.parse(run.updatedAt) <= to)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.id - a.id)[0];
}

type AreaReads = Partial<Record<"runs" | "github" | "upstream", readonly ReadRecord[]>>;

function runRead(
  line: LineModel, workflow: Workflow, run: RunFact | undefined,
  history: ForkRuns | undefined, from: number, reads: AreaReads,
): boolean {
  const records = reads.runs;
  if (records !== undefined) {
    const matching = records.filter((read) => read.source === line.fork.repo &&
      (read.object === "fork-runs" || (workflow === "template" && read.object === "template-runs")));
    if (matching.length) {
      const latest = Math.max(...matching.map((read) => Date.parse(read.observedAt)));
      return matching.filter((read) => Date.parse(read.observedAt) === latest)
        .every((read) => read.failure === undefined && read.completeness.kind === "complete");
    }
    const aggregate = records.filter((read) => read.source === "runs" && read.object === "runs");
    if (!aggregate.length) return false;
    const latest = Math.max(...aggregate.map((read) => Date.parse(read.observedAt)));
    if (!aggregate.filter((read) => Date.parse(read.observedAt) === latest)
      .every((read) => read.failure === undefined && read.completeness.kind === "complete"))
      return false;
    return !!history;
  }
  const coverage = history?.history?.[workflow];
  return !!run || !!coverage?.complete ||
    (coverage?.from !== undefined && Date.parse(coverage.from) <= from);
}

function goodAt(read: ReadRecord): number | undefined {
  const at = read.retainedFrom ?? (read.failure ? undefined : read.observedAt);
  return at === undefined ? undefined : Date.parse(at);
}

/** The oldest good observation among the reads that match; undefined when none matched or one failed unretained. */
function oldestRead(records: readonly ReadRecord[] | undefined, match: (read: ReadRecord) => boolean): number | undefined {
  const times = (records ?? []).filter(match).map(goodAt);
  if (!times.length || times.some((time) => time === undefined)) return undefined;
  return Math.min(...(times as number[]));
}

/** A full page of past PRs proves nothing older was left out only when its least recently updated row predates start. */
function pastCovers(past: readonly PastPrFact[], start: number): boolean {
  if (past.length < PAST_PR_PAGE) return true;
  const times = past.map((pr) => (pr.updatedAt === undefined ? Number.NaN : Date.parse(pr.updatedAt)));
  return !times.some(Number.isNaN) && Math.min(...times) < start;
}

function templateDue(model: Model, service: string): boolean {
  const rollout = model.rollout;
  const fork = rollout?.forks.find((candidate) => candidate.service === service);
  return !!rollout &&
    !fork?.unread &&
    rollout.schedule.templateOpeners.includes(service);
}

/** A successful sync run brought nothing only when reads after it show no sync PR it could have touched and lag 0. */
function broughtNothing(line: LineModel, run: RunFact, facts: Facts, reads: AreaReads): boolean {
  const end = Date.parse(run.updatedAt);
  const repo = facts.github.data?.repos[line.fork.repo];
  const githubAt = oldestRead(reads.github, (read) => read.object === line.fork.repo);
  const upstreamAt = oldestRead(reads.upstream, (read) => read.source === line.fork.upstream);
  if (!repo || !line.past || githubAt === undefined || upstreamAt === undefined) return false;
  if (githubAt < end || upstreamAt < end) return false;
  if ((repo.openPrs ?? Number.POSITIVE_INFINITY) > repo.prs.length) return false;
  if (repo.prs.some((pr) => classifyPr(pr) === "sync")) return false;
  const start = Date.parse(run.createdAt);
  if (!pastCovers(line.past, start)) return false;
  const touched = (time: string | undefined) => time !== undefined && Date.parse(time) >= start;
  if (line.past.some((pr) => classifyPr(pr) === "sync" && (touched(pr.createdAt) || touched(pr.mergedAt) || touched(pr.closedAt)))) {
    return false;
  }
  return line.upstream?.lag === 0;
}

function slotOf(
  line: LineModel, workflow: Workflow, label: string, run: RunFact | undefined,
  history: ForkRuns | undefined, model: Model, from: number, facts: Facts, reads: AreaReads,
  now: Date,
): SinceSlot {
  const slot = (state: SinceSlot["state"], text: string): SinceSlot => ({ service: line.fork.id, state, text });
  const subject = `${label} on ${line.fork.id}`;
  if (!runRead(line, workflow, run, history, from, reads))
    return slot("not-read", `${subject}: runs not read.`);
  if (history?.[workflow].some((entry) => entry.status !== "completed"))
    return slot("running", `${subject} is running.`);
  if (run?.conclusion === "action_required") {
    return slot("waiting", `${subject} is waiting for approval.`);
  }
  if (run && ["failure", "timed_out", "startup_failure"].includes(run.conclusion ?? "")) {
    return slot("broken", `${label} failed on ${line.fork.id}.`);
  }
  if (workflow === "template") {
    const rollout = model.rollout?.forks.find((fork) => fork.service === line.fork.id);
    if (rollout?.onTarget) return slot("done", `${line.fork.id} has merged ${model.rollout?.target.label}.`);
    if (rollout?.carries && rollout.pr) return slot("occupied", `${subject} has PR #${rollout.pr.number} open for ${model.rollout?.target.label}.`);
  }
  if (run?.conclusion === "success") {
    const start = Date.parse(run.createdAt);
    const end = Date.parse(run.updatedAt);
    const inRun = (time: string | undefined) => time !== undefined && Date.parse(time) >= start && Date.parse(time) <= end;
    const pr = workflow === "sync" ? line.syncPr?.pr : line.templatePr?.pr;
    const open = [...(pr ? [pr] : []), ...(facts.github.data?.repos[line.fork.repo]?.prs ?? []).filter((p) => classifyPr(p) === workflow)];
    const brought = open.find((p) => inRun(p.createdAt) || inRun(p.headAt))
      ?? line.past?.find((p) => classifyPr(p) === workflow && inRun(p.createdAt));
    if (brought) return slot("occupied", `${subject} brought changes to PR #${brought.number}.`);
    if (workflow === "sync" && broughtNothing(line, run, facts, reads)) {
      return slot("empty", `${subject} ran and found nothing new upstream.`);
    }
    const at = workflow === "sync"
      ? model.upstream.schedule.upstream
      : model.rollout?.schedule.template;
    const due = workflow === "sync"
      ? model.upstream.schedule.opens.includes(line.fork.id)
      : templateDue(model, line.fork.id);
    if (at && Date.parse(at) > now.getTime() && due)
      return slot("due", `${subject} is due at the next scheduled sync.`);
    return slot("unknown", `${subject} ran, effect unknown.`);
  }
  if (run) return slot("unknown", `${subject} finished ${run.conclusion ?? "with no result"}; effect unknown.`);
  const coverage = history?.history?.[workflow];
  const covered = coverage?.complete || (coverage?.from !== undefined && Date.parse(coverage.from) <= from);
  if (history && covered) {
    const syncAt = model.upstream.schedule.upstream;
    const templateAt = model.rollout?.schedule.template;
    const at = workflow === "sync" ? syncAt : templateAt;
    const due = workflow === "sync"
      ? model.upstream.schedule.opens.includes(line.fork.id)
      : templateDue(model, line.fork.id);
    if (at && Date.parse(at) > now.getTime() && due)
      return slot("due", `${subject} is due at the next scheduled sync.`);
    return slot("no-run", `No ${label} run finished on ${line.fork.id} in this window.`);
  }
  return slot("unknown", `${subject}: no completed run read in this window; effect unknown.`);
}

/** When the runs a sweep holds were read: the oldest good runs observation, undefined when it holds no runs. */
export function runsObservedAt(facts: Facts, reads: AreaReads = {}): string | undefined {
  if (!facts.runs.data) return undefined;
  const observations = reads.runs?.filter((read) => read.object === "fork-runs" || read.source === "runs")
    .map((read) => read.retainedFrom ?? (read.failure ? undefined : read.observedAt))
    .filter((time): time is string => time !== undefined);
  return observations?.length ? observations.sort((a, b) => Date.parse(a) - Date.parse(b))[0] : facts.runs.at;
}

function windowOf(model: Model, facts: Facts, now: Date, intervalMs: number, from: string | undefined, reads: AreaReads) {
  const observed = runsObservedAt(facts, reads);
  if (!observed || !facts.runs.data) return undefined;
  const sweptAt = model.sweptAt ?? observed;
  const stale = Date.parse(observed) < Date.parse(sweptAt) || !!facts.runs.error || now.getTime() - Date.parse(sweptAt) > 2 * intervalMs;
  const to = Date.parse(observed);
  const seenAt = from === undefined ? Number.NaN : Date.parse(from);
  const seen = Number.isFinite(seenAt) && seenAt < to;
  let start = stale || !seen ? to - DAY_MS : seenAt;
  let basis: Since["basis"] = stale ? "stale" : seen ? "seen" : "fallback";
  for (const line of model.lines) {
    const history = facts.runs.data[line.fork.repo];
    for (const { workflow } of WORKFLOWS) {
      if (history?.history?.[workflow].complete) continue;
      const oldest = history?.history?.[workflow].from ?? history?.[workflow].map((run) => run.createdAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
      if (!seen && oldest && Date.parse(oldest) > start && Date.parse(oldest) <= to) {
        start = Date.parse(oldest);
        if (!stale) basis = "history-short";
      }
    }
  }
  return { runs: facts.runs.data, observed, stale, basis, start, to };
}

/** from is a seen baseline when supplied; one unparseable or not before the runs observation is ignored for the preceding 24 hours. */
export function sinceOf(
  model: Model, facts: Facts, now: Date, intervalMs: number, from?: string, reads: AreaReads = {},
): Since | undefined {
  const window = windowOf(model, facts, now, intervalMs, from, reads);
  if (!window) return undefined;
  const { observed, stale, basis, start, to } = window;
  const rows: SinceRow[] = WORKFLOWS.map(({ workflow, label }) => {
    const runs = model.lines.map((line) => completed(facts.runs.data?.[line.fork.repo]?.[workflow] ?? [], start, to));
    const ok = runs.filter((run) => run?.conclusion === "success").length;
    return {
      workflow, label,
      countText: workflow === "template" && model.rollout
        ? `${model.rollout.merged}/${model.rollout.total} merged`
        : `${ok}/${model.lines.length} ran ok`,
      slots: model.lines.map((line, index) => slotOf(line, workflow, label, runs[index], facts.runs.data?.[line.fork.repo], model, start, facts, reads, now)),
    };
  });
  return { basis, from: new Date(start).toISOString(), ...(stale ? { asOf: observed } : {}), rows };
}

/** Each run and attempt ("id#attempt") of the last day's Sync Upstreams that its own slot proves brought nothing. */
export function emptySyncRuns(model: Model, facts: Facts, now: Date, reads: AreaReads = {}): ReadonlySet<string> {
  const window = windowOf(model, facts, now, Number.MAX_SAFE_INTEGER, new Date(now.getTime() - DAY_MS).toISOString(), reads);
  return new Set(model.lines.flatMap((line) => {
    const history = window?.runs[line.fork.repo];
    const run = window && completed(history?.sync ?? [], window.start, window.to);
    if (!run) return [];
    const { state } = slotOf(line, "sync", "Sync Upstream", run, history, model, window.start, facts, reads, now);
    return state === "empty" ? [`${run.id}#${run.attempt}`] : [];
  }));
}
