// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import {
  DECLARATION_PATH, HISTORY_DAYS, type LifecycleData as Lifecycle, LIFECYCLE_WORKFLOWS,
  type LifecycleKind,
} from "../config.js";
import type { CoreContext } from "../context.js";
import type { ReadRecord } from "../evidence/index.js";
import type { JobDetail, LifecycleRun, RunFact } from "../facts.js";
import type { Gh } from "../forge.js";
import { type Annotation, reasonFromAnnotations, reasonFromLog } from "../model/reason.js";
import { plainText, redactReason } from "../model/log-text.js";
import { failedJob, logUnread, ofAttempt, SYNC_BUILD } from "../model/workflow-failure.js";
import { ENVIRONMENT_TITLE } from "../rollout.js";
import { clip, errorText, pool } from "../util.js";
import { parseDeclaration } from "./github-parse.js";
import { type RawRun, toRun } from "./runs.js";

export interface LifecycleRead<T> {
  data: T;
  reads: ReadRecord[];
}
export type DetailCache = Record<string, LifecycleRead<JobDetail>>;
type LifecycleData = Lifecycle<LifecycleRun[]>;
export interface LifecycleState {
  runJobs: Record<string, LifecycleRead<JobDetail[]> & {
    run?: Pick<RunFact, "status" | "updatedAt">;
  }>;
  files: Record<string, LifecycleRead<string>>;
  lifecycle?: Partial<Record<LifecycleKind, LifecycleRead<LifecycleRun[]>>>;
}

const time = z.iso.datetime({ offset: true });
const stepSchema = z.strictObject({
  number: z.int().nonnegative(), name: z.string(), status: z.string(),
  conclusion: z.string().optional(), startedAt: time.optional(), completedAt: time.optional(),
});
export const jobSchema = z.strictObject({
  id: z.int().nonnegative(), name: z.string(), status: z.string(), conclusion: z.string().optional(),
  startedAt: time.optional(), completedAt: time.optional(), url: z.string(),
  steps: z.array(stepSchema), failedStep: z.string().optional(), reason: z.string().optional(),
  environment: z.array(z.string()).optional(), attempt: z.int().positive().optional(),
  log: z.enum(["read", "failed"]).optional(),
});
const recordSchema = z.strictObject({
  source: z.string(), object: z.string(), observedAt: time,
  completeness: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("complete") }),
    z.strictObject({
      kind: z.literal("cut"), reason: z.string(), read: z.int().nonnegative(), total: z.int().nonnegative(),
    }),
  ]),
  failure: z.string().optional(), retainedFrom: time.optional(), inferred: z.boolean().optional(),
});
const runSchema = z.strictObject({
  id: z.int().nonnegative(), name: z.string(), path: z.string(), event: z.string(),
  status: z.string(), conclusion: z.string().optional(), createdAt: time, updatedAt: time,
  branch: z.string().optional(), sha: z.string(), title: z.string(), url: z.string(),
  attempt: z.int().positive(), kind: z.enum(["refresh", "reset", "upgrade", "smoke", "sweeper"]),
  jobs: z.array(jobSchema).optional(), target: z.string().optional(),
});
const saved = <T extends z.ZodType>(schema: T) =>
  z.strictObject({ data: schema, reads: z.array(recordSchema).min(1) });
export const lifecycleStateSchema = z.strictObject({
  runJobs: z.record(z.string(), saved(z.array(jobSchema)).extend({
    run: z.strictObject({ status: z.string(), updatedAt: time }).optional(),
  })),
  files: z.record(z.string(), saved(z.string())),
  lifecycle: z.strictObject({
    refresh: saved(z.array(runSchema)).optional(), upgrade: saved(z.array(runSchema)).optional(),
    smoke: saved(z.array(runSchema)).optional(), sweeper: saved(z.array(runSchema)).optional(),
    reset: saved(z.array(runSchema)).optional(),
  }).optional(),
});

function record(ctx: CoreContext, source: string, object: string): ReadRecord {
  return { source, object, observedAt: ctx.clock.now().toISOString(), completeness: { kind: "complete" } };
}
const JOB_LOG_CUT = "Job log character limit";
const reusableJobReads = (reads: readonly ReadRecord[]) =>
  reads.every((r) => r.failure === undefined &&
    (r.completeness.kind === "complete" || r.completeness.reason === JOB_LOG_CUT));
