// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import type { CoreContext } from "../context.js";
import type { ReadRecord } from "../evidence/index.js";
import type { RunFact } from "../facts.js";
import { failureOf, ForgeError, type Gh, keepFailures } from "../forge.js";
import { workflowRunFailed } from "../model/workflow-failure.js";
import {
  attemptKey, automation, branchRun, decisiveRun, latestResult, mainRun, ONLY_PR, RECENT_LIMIT as LIMIT, runOrder, serviceRun,
  type ServiceRun, type ServiceRunsFact, serviceWorkflow, unfinishedRun, WINDOW_MS, workflowGroups, type WorkflowHistory,
} from "../service-runs.js";
import { errorText, pool } from "../util.js";
import { jobsKey, type LifecycleState, readRunJobs, settledJobReads } from "./lifecycle.js";

const WORKFLOW_LIMIT = 30;
const REFRESH_MS = 6 * 60 * 60 * 1000;
const RUN_FIELDS = `{id, workflowId: .workflow_id, name, path, branch: .head_branch, attempt: .run_attempt, status, conclusion, createdAt: .created_at, startedAt: .run_started_at, updatedAt: .updated_at, url: .html_url, event, prNumber: ${ONLY_PR}, revision: .head_sha, title: .display_title}`;
const PAGE_JQ = `{total: .total_count, runs: [.workflow_runs[] | ${RUN_FIELDS}]}`;
const LIST_JQ = '{total: .total_count, workflows: [.workflows[] | {id, name, path, state}]}';
const listSchema = z.object({
  total: z.int().nonnegative(), workflows: z.array(serviceWorkflow).max(100),
}).refine(({ total, workflows }) =>
  total >= workflows.length && new Set(workflows.map(({ id }) => id)).size === workflows.length);
const observedRun = serviceRun.extend({
  name: z.string().trim().nullish(),
  path: z.string().trim().nullish().transform((value) => value || undefined),
  status: serviceRun.shape.status.nullish().transform((value) => value ?? "unknown"),
  startedAt: serviceRun.shape.startedAt.unwrap().nullish().transform((value) => value ?? undefined),
  updatedAt: serviceRun.shape.updatedAt.unwrap().nullish().transform((value) => value ?? undefined),
  branch: z.string().trim().nullish().transform((value) => value || undefined),
  event: z.string().trim().nullish().transform((value) => value || undefined),
  prNumber: z.int().positive().nullish().transform((value) => value ?? undefined),
  revision: z.string().trim().nullish().transform((value) => value || undefined),
  title: z.string().nullish().transform((value) => value ?? undefined),
  conclusion: z.string().nullish().transform((value) => value ?? undefined),
}).transform(({ name, ...run }) => ({ ...run, name: name || `Workflow #${run.workflowId}` }));
const pageSchema = z.object({
  total: z.int().nonnegative(), runs: z.array(observedRun).max(LIMIT),
}).refine(({ total, runs }) => total >= runs.length && new Set(runs.map(({ id }) => id)).size === runs.length,
  "Run counts or IDs are inconsistent");

type Page = { total: number; runs: ServiceRun[] };
const complete = Object.freeze({ kind: "complete" } as const);
const oldest = (page: Page) => Math.min(...page.runs.map(({ createdAt }) => Date.parse(createdAt)));
const overlaps = (page: Page, at: number) => page.total === page.runs.length || oldest(page) <= at;
const finished = ({ status }: ServiceRun) => status === "completed";
const notFound = (error: unknown) => error instanceof ForgeError && /\bHTTP 404\b/.test(error.message);

function pageCompleteness(page: Page, limit: number, reason: string): ReadRecord["completeness"] {
  // A full page is the Runs tab's designed bound, not a short read; only a short page is incomplete.
  return page.runs.length < limit && page.total > page.runs.length ?
    { kind: "cut", reason, read: page.runs.length, total: page.total } : complete;
}

async function readPage(gh: Gh, object: string, limit: number, workflowId?: number): Promise<Page> {
  const page = pageSchema.parse(await gh.rest<unknown>(object, PAGE_JQ));
  if (page.runs.length > limit || page.runs.some((run) => workflowId !== undefined && run.workflowId !== workflowId))
    throw new Error(`Unexpected run history for ${object}`);
  return page;
}

