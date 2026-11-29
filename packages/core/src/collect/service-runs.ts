// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import type { CoreContext } from "../context.js";
import type { ReadRecord } from "../evidence/index.js";
import { ForgeError, type Gh } from "../forge.js";
import { workflowRunFailed } from "../model/workflow-failure.js";
import {
  attemptKey, branchRun, decisiveRun, latestResult, mainRun, runOrder, serviceRun, type ServiceRun,
  type ServiceRunsFact, serviceWorkflow, unfinishedRun, type WorkflowHistory,
} from "../service-runs.js";
import { errorText, pool } from "../util.js";
import { jobsKey, type LifecycleState, readRunJobs, settledJobReads } from "./lifecycle.js";

const LIMIT = 60;
const WORKFLOW_LIMIT = 30;
const WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const REFRESH_MS = 6 * 60 * 60 * 1000;
const HOUSEKEEPING: ReadonlySet<string> = new Set([
  "Cascade Monitor", "Integration Branch Cleanup", "Scorecard", "GHCR Retention",
  "Settings Apply", "Adopt Fork", "Copilot Setup Steps",
]);
const RUN_FIELDS = '{id, workflowId: .workflow_id, name, path, branch: .head_branch, attempt: .run_attempt, status, conclusion, createdAt: .created_at, startedAt: .run_started_at, updatedAt: .updated_at, url: .html_url, event, prNumber: (if (.pull_requests | length) == 1 then .pull_requests[0].number else null end), revision: .head_sha, title: .display_title}';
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

type Page = z.infer<typeof pageSchema>;
const complete = Object.freeze({ kind: "complete" } as const);
const oldest = (page: Page) => Math.min(...page.runs.map(({ createdAt }) => Date.parse(createdAt)));
const overlaps = (page: Page, at: number) => page.total === page.runs.length || oldest(page) <= at;
const notFound = (error: unknown) => error instanceof ForgeError && /\bHTTP 404\b/.test(error.message);
const isEligible = ({ name, path, state }: z.infer<typeof serviceWorkflow>) =>
  state === "active" && !path.startsWith("dynamic/") && !HOUSEKEEPING.has(name);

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
  if (state.wholeSince && Date.parse(state.wholeSince) < cutoff)
    state.wholeSince = new Date(cutoff).toISOString();
  if (!refreshMain && !standing && !heldUnfinished && !prior?.unread) return state;

  const object = `repos/${repo}/actions/workflows/${id}/runs`;
  let page: Page;
  let branchOnly = false;
  let target = `${object}?branch=main&per_page=${WORKFLOW_LIMIT}`;
  const savePage = (page: Page) => {
    records.push({ ...read, object: target, completeness: overlaps(page, cutoff) ? complete : {
      kind: "cut", reason: "Workflow runs history limited", read: page.runs.length, total: page.total,
    } });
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
      return undefined;
    }
    records.push({
      ...read, object: target, failure: errorText(error), ...(prior?.lastReadAt ? { retainedFrom: prior.lastReadAt } : {}),
    });
    return { ...state, unread: true };
  }

  if (state.scope === "off-main" && page.runs.some(mainRun)) {
    state.scope = "main";
    state.mainReadAt = undefined;
  }
  const eligible = state.scope === "main" ? mainRun : state.scope === "off-main" ? branchRun : () => false;
  const covered = state.scope && page.runs.every((run) => run.event && (run.event.startsWith("pull_request") || run.branch));
  const joined = prior?.scope === state.scope && prior?.lastReadAt &&
    overlaps(branchOnly && recent ? recent : page, Date.parse(prior.lastReadAt));
  if (covered) {
    const older = joined && prior.wholeSince ? Date.parse(prior.wholeSince) : Infinity;
    const from = branchOnly ? older : overlaps(page, cutoff) ? cutoff : Math.min(oldest(page), older);
    state.wholeSince = Number.isFinite(from) ? new Date(Math.max(cutoff, from)).toISOString() : undefined;
  } else state.wholeSince = undefined;
  state.lastReadAt = read.observedAt;
  delete state.unread;
  for (const run of page.runs) observed.set(attemptKey(run), run);
  const inScope = (run: ServiceRun) => eligible(run) || (branchRun(run) && run.branch === carriedBranch);
  const candidates = () => runs().filter((run) => inScope(run) &&
    (!standing || run.branch === standing.branch || workflowRunFailed(run)));
  const decide = () => latestResult([
    ...(result && inScope(result) ? [result] : []), ...candidates(),
  ]);
  const possible = decide();
  const retry = candidates().filter((run) =>
    run.attempt > 1 && (possible?.id === run.id && workflowRunFailed(possible) ||
      !decisiveRun(run) && (!possible || runOrder(run, possible) > 0)),
  ).sort(runOrder).at(-1);
  const earlier = retry && { ...retry, attempt: retry.attempt - 1 };
  const earlierSeen = earlier && observed.get(attemptKey(earlier));
  if (earlier && (!earlierSeen || unfinishedRun(earlierSeen)) && !prior?.missingAttempts?.includes(attemptKey(earlier))) {
    const attemptRead = { ...read, object: `repos/${repo}/actions/runs/${earlier.id}/attempts/${earlier.attempt}` };
    try {
      const run = observedRun.parse(await gh.rest<unknown>(attemptRead.object, RUN_FIELDS));
      if (attemptKey(run) !== attemptKey(earlier) || run.workflowId !== id || run.branch !== earlier.branch ||
          run.event !== earlier.event) throw new Error("Unexpected earlier workflow attempt");
      observed.set(attemptKey(run), run);
      records.push(attemptRead);
    } catch (error) {
      if (notFound(error)) state.missingAttempts = [...(prior?.missingAttempts ?? []), attemptKey(earlier)];
      records.push({ ...attemptRead, failure: errorText(error) });
    }
  }

  const decision = decide();
  state.result = decision && state.scope === "main" && decision.branch !== "main" && !workflowRunFailed(decision)
    ? latestResult(runs().filter(mainRun)) : decision;
  return state;
}