const obsoleteLogCut = (read: ReadRecord) =>
  read.completeness.kind === "cut" && read.completeness.reason === JOB_LOG_CUT &&
  read.completeness.read < JOB_LOG_LIMIT && read.completeness.total <= JOB_LOG_LIMIT;
/** Failure-free complete reads and job-log cuts that a current-limit read cannot complete. */
export const settledJobReads = (reads: readonly ReadRecord[]) =>
  reusableJobReads(reads) && !reads.some(obsoleteLogCut);

export function loadDetailCache(state: unknown): { cache: DetailCache; dropped: string[] } {
  const cache: DetailCache = {};
  const parsed = z.record(z.string(), z.unknown()).safeParse(state);
  if (!parsed.success) return { cache, dropped: ["(whole cache)"] };
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(parsed.data)) {
    const entry = saved(jobSchema).safeParse(value);
    if (entry.success && entry.data.data.status === "completed" &&
        key.endsWith(`#${entry.data.data.id}`) && reusableJobReads(entry.data.reads)) cache[key] = entry.data;
    else dropped.push(key);
  }
  return { cache, dropped };
}

function details(state: unknown, ctx: CoreContext) {
  const { cache, dropped } = loadDetailCache(state);
  const reads: ReadRecord[] = dropped.length ? [{
    ...record(ctx, "persist", "detail-cache"), failure: `Dropped invalid detail cache entries: ${dropped.join(", ")}`,
  }] : [];
  return { cache, reads };
}

async function observe<T>(
  ctx: CoreContext, reads: ReadRecord[], path: string, call: () => Promise<T>,
): Promise<T | undefined> {
  const read = record(ctx, "github", path);
  try {
    const data = await call();
    reads.push(read);
    return data;
  } catch (error) {
    reads.push({ ...read, failure: errorText(error) });
    return undefined;
  }
}

function retain<T>(previous: LifecycleRead<T> | undefined, reads: ReadRecord[]): T | undefined {
  if (!previous) return undefined;
  for (let i = 0; i < reads.length; i++) {
    const read = reads[i];
    if (!read?.failure) continue;
    const prior = previous.reads.find((r) => r.source === read.source &&
      r.object.split("?")[0] === read.object.split("?")[0]);
    const retainedFrom = prior?.retainedFrom ?? (prior?.failure === undefined ? prior?.observedAt : undefined);
    if (retainedFrom) reads[i] = { ...read, retainedFrom };
  }
  reads.push(...previous.reads.filter((r) =>
    !reads.some((next) => next.source === r.source && next.object === r.object)));
  return previous.data;
}

const JOB_JQ = "{id, name, status, conclusion, started_at, completed_at, html_url, run_attempt, steps: [(.steps // [])[] | {number, name, status, conclusion, started_at, completed_at}]}";
interface RawJob {
  id: number; name: string; status: string; conclusion: string | null;
  started_at: string | null; completed_at: string | null; html_url: string; run_attempt?: number;
  steps: { number: number; name: string; status: string; conclusion: string | null;
    started_at?: string | null; completed_at?: string | null }[];
}
function toJob(j: RawJob): JobDetail {
  const steps = j.steps.map((s) => ({
    number: s.number, name: s.name, status: s.status, conclusion: s.conclusion ?? undefined,
    startedAt: s.started_at ?? undefined, completedAt: s.completed_at ?? undefined,
  }));
  return {
    id: j.id, name: j.name, status: j.status, conclusion: j.conclusion ?? undefined,
    startedAt: j.started_at ?? undefined, completedAt: j.completed_at ?? undefined,
    url: j.html_url, steps, failedStep: steps.find((s) => s.conclusion === "failure")?.name,
    ...(j.run_attempt ? { attempt: j.run_attempt } : {}),
  };
}
// Bound parsing's extra line arrays, not the download: gh.text already holds the whole log.
export const JOB_LOG_LIMIT = 4 * 1024 * 1024;