async function readFailure(
  gh: Gh, ctx: CoreContext, repo: string, run: ServiceRun,
  cache: LifecycleState["runJobs"], reads: ReadRecord[],
) {
  const key = jobsKey(run);
  const known = cache[key];
  const listing = known?.reads.filter((record) => record.object.startsWith(
    `repos/${repo}/actions/runs/${run.id}/attempts/${run.attempt}/jobs?`,
  ));
  let jobs = known && listing?.length && settledJobReads(listing) ? known.data : undefined;
  if (!jobs) {
    try {
      const result = await readRunJobs(gh, {}, repo, run, ctx, undefined, true);
      reads.push(...result.reads);
      if (settledJobReads(result.reads)) jobs = result.data;
    } catch (error) {
      reads.push({
        source: "github", object: `repos/${repo}/actions/runs/${run.id}/attempts/${run.attempt}/jobs`,
        observedAt: ctx.clock.now().toISOString(), completeness: { kind: "complete" },
        failure: errorText(error),
      });
    }
  }
  const failed = jobs?.filter(workflowRunFailed).map((job) => ({
    name: job.name,
    step: job.failedStep ?? job.steps.find(workflowRunFailed)?.name,
  }));
  const job = failed?.find(({ step }) => step) ?? failed?.[0];
  return { run, job: job?.name.trim() || undefined, step: job?.step?.trim() || undefined };
}

type WorkflowRead =
  | { kind: "skipped" | "failed" | "missing" }
  | { kind: "page"; page: Page; branchOnly: boolean; observedAt: string; earlier?: ServiceRun };

const inScope = (run: ServiceRun, scope: WorkflowHistory["scope"], carriedBranch?: string) =>
  scope === "main" && mainRun(run) || branchRun(run) && (scope === "off-main" || run.branch === carriedBranch);

export function decideWorkflow(
  state: WorkflowHistory, runs: ServiceRun[], recent: Page | undefined, read: WorkflowRead, cutoff: number,
  sameScope = true,
): WorkflowHistory | undefined {
  if (read.kind === "missing") return undefined;

  const prior = state.result;
  const standing = prior && workflowRunFailed(prior) ? prior : undefined;
  const candidates = runs.filter((run) => inScope(run, state.scope, standing?.branch));
  const joinPage = read.kind === "page" && !read.branchOnly ? read.page : recent;
  const joined = sameScope && !!state.lastReadAt && !!joinPage && overlaps(joinPage, Date.parse(state.lastReadAt));
  const fresh = new Set((read.kind === "page" ? read.page : recent)?.runs);
  if (read.kind === "page" && read.earlier) fresh.add(read.earlier);
  const canPass = (run: ServiceRun) => read.kind === "failed" ? run === prior : joined || fresh.has(run);
  const possible = [...(prior && (standing || inScope(prior, state.scope)) ? [prior] : []), ...candidates];
  const passesOrFails = possible.filter((run) => workflowRunFailed(run) ||
    (canPass(run) && (!standing || run.branch === standing.branch)));
  let result = latestResult(passesOrFails);
  if (result && state.scope === "main" && result.branch !== "main" && !workflowRunFailed(result))
    result = latestResult(possible.filter((run) => mainRun(run) && (workflowRunFailed(run) || canPass(run))));
  const pass = result && !workflowRunFailed(result) ? result : undefined;
  if (read.kind !== "failed" && pass && candidates.some((run) => runOrder(run, pass) > 0 &&
    run.attempt > 1 && !decisiveRun(run) &&
    candidates.filter((earlier) => earlier.id === run.id && earlier.attempt < run.attempt && finished(earlier)).length < run.attempt - 1))
    result = undefined;

  let wholeSince = state.wholeSince ? Math.max(cutoff, Date.parse(state.wholeSince)) : Infinity;
  if (read.kind === "page") {
    const { page, branchOnly } = read;
    const covered = state.scope && page.runs.every((run) => run.event && (run.event.startsWith("pull_request") || run.branch));
    const older = joined ? wholeSince : Infinity;
    wholeSince = !covered ? Infinity : branchOnly ? older :
      overlaps(page, cutoff) ? cutoff : Math.max(cutoff, Math.min(oldest(page), older));
  }
  return { ...state, result, lastReadAt: read.kind === "page" ? read.observedAt : state.lastReadAt,
    unread: read.kind === "failed" ? true : state.unread,
    wholeSince: Number.isFinite(wholeSince) ? new Date(wholeSince).toISOString() : undefined };
}