export async function readServiceRuns(
  gh: Gh, ctx: CoreContext, previous: Record<string, ServiceRunsFact> = {},
  jobCache: LifecycleState["runJobs"] = {},
): Promise<Record<string, ServiceRunsFact>> {
  const now = ctx.clock.now();
  const cutoff = now.getTime() - WINDOW_MS;
  const since = new Date(Math.floor(cutoff / 1000) * 1000).toISOString().replace(".000Z", "Z");
  const results = await pool(ctx.fleet.forks, 3, async ({ repo }): Promise<[string, ServiceRunsFact]> => {
    const object = `repos/${repo}/actions/runs?per_page=${LIMIT}&created=${encodeURIComponent(`>=${since}`)}`;
    const base = { source: "runs", object, observedAt: now.toISOString(), completeness: complete };
    let read: ReadRecord = base;
    const prior = previous[repo]?.history;
    const jobs: ReadRecord[] = [];
    const workflowReads: ReadRecord[] = [];
    let recent: Page | undefined;
    try {
      recent = await readPage(gh, object, LIMIT);
      if (!overlaps(recent, cutoff)) read = { ...base, completeness: {
        kind: "cut", reason: "Recent workflow runs history limited", read: recent.runs.length, total: recent.total,
      } };
    } catch (error) {
      const last = previous[repo]?.read;
      const retainedFrom = prior && last ? last.retainedFrom ?? (last.failure ? undefined : last.observedAt) : undefined;
      read = { ...base, failure: errorText(error), ...(retainedFrom ? { retainedFrom } : {}) };
    }
    const known = new Map(prior?.workflows?.map((state) => [state.id, state]));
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
        if (isEligible(workflow)) selected.set(workflow.id, workflow);
      }
    } catch (error) {
      incompleteList = true;
      workflowReads.push({ ...listRead, failure: errorText(error) });
    }
    for (const [id, state] of known)
      if (!selected.has(id) && (incompleteList && !listed.has(id) || state.result && workflowRunFailed(state.result)))
        selected.set(id, state);

    const observed = new Map(
      [...(prior?.runs ?? []).filter((run) => Date.parse(run.createdAt) >= cutoff), ...(recent?.runs ?? [])]
        .map((run) => [attemptKey(run), run]),
    );
    const previousFailures = new Map(prior?.failures.map((failure) => [attemptKey(failure.run), failure]));
    const failures: NonNullable<ServiceRunsFact["history"]>["failures"] = [];
    const workflows: WorkflowHistory[] = [];
    const priorRuns = new Map(prior?.runs.map((run) => [attemptKey(run), run]));
    for (const workflow of selected.values()) {
      const state = await collectWorkflow({
        gh, repo, workflow, prior: known.get(workflow.id), recent, priorRuns, now: now.getTime(), cutoff,
        observed, read: base, records: workflowReads,
      });
      if (!state) continue;
      workflows.push(state);
      if (!state.result || !workflowRunFailed(state.result)) continue;
      const run = { ...state.result, path: state.result.path ?? workflow.path };
      const existing = previousFailures.get(attemptKey(run));
      failures.push(existing ? { ...existing, run } : await readFailure(gh, ctx, repo, run, jobCache, jobs));
    }
    if (!recent && !prior && workflows.length === 0) return [repo, { read, jobs, workflowReads }];
    const cut = !!read.failure || read.completeness.kind === "cut" || incompleteList ||
      workflows.some(({ wholeSince }) => !wholeSince || Date.parse(wholeSince) > cutoff) ||
      workflowReads.some(({ failure }) => !!failure);
    const runs = [...observed.values()].filter((run) => Date.parse(run.createdAt) >= cutoff);
    return [repo, { history: { cut, runs, failures, workflows }, read, jobs, workflowReads }];
  });
  return Object.fromEntries(results);
}