async function explain(gh: Gh, repo: string, job: JobDetail, readLog: boolean, ctx: CoreContext) {
  const reads: ReadRecord[] = [];
  if (!failedJob(job)) return reads;
  const path = `repos/${repo}/check-runs/${job.id}/annotations?per_page=100`;
  const annotations = await observe(ctx, reads, path, () =>
    gh.pages<Annotation>(path, ".[] | {level: .annotation_level, title, message}"));
  if (annotations) {
    job.reason = reasonFromAnnotations(annotations, job.name === SYNC_BUILD);
    job.environment = annotations.filter((a) => a.level === "failure" && a.title === ENVIRONMENT_TITLE)
      .map((a) => clip(redactReason(plainText(a.message)), 500)).slice(0, 5);
  }
  if (job.reason && !readLog) return reads;
  return [...reads, ...await readJobLog(gh, repo, job, ctx)];
}

async function readJobLog(gh: Gh, repo: string, job: JobDetail, ctx: CoreContext) {
  const reads: ReadRecord[] = [];
  const logPath = `repos/${repo}/actions/jobs/${job.id}/logs`;
  const log = await observe(ctx, reads, logPath, () => gh.text(logPath));
  job.log = log === undefined ? "failed" : "read";
  if (log !== undefined) {
    const text = log.slice(-JOB_LOG_LIMIT);
    if (text.length < log.length) {
      const read = reads.pop();
      if (read) reads.push({ ...read, completeness: {
        kind: "cut", read: text.length, total: log.length, reason: JOB_LOG_CUT,
      } });
    }
    job.reason = reasonFromLog(text, job.name === SYNC_BUILD) ?? job.reason;
  }
  return reads;
}

async function refreshJobLog(
  gh: Gh, repo: string, known: LifecycleRead<JobDetail>, ctx: CoreContext,
): Promise<LifecycleRead<JobDetail>> {
  const path = `repos/${repo}/actions/jobs/${known.data.id}/logs`;
  const isLog = (r: ReadRecord) => r.source === "github" && r.object === path;
  const prior = known.reads.find((r) => isLog(r) && obsoleteLogCut(r));
  if (!prior) return known;
  const data = { ...known.data };
  const fresh = await readJobLog(gh, repo, data, ctx);
  const failed = fresh.some((r) => r.failure !== undefined);
  return {
    data: failed ? known.data : data,
    reads: [
      ...known.reads.filter((r) => !isLog(r) || (failed && r.failure === undefined)),
      ...fresh.map((r) => failed ? { ...r, retainedFrom: prior.retainedFrom ?? prior.observedAt } : r),
    ],
  };
}

function put(cache: DetailCache, repo: string, data: JobDetail, reads: ReadRecord[]) {
  if (data.status === "completed" && settledJobReads(reads)) cache[`${repo}#${data.id}`] = { data, reads };
}
export async function readJob(
  gh: Gh, state: unknown, repo: string, id: number, name: string, ctx: CoreContext,
) {
  const { cache, reads } = details(state, ctx);
  const known = cache[`${repo}#${id}`];
  if (known) {
    const refreshed = await refreshJobLog(gh, repo, known, ctx);
    put(cache, repo, refreshed.data, refreshed.reads);
    return { data: refreshed.data, cache, reads: [...reads, ...refreshed.reads] };
  }
  const path = `repos/${repo}/actions/jobs/${id}`;
  const raw = await observe(ctx, reads, path, () => gh.rest<RawJob>(path, JOB_JQ));
  if (!raw) return { data: undefined, cache, reads };
  const data = toJob(raw);
  const explanation = await explain(gh, repo, data, /java build/i.test(name), ctx);
  put(cache, repo, data, [...reads.filter((r) => r.source !== "persist"), ...explanation]);
  return { data, cache, reads: [...reads, ...explanation] };
}

function timed(job: JobDetail): boolean {
  return job.steps.length === 0 || job.steps.some((s) => s.startedAt !== undefined);
}
export function jobsKey(run: Pick<RunFact, "id" | "attempt">): string {
  return `${run.id}#${run.attempt}`;
}

export function jobsReadWhole(reads: readonly ReadRecord[], repo: string, run: Pick<RunFact, "id" | "attempt">): boolean {
  const path = `repos/${repo}/actions/runs/${run.id}/attempts/${run.attempt}/jobs?`;
  const listing = reads.filter((r) => r.source === "github" && r.object.startsWith(path));
  return listing.length > 0 && listing.every((r) =>
    r.failure === undefined && r.retainedFrom === undefined && r.completeness.kind === "complete");
}