/** The history with one attempt as a later poll read it; every other attempt and read time stays. */
export function withAttempt(fact: ServiceRunsFact, { sha, polled, ...read }: RunFact): ServiceRunsFact {
  const { history } = fact;
  const parsed = observedRun.safeParse({ ...read, ...polled, revision: sha });
  const aged = Date.parse(read.createdAt) < Date.parse(fact.read.observedAt) - WINDOW_MS;
  if (!history || !parsed.success || aged) return fact;
  const run: ServiceRun = parsed.data;
  const { workflowId } = run;
  const known = history.runs.find((own) => attemptKey(own) === attemptKey(run));
  if (known && finished(known)) return fact;
  const state = history.workflows?.find(({ id }) => id === workflowId);
  const runs = known ? history.runs.map((own) => (own === known ? run : own)) : [...history.runs, run];
  // Only the standing result and this attempt may pass: the poll read no other attempt.
  const passable = { total: 0, runs: [...(state?.result ? [state.result] : []), run] };
  const next = state && decideWorkflow(
    state, runs.filter((own) => own.workflowId === workflowId), passable, { kind: "skipped" }, 0, false);
  return { ...fact, history: {
    ...history, runs,
    failures: next?.result === run ? [
      ...history.failures.filter((failure) => failure.run.workflowId !== workflowId),
      ...(workflowRunFailed(run) ? [{ run: { ...run, path: run.path ?? state?.path } }] : []),
    ] : history.failures,
    ...(history.workflows && next ? { workflows: history.workflows.map((own) => (own === state ? next : own)) } : {}),
  } };
}

async function collectWorkflow(input: {
  gh: Gh; repo: string; workflow: z.infer<typeof serviceWorkflow>; prior?: WorkflowHistory;
  recent?: Page; priorRuns: ReadonlyMap<string, ServiceRun>; now: number; cutoff: number; observed: Map<string, ServiceRun>; read: ReadRecord;
  records: ReadRecord[];
}): Promise<WorkflowHistory | undefined> {
  const { gh, repo, workflow, prior, recent, priorRuns, now, cutoff, observed, read, records } = input;
  const { id } = workflow;
  const result = prior?.result;
  const standing = result && workflowRunFailed(result) ? result : undefined;
  const carriedBranch = standing?.branch !== "main" ? standing?.branch : undefined;
  const runs = () => [...observed.values()].filter(({ workflowId }) => workflowId === id);
  const held = runs();
  const checked = prior?.mainReadAt ? Date.parse(prior.mainReadAt) : -Infinity;
  const heldUnfinished = held.some((run) => mainRun(run) &&
    unfinishedRun(priorRuns.get(attemptKey(run)) ?? run) &&
    !held.some((other) => other.id === run.id && other.attempt > run.attempt));
  const refreshMain = !recent || !overlaps(recent, checked) || now - checked >= REFRESH_MS ||
    recent.runs.some((run) => run.workflowId === id && mainRun(run) &&
      (run.attempt > 1 || Date.parse(run.createdAt) >= checked) && !priorRuns.has(attemptKey(run)));
  const state: WorkflowHistory = { ...prior, ...workflow };
  const decide = (outcome: WorkflowRead) =>
    decideWorkflow(state, runs(), recent, outcome, cutoff, prior?.scope === state.scope);
  if (!refreshMain && !standing && !heldUnfinished && !prior?.unread) return decide({ kind: "skipped" });

  const object = `repos/${repo}/actions/workflows/${id}/runs`;
  let page: Page;
  let branchOnly = false;
  let target = `${object}?branch=main&per_page=${WORKFLOW_LIMIT}`;
  const savePage = (page: Page) => {
    records.push({ ...read, object: target, completeness: pageCompleteness(page, WORKFLOW_LIMIT, "Workflow runs history limited") });
  };
  const readBranch = async () => {
    branchOnly = !!carriedBranch;
    target = `${object}?per_page=${WORKFLOW_LIMIT}${carriedBranch ? `&branch=${encodeURIComponent(carriedBranch)}` : ""}`;
    const page = await readPage(gh, target, WORKFLOW_LIMIT, id);
    if (carriedBranch && page.runs.some((run) => run.branch !== carriedBranch))
      throw new Error(`Unexpected branch for workflow ${id}`);
    return page;
  };
  try {
    if (!refreshMain && (state.scope === "off-main" || carriedBranch)) {
      page = await readBranch();
    } else {
      page = await readPage(gh, target, WORKFLOW_LIMIT, id);
      if (page.runs.some((run) => run.branch && run.branch !== "main"))
        throw new Error(`Unexpected main history for workflow ${id}`);
      state.mainReadAt = read.observedAt;
      if (page.runs.some(mainRun)) state.scope = "main";
      else if (page.total === 0 && state.scope !== "main" && !held.some(mainRun)) {
        state.scope = "off-main";
        savePage(page);
        page = await readBranch();
      } else if (held.some(mainRun)) state.scope = "main";
      else if (page.total !== 0 && state.scope !== "main") state.scope = undefined;
    }
    savePage(page);
  } catch (error) {
    if (notFound(error)) {
      records.push({ ...read, object: target });
      for (const run of held) observed.delete(attemptKey(run));
      return decide({ kind: "missing" });
    }
    records.push({
      ...read, object: target, failure: errorText(error), ...(prior?.lastReadAt ? { retainedFrom: prior.lastReadAt } : {}),
    });
    if (!state.scope && held.some(mainRun)) state.scope = "main";
    return decide({ kind: "failed" });
  }

  if (state.scope === "off-main" && page.runs.some(mainRun)) {
    state.scope = "main";
    state.mainReadAt = undefined;
  }
  for (const run of page.runs) observed.set(attemptKey(run), run);
  const outcome: WorkflowRead = { kind: "page", page, branchOnly, observedAt: read.observedAt };
  const possible = decide(outcome)?.result;
  const retries = runs().filter((run) => inScope(run, state.scope, carriedBranch) && run.attempt > 1 &&
    (possible?.id === run.id && workflowRunFailed(possible) ||
      !decisiveRun(run) && (!possible || runOrder(run, possible) > 0))).sort((a, b) => runOrder(b, a));
  const missing = new Set(prior?.missingAttempts);
  let earlier: ServiceRun | undefined;
  for (const retry of retries) {
    for (let attempt = retry.attempt - 1; attempt > 0; attempt--) {
      const candidate = { ...retry, attempt };
      const key = attemptKey(candidate);
      const seen = observed.get(key);
      if (!missing.has(key) && (!seen || !finished(seen))) {
        earlier = candidate;
        break;
      }
    }
    if (earlier) break;
  }
  delete state.unread;
  if (earlier) {
    const attemptRead = { ...read, object: `repos/${repo}/actions/runs/${earlier.id}/attempts/${earlier.attempt}` };
    try {
      const run = observedRun.parse(await gh.rest<unknown>(attemptRead.object, RUN_FIELDS));
      if (attemptKey(run) !== attemptKey(earlier) || run.workflowId !== id || run.branch !== earlier.branch ||
          run.event !== earlier.event) throw new Error("Unexpected earlier workflow attempt");
      observed.set(attemptKey(run), run);
      outcome.earlier = run;
      records.push(attemptRead);
    } catch (error) {
      const absent = notFound(error);
      if (absent) state.missingAttempts = [...missing, attemptKey(earlier)];
      else state.unread = true;
      records.push({ ...attemptRead, ...(absent ? {} : { failure: errorText(error) }) });
    }
  }

  return decide(outcome);
}