/** Reads one completed attempt's jobs with each failed job's reason, once: a settled read is kept. */
export async function readFailedRun(
  gh: Gh, state: DetailCache, repo: string, run: Pick<RunFact, "id" | "attempt">, ctx: CoreContext,
  previous: LifecycleRead<JobDetail[]> | undefined,
): Promise<{ jobs: LifecycleRead<JobDetail[]> | undefined; cache: DetailCache; reads: ReadRecord[] }> {
  const kept = previous && jobsReadWhole(previous.reads, repo, run) ? previous : undefined;
  if (kept && settledJobReads(kept.reads) && !kept.data.some((job) => failedJob(job) && ofAttempt(job, run.attempt) && logUnread(job))) {
    return { jobs: kept, cache: state, reads: kept.reads };
  }
  const { data, cache, reads } = await readRunJobs(gh, state, repo, run, ctx, previous);
  const usable = data?.every((job) => jobSchema.safeParse(job).success) && jobsReadWhole(reads, repo, run);
  const jobs = data && usable
    ? { data, reads: reads.filter((r) => r.source !== "persist") } : kept;
  return { jobs, cache, reads };
}

export async function readRunJobs(
  gh: Gh, state: unknown, repo: string, run: Pick<RunFact, "id" | "attempt">, ctx: CoreContext,
  previous?: LifecycleRead<JobDetail[]>,
  listingOnly = false,
) {
  const { cache, reads } = details(state, ctx);
  const jobs = new Map<number, RawJob>();
  let total = 0;
  for (let page = 1; ; page++) {
    const path = `repos/${repo}/actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=100&page=${page}`;
    const response = await observe(ctx, reads, path, () =>
      gh.rest<{ total: number; jobs: RawJob[] }>(path, `{total: .total_count, jobs: [.jobs[] | ${JOB_JQ}]}`));
    if (!response) return { data: retain(previous, reads), cache, reads };
    total = response.total;
    const before = jobs.size;
    for (const job of response.jobs) jobs.set(job.id, job);
    if (jobs.size >= total) break;
    if (page >= 100 || jobs.size === before) {
      const read = reads.pop();
      if (read) reads.push({ ...read, completeness: {
        kind: "cut", read: jobs.size, total, reason: "Run jobs page limit or short read",
      } });
      break;
    }
  }
  if (listingOnly) return { data: [...jobs.values()].map(toJob), cache, reads };
  const listing = [...reads];
  const results = await pool([...jobs.values()], 3, async (raw) => {
    const job = toJob(raw);
    const syncBuild = job.name === SYNC_BUILD && failedJob(job);
    if (syncBuild && !ofAttempt(job, run.attempt)) return { data: job, reads: [] };
    const annotations = `repos/${repo}/check-runs/${job.id}/annotations`;
    const log = `repos/${repo}/actions/jobs/${job.id}/logs`;
    const previousReads = previous?.reads.filter((r) => r.source === "github" &&
      (r.object.split("?")[0] === annotations || r.object === log)) ?? [];
    const previousJob = previous?.data.find((j) => j.id === job.id);
    const known = cache[`${repo}#${job.id}`] ??
      (previousJob && previousReads.some(obsoleteLogCut)
        ? { data: previousJob, reads: previousReads } : undefined);
    if (known && !(syncBuild && logUnread(known.data)) && known.data.status === job.status && known.data.conclusion === job.conclusion &&
        known.data.attempt === job.attempt && timed(known.data)) {
      const refreshed = await refreshJobLog(gh, repo, known, ctx);
      const kept = { ...refreshed.data, ...job, reason: refreshed.data.reason, environment: refreshed.data.environment };
      const explanation = refreshed.reads.filter((r) => r.source === "github" &&
        (r.object.split("?")[0] === annotations || r.object === log));
      put(cache, repo, kept, [...listing.filter((r) => r.source !== "persist"), ...explanation]);
      return { data: kept, reads: explanation };
    }
    const explanation = await explain(gh, repo, job, syncBuild, ctx);
    put(cache, repo, job, [...listing.filter((r) => r.source !== "persist"), ...explanation]);
    return { data: job, reads: explanation };
  });
  reads.push(...results.flatMap((r) => r.reads));
  const data = results.map((r) => r.data);
  return { data, cache, reads };
}

export function declarationPath(sha: string, ctx: CoreContext): string {
  return `repos/${ctx.stackRepo}/contents/${DECLARATION_PATH}?ref=${encodeURIComponent(sha)}`;
}

type Declarations = Map<string, Promise<LifecycleRead<string | undefined>>>;

async function readDeclaration(
  gh: Gh, sha: string, files: LifecycleState["files"], ctx: CoreContext,
): Promise<LifecycleRead<string | undefined>> {
  const path = declarationPath(sha, ctx);
  const evidence: ReadRecord[] = [];
  const file = await observe(ctx, evidence, path, () => gh.rest<{ text: string }>(path, "{text: (.content | @base64d)}"));
  const version = file && parseDeclaration(file.text)?.stackVersion;
  if (file && !version) {
    const read = evidence.pop();
    if (read) evidence.push({ ...read, failure: "Declaration has no valid stackVersion" });
  }
  if (version) files[sha] = { data: version, reads: evidence };
  return { data: version, reads: evidence };
}

async function targetOf(
  gh: Gh, run: RunFact, files: LifecycleState["files"], pending: Declarations,
  reads: ReadRecord[], ctx: CoreContext, byTitle = true,
): Promise<string | undefined> {
  const title = byTitle ? /stackVersion to (v\d+\.\d+\.\d+)/.exec(run.title)?.[1] : undefined;
  if (title) return title;
  const known = files[run.sha];
  if (known) { reads.push(...known.reads); return known.data; }
  let read = pending.get(run.sha);
  if (!read) {
    read = readDeclaration(gh, run.sha, files, ctx);
    pending.set(run.sha, read);
  }
  const { data, reads: evidence } = await read;
  reads.push(...evidence);
  return data;
}

export async function readLifecycle(gh: Gh, detailState: unknown, previous: unknown, ctx: CoreContext) {
  const loaded = lifecycleStateSchema.safeParse(previous ?? { runJobs: {}, files: {} });
  const state: LifecycleState = loaded.success ? loaded.data : { runJobs: {}, files: {} };
  const detail = details(detailState, ctx);
  const reads = detail.reads;
  if (!loaded.success) reads.push({
    ...record(ctx, "persist", "lifecycle-cache"), failure: "Dropped invalid lifecycle cache",
  });
  const data: LifecycleData = { refresh: [], upgrade: [], sweeper: [] };
  const since = new Date(ctx.clock.now().getTime() - HISTORY_DAYS * 86_400_000).toISOString().slice(0, 10);
  const kinds = Object.keys(LIFECYCLE_WORKFLOWS) as LifecycleKind[];
  const declarations: Declarations = new Map();
  const perKind = await pool(kinds, 2, async (kind) => {
    const byId = new Map<number, RunFact>();
    let failed = false;
    const evidence: ReadRecord[] = [];
    for (let page = 1; ; page++) {
      const path = `repos/${ctx.stackRepo}/actions/workflows/${LIFECYCLE_WORKFLOWS[kind]}/runs?per_page=60&created=${encodeURIComponent(`>=${since}`)}&page=${page}`;
      const result = await observe(ctx, evidence, path, () => gh.rest<{ total: number; runs: RawRun[] }>(
        path, "{total: .total_count, runs: [.workflow_runs[] | {id, name, path, event, status, conclusion, created_at, updated_at, head_branch, head_sha, display_title, html_url, run_attempt}]}",
      ));
      if (!result) { failed = true; break; }
      const before = byId.size;
      for (const raw of result.runs) byId.set(raw.id, toRun(raw));
      if (byId.size >= result.total) break;
      if (page >= 100 || byId.size === before) {
        const read = evidence.pop();
        if (read) evidence.push({ ...read, completeness: {
          kind: "cut", read: byId.size, total: result.total, reason: "Lifecycle page limit or short read",
        } });
        break;
      }
    }
    if (failed) {
      const kept = retain(state.lifecycle?.[kind], evidence);
      if (kept) {
        data[kind] = kept;
        const from = evidence.filter((r) => r.failure).map((r) => r.retainedFrom);
        data.retainedFrom = { ...data.retainedFrom,
          [kind]: from.every((at) => at !== undefined) ? from.sort()[0] ?? null : null };
      }
      else if (kind !== "smoke" && kind !== "reset") data[kind] = [];
    } else {
      const entries = await pool([...byId.values()], 3, async (run) => {
        const runReads: ReadRecord[] = [];
        const entry: LifecycleRun = { ...run, kind };
        if (kind !== "refresh" && kind !== "upgrade" && kind !== "reset") return { entry, reads: runReads };
        const known = state.runJobs[jobsKey(run)];
        const settled = run.status === "completed" && known &&
          known.run?.status === "completed" && known.run.updatedAt === run.updatedAt &&
          settledJobReads(known.reads) && known.data.every((j) => j.status === "completed" && timed(j));
        if (settled) { entry.jobs = known.data; runReads.push(...known.reads); }
        else {
          const jobs = await readRunJobs(gh, detail.cache, ctx.stackRepo, run, ctx, known);
          Object.assign(detail.cache, jobs.cache);
          runReads.push(...jobs.reads);
          entry.jobs = jobs.data;
          if (jobs.data) state.runJobs[jobsKey(run)] = {
            data: jobs.data, reads: jobs.reads,
            run: settledJobReads(jobs.reads) ? { status: run.status, updatedAt: run.updatedAt } : known?.run,
          };
        }
        if (kind !== "reset") entry.target = await targetOf(gh, run, state.files, declarations, runReads, ctx);
        else if (ctx.words === "app" && run.status === "completed" && run.conclusion === "success")
          entry.target = await targetOf(gh, run, state.files, declarations, runReads, ctx, false);
        return { entry, reads: runReads };
      });
      data[kind] = entries.map((r) => r.entry);
      evidence.push(...entries.flatMap((r) => r.reads));
    }
    state.lifecycle ??= {};
    const read = data[kind];
    if (read) state.lifecycle[kind] = { data: read, reads: evidence };
    return evidence;
  });
  reads.push(...perKind.flat());
  return { data, reads, state, cache: detail.cache };
}