export async function readServiceRuns(
  gh: Gh, ctx: CoreContext, previous: Record<string, ServiceRunsFact> = {},
  jobCache: LifecycleState["runJobs"] = {},
  repositories: readonly string[] = ctx.fleet.forks.map(({ repo }) => repo),
): Promise<Record<string, ServiceRunsFact>> {
  const now = ctx.clock.now();
  const cutoff = now.getTime() - WINDOW_MS;
  const since = new Date(Math.floor(cutoff / 1000) * 1000).toISOString().replace(".000Z", "Z");
  const results = await pool([...new Set(repositories)], 3, async (repo): Promise<[string, ServiceRunsFact]> => {
    const object = `repos/${repo}/actions/runs?per_page=${LIMIT}&created=${encodeURIComponent(`>=${since}`)}`;
    const base = { source: "runs", object, observedAt: now.toISOString(), completeness: complete };
    let read: ReadRecord = base;
    const prior = previous[repo]?.history;
    const jobs: ReadRecord[] = [];
    const workflowReads: ReadRecord[] = [];
    let recent: Page | undefined;
    try {
      recent = await readPage(gh, object, LIMIT);
      read = { ...base, completeness: pageCompleteness(recent, LIMIT, "Recent workflow runs history limited") };
    } catch (error) {
      const last = previous[repo]?.read;
      const retainedFrom = prior && last ? last.retainedFrom ?? (last.failure ? undefined : last.observedAt) : undefined;
      read = { ...base, failure: errorText(error), ...(retainedFrom ? { retainedFrom } : {}) };
    }
    const observed = new Map(
      [...(prior?.runs ?? []).filter((run) => Date.parse(run.createdAt) >= cutoff), ...(recent?.runs ?? [])]
        .map((run) => [attemptKey(run), run]),
    );
    const known = new Map(prior?.workflows?.map((state) => [state.id, state]));
    const legacy = new Set(prior?.failures.map(({ run }) => run.workflowId)
      .filter((id) => !known.get(id)?.lastReadAt));
    const latest = new Map(workflowGroups([...observed.values()]).flatMap((group) => {
      const run = latestResult(group.filter(({ event }) => event && !event.startsWith("pull_request")));
      return run ? [[run.workflowId, run] as const] : [];
    }));
    const selected = new Map<number, z.infer<typeof serviceWorkflow>>();
    const listRead = { ...base, object: `repos/${repo}/actions/workflows?per_page=100` };
    let incompleteList = false;
    const listed = new Set<number>();
    try {
      const list = listSchema.parse(await gh.rest<unknown>(listRead.object, LIST_JQ));
      incompleteList = list.total > list.workflows.length;
      workflowReads.push(incompleteList ? { ...listRead, completeness: {
        kind: "cut", reason: "Workflow list limited", read: list.workflows.length, total: list.total,
      } } : listRead);
      for (const workflow of list.workflows) {
        listed.add(workflow.id);
        const result = known.get(workflow.id)?.result;
        const newest = latest.get(workflow.id);
        if (legacy.has(workflow.id) || (result && workflowRunFailed(result)) ||
            (automation(workflow) ? newest && workflowRunFailed(newest) : workflow.state === "active"))
          selected.set(workflow.id, workflow);
      }
    } catch (error) {
      incompleteList = true;
      workflowReads.push({ ...listRead, failure: errorText(error) });
    }
    for (const [id, state] of known)
      if (!selected.has(id) && (incompleteList && !listed.has(id) || state.result && workflowRunFailed(state.result)))
        selected.set(id, state);

    if (!recent && !prior?.workflows && workflowReads[0]?.failure)
      return [repo, { history: prior, read, jobs, workflowReads }];
    const previousFailures = new Map(prior?.failures.map((failure) => [attemptKey(failure.run), failure]));
    const failures: NonNullable<ServiceRunsFact["history"]>["failures"] = [];
    const workflows: WorkflowHistory[] = [];
    if (!incompleteList) for (const id of legacy.keys()) if (!listed.has(id)) legacy.delete(id);
    const priorRuns = new Map(prior?.runs.map((run) => [attemptKey(run), run]));
    for (const workflow of selected.values()) {
      const state = await collectWorkflow({
        gh, repo, workflow, prior: known.get(workflow.id), recent, priorRuns, now: now.getTime(), cutoff,
        observed, read: base, records: workflowReads,
      });
      if (!state || state.lastReadAt) legacy.delete(workflow.id);
      if (!state) continue;
      workflows.push(state);
      if (legacy.has(workflow.id) || !state.result || !workflowRunFailed(state.result)) continue;
      const run = { ...state.result, path: state.result.path ?? workflow.path };
      const existing = previousFailures.get(attemptKey(run));
      const jobObject = `repos/${repo}/actions/runs/${run.id}/attempts/${run.attempt}/jobs`;
      const failedJobRead = previous[repo]?.jobs.some(({ object, failure }) =>
        failure && (object === jobObject || object.startsWith(`${jobObject}?`)));
      failures.push(existing && !failedJobRead ? { ...existing, run } : await readFailure(gh, ctx, repo, run, jobCache, jobs));
    }
    if (!recent && !prior && workflows.length === 0) return [repo, { read, jobs, workflowReads }];
    const cut = !recent || !overlaps(recent, cutoff) || incompleteList ||
      workflows.some(({ wholeSince }) => !wholeSince || Date.parse(wholeSince) > cutoff) ||
      workflowReads.some(({ failure }) => !!failure);
    const runs = [...observed.values()].filter((run) => Date.parse(run.createdAt) >= cutoff);
    failures.push(...(prior?.failures.filter(({ run }) => legacy.has(run.workflowId)) ?? []));
    return [repo, { history: { cut, runs, failures, workflows }, read, jobs, workflowReads }];
  });
  return Object.fromEntries(results.map(([repo, fact]) => {
    const last = previous[repo];
    // The recent page's object names its window's start, which moves, so its last read is found by its place.
    const failure = fact.read.failure && failureOf([fact.read, last?.read]);
    return [repo, {
      ...fact, read: { ...fact.read, ...(failure ? { failure } : {}) }, jobs: keepFailures(fact.jobs, last?.jobs),
      ...(fact.workflowReads ? { workflowReads: keepFailures(fact.workflowReads, last?.workflowReads) } : {}),
    }];
  }));
}