/** A poll's read that GitHub cut short, which must not replace what is known. */
export const failedIfCut = (read: ReadRecord): ReadRecord =>
  read.completeness.kind === "cut" ? { ...read, failure: read.failure ?? read.completeness.reason } : read;

export async function pollRun(
  gh: Gh, state: unknown, previous: LifecycleRead<LifecycleRun>, ctx: CoreContext,
) {
  const { cache, reads } = details(state, ctx);
  const path = `repos/${ctx.stackRepo}/actions/runs/${previous.data.id}`;
  const raw = await observe(ctx, reads, path, () => gh.rest<RawRun>(
    path, "{id, name, path, event, status, conclusion, created_at, updated_at, head_branch, head_sha, display_title, html_url, run_attempt}",
  ));
  if (!raw) return { data: retain(previous, reads) ?? previous.data, cache, reads };
  const fresh = toRun(raw);
  const sameAttempt = fresh.attempt === previous.data.attempt;
  const known = sameAttempt && previous.data.jobs ? {
    data: previous.data.jobs, reads: previous.reads.filter((r) =>
      r.object.includes("/jobs?") || r.object.includes("/check-runs/") || r.object.endsWith("/logs")),
  } : undefined;
  const jobs = await readRunJobs(gh, cache, ctx.stackRepo, fresh, ctx, known);
  const isCut = (r: ReadRecord) => r.object.includes("/jobs?") && r.completeness.kind === "cut";
  if (known && jobs.reads.some(isCut)) {
    jobs.reads = jobs.reads.map((r) => (isCut(r) ? failedIfCut(r) : r));
    jobs.data = retain(known, jobs.reads);
  }
  const data = { ...previous.data, ...fresh, jobs: jobs.data };
  const targetReads = previous.data.target === undefined ? [] : previous.reads.filter((r) =>
    r.source === "github" && r.object === declarationPath(previous.data.sha, ctx));
  return { data, cache: jobs.cache, reads: [...reads, ...jobs.reads, ...targetReads] };
}
