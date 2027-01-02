// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { isDeepStrictEqual } from "node:util";
import { saysThrottled } from "@spi-code/contracts";
import type { z } from "zod";
import { type FleetFileReader, type FleetFiles, type FleetView, fleetView, readFleet } from "../collect/fleet.js";
import { parseGithub } from "../collect/github-parse.js";
import { CLOSED_ISSUE_PAGE, GITHUB_LIST_SOURCE, githubListKey, historySince, readGithub } from "../collect/github-read.js";
import { jobsKey, settledJobReads, readFailedRun, readJob, readLifecycle, readRunJobs } from "../collect/lifecycle.js";
import { readMainRepair } from "../collect/main-repair.js";
import { readRadar } from "../collect/radar.js";
import { readRolloutPage } from "../collect/rollout-page.js";
import { ReleaseReader, unreadBodies } from "../collect/releases.js";
import { readApprovals, readForkRuns, readRun } from "../collect/runs.js";
import { readSecurity } from "../collect/security.js";
import { readServiceRuns } from "../collect/service-runs.js";
import { readTemplate } from "../collect/template.js";
import { readOlderRanges, readUpstream } from "../collect/upstream.js";
import {
  fleetOf,
  GITLAB_EVERY_MS,
  PAST_PR_PAGE,
  RELEASES_EVERY_MS,
  SECURITY_EVERY_MS,
  TEMPLATE_REPO,
} from "../config.js";
import { type CoreContext, createContext } from "../context.js";
import { BudgetPacer, type ReadRecord } from "../evidence/index.js";
import type { AreaName, Facts, GithubFacts, GithubList, GithubLists, JobDetail, RepoFact } from "../facts.js";
import { failureOf, ForgeError, Gh, Glab, GraphqlBudget, THROTTLE_WAIT_ALLOWANCE_MS } from "../forge.js";
import { failedChecks, javaBuilt } from "../model/checks.js";
import { alertReads } from "../model/read-freshness.js";
import { currentValidation } from "../model/rollout-stop.js";
import { syncBuildStatus, workflowFailure, workflowRunFailed } from "../model/workflow-failure.js";
import { errorText } from "../util.js";
import { branchObject, isMergeRequestListObject, upstreamBranch } from "../upstream/branch.js";
import { type CollectorCache, cacheSchema, emptyCache, pruneCache } from "./cache.js";
import { due } from "./cadence.js";
import { collectorInflight } from "./inflight.js";
import {
  type SweepArea, type SweepInput, type SweepPersist, Sweeper, type SweeperOptions,
  type SweepProgressHook, type SweepReadDecision, reusedReads, sweepFailureProgress, sweepReadProgress,
  type SweepSource,
  type SweepReasonCode,
} from "./sweeper.js";

/** Whether this sweep found a release newer than the last releases read. */
const releasedSince = (github: GithubFacts | undefined, at: string | undefined): boolean =>
  Object.values(github?.repos ?? {}).some(({ release, releases }) =>
    [release, ...(releases ?? [])].some((one) => Date.parse(one?.at ?? "") > Date.parse(at ?? "")));

export interface CollectorOptions {
  readonly ctx: CoreContext;
  readonly exec: SweepInput<CollectorCache>["exec"];
  readonly persist: SweepPersist<CollectorCache>;
  readonly factsSchema: z.ZodType<Facts>;
  readonly pacer?: BudgetPacer;
  readonly budget?: GraphqlBudget;
  readonly fleetFiles?: FleetFiles;
  readonly readFile?: FleetFileReader;
  readonly progress?: SweepProgressHook;
  readonly dispatched?: NonNullable<SweeperOptions<CollectorCache>["dispatched"]>;
  readonly polled?: NonNullable<SweeperOptions<CollectorCache>["polled"]>;
}

export function resolveSweepContext(
  { ctx, fleetFiles, readFile }: Pick<CollectorOptions, "ctx" | "fleetFiles" | "readFile">,
  facts: Facts,
  previous?: FleetView,
): { context: CoreContext; view?: FleetView } {
  const data = facts.fleet.data;
  if (!data?.forks && !fleetFiles?.services && !data?.rollout) return { context: ctx };
  const view = fleetView(data, fleetFiles ?? {}, {
    now: ctx.clock.now(), readFile, previous, startupFleet: ctx.fleet.services, voice: ctx.voice,
  });
  return {
    view,
    context: createContext({ ...ctx,
      fleet: data?.forks || fleetFiles?.services
        ? fleetOf(view.fleet.services, ctx.stackRepo, ctx.fleet.coreLib)
        : ctx.fleet,
      rollout: view.rollout.rollout ?? ctx.rollout }),
  };
}

// Failed subreads retain their own prior observation, never the area's newest timestamp.
function retain<T>(data: Record<string, T>, previous: Record<string, T> | undefined,
  reads: readonly ReadRecord[], prior: readonly ReadRecord[], key: (r: ReadRecord) => string) {
  const records = reads.map((r) => {
    if (!r.failure) return r;
    const id = key(r);
    if (previous?.[id] !== undefined) data[id] = previous[id];
    const last = prior.find((p) => p.source === r.source && p.object === r.object);
    const retainedFrom = previous?.[id] === undefined ? undefined
      : last?.retainedFrom ?? (last?.failure === undefined ? last?.observedAt : undefined);
    return { ...r, ...(retainedFrom ? { retainedFrom } : {}) };
  });
  return { data, reads: records };
}

function retainGithubLists(
  fresh: { facts: GithubFacts; records: ReadRecord[] },
  previous: Facts["github"]["data"],
  priorReads: readonly ReadRecord[],
  repos: readonly string[],
): Record<string, GithubLists> {
  const records = new Map(fresh.records.map((record) => [record.object, record]));
  return Object.fromEntries(repos.map((repo) => {
    const fact = fresh.facts.repos[repo];
    const prior = previous?.lists?.[repo];
    const old = previous?.repos[repo];
    const oldRead = priorReads.find(({ source, object }) => source === "github" && object === repo);
    const oldAt = oldRead?.retainedFrom ?? (oldRead?.failure ? undefined : oldRead?.observedAt);
    const oldClosed = priorReads.some(({ object, failure }) => object === `${repo}@closed-issues` && failure)
      ? undefined : old?.closedIssues;
    function list<T>(
      key: keyof GithubLists, rows: T[] | undefined, held: GithubList<T> | undefined,
      data: (rows: T[]) => NonNullable<GithubList<T>["data"]>, legacyRows?: T[],
      legacyData: typeof data = data,
    ): GithubList<T> {
      const read = records.get(githubListKey(repo, key));
      if (!read) throw new Error(`Missing GitHub list record for ${repo}/${key}`);
      if (!read.failure && rows) return { read, data: data(rows) };
      if (!prior && oldAt && legacyRows)
        return { read: { ...read, retainedFrom: oldAt }, data: legacyData(legacyRows) };
      if (!held?.data) return { read };
      const retainedFrom = held.read.retainedFrom ?? (held.read.failure ? undefined : held.read.observedAt);
      return { read: { ...read, retainedFrom }, data: held.data };
    }
    return [repo, {
      pullRequests: list("pullRequests", fact?.prs, prior?.pullRequests, (rows) => ({ rows, total: fact?.openPrs }),
        old && !old.prsUnread && old.openPrs !== undefined ? old.prs : undefined, (rows) => ({ rows, total: old?.openPrs })),
      issues: list("issues", fact?.issues, prior?.issues, (rows) => ({ rows, total: fact?.openIssues }),
        old && !old.issuesUnread && old.openIssues !== undefined ? old.issues : undefined, (rows) => ({ rows, total: old?.openIssues })),
      pastPrs: list("pastPrs", fact?.pastPrs, prior?.pastPrs, (rows) => ({ rows, wholeSince: historySince(rows, PAST_PR_PAGE) }), old?.pastPrs),
      closedIssues: list("closedIssues", fact?.closedIssues, prior?.closedIssues,
        (rows) => ({ rows, wholeSince: historySince(rows, CLOSED_ISSUE_PAGE) }), oldClosed),
    }];
  }));
}

const PROGRAM_FIELDS = {
  pullRequests: ["prs", "openPrs", "prsUnread"],
  issues: ["issues", "openIssues", "issuesUnread"],
  pastPrs: ["pastPrs"],
} as const satisfies Partial<Record<keyof GithubLists, readonly (keyof RepoFact)[]>>;

function withList(base: RepoFact, from: RepoFact, list: keyof typeof PROGRAM_FIELDS): RepoFact {
  const next: Record<string, unknown> = { ...base };
  for (const field of PROGRAM_FIELDS[list]) {
    if (from[field] === undefined) delete next[field];
    else next[field] = from[field];
  }
  return next as unknown as RepoFact;
}

/** A program repository's lists each keep their own read: a fresh list over a retained repository, a retained one over a fresh. */
function retainProgramLists(
  data: Record<string, RepoFact>, fresh: Readonly<Record<string, RepoFact>>, previous: Facts["github"]["data"],
  records: readonly ReadRecord[], prior: readonly ReadRecord[], repos: readonly string[],
): NonNullable<GithubFacts["programReads"]> {
  return Object.fromEntries(repos.map((repo) => [repo, Object.fromEntries(
    (Object.keys(PROGRAM_FIELDS) as (keyof typeof PROGRAM_FIELDS)[]).flatMap((list) => {
      const read = records.find(({ source, object }) => source === GITHUB_LIST_SOURCE && object === githubListKey(repo, list));
      const kept = data[repo];
      if (!read) return [];
      if (!read.failure) {
        const now = fresh[repo];
        if (now && kept && kept !== now) data[repo] = withList(kept, now, list);
        return [[list, read]];
      }
      const old = previous?.repos[repo];
      const last = previous?.programReads?.[repo]?.[list] ??
        prior.find(({ source, object }) => source === "github" && object === repo);
      const retainedFrom = old ? last?.retainedFrom ?? (last?.failure ? undefined : last?.observedAt) : undefined;
      if (old && kept && kept !== old) data[repo] = withList(kept, old, list);
      return [[list, { ...read, ...(retainedFrom ? { retainedFrom } : {}) }]];
    }))]));
}

export function createSweeper(options: CollectorOptions): Sweeper<CollectorCache> {
  let readingSource: SweepSource | undefined;
  let notify: SweepProgressHook | undefined;
  const account = (options.budget ?? new GraphqlBudget(options.ctx.clock)).scope(
    (event) => {
      throttleMet = true;
      if (readingSource !== undefined)
        notify?.({ kind: "throttle", source: readingSource, code: "throttled", ...event });
    },
  );
  const pacer = options.pacer ?? new BudgetPacer({ floor: 100, resetBudget: 5000 });
  let baseline = account.snapshot();
  let upstreamChanged = false;
  let throttleMet = false;
  let readRunHistory = false;
  let securitySources: Facts["securitySources"];
  let view: FleetView | undefined;
  // An area put off stays in budget.deferred until a sweep asks for it, not until it is next due.
  const asked = new Set<string>();
  const areas: SweepArea<CollectorCache>[] = [];
  type Input = SweepInput<CollectorCache>;
  function upstreamForks({ ctx, facts, reads, clock, force }: Input) {
    return ctx.fleet.forks.filter((fork) => {
      const records = reads.upstream?.filter((r) => r.source === fork.upstream);
      const branch = upstreamBranch(records, fork.upstream, facts.upstream.data?.[fork.id]?.branch);
      const branchRead = branch ? records?.find((r) => r.object === branchObject(branch)) : undefined;
      return !facts.upstream.data?.[fork.id] || records?.some((r) => r.failure) ||
        facts.upstream.data[fork.id]?.evaluated !== facts.fleet.data?.evaluated?.[fork.repo] ||
        due(branchRead?.observedAt ?? facts.upstream.at, GITLAB_EVERY_MS, clock.now(), force);
    });
  }
  // A GraphQL area whose throttle hold outlasts what this sweep may still wait is deferred
  // rather than read, so the sweep ends inside its interval and says why it skipped.
  function throttledReason(): { code: "throttled"; reason: string; resumeAt: string } | undefined {
    const held = account.throttled();
    return held && {
      code: "throttled", reason: `GitHub throttled GraphQL until ${held.until} (${held.reason})`, resumeAt: held.until,
    };
  }
  const isDeferred = ({ budget }: CollectorCache, name: SweepSource) =>
    budget.deferred.some(({ area }) => area === name);
  function defer({ budget }: CollectorCache, name: SweepSource, reason: string) {
    budget.deferred = [...budget.deferred.filter(({ area }) => area !== name), { area: name, reason }];
  }
  function dropAsked({ budget }: CollectorCache) {
    budget.deferred = budget.deferred.filter(({ area }) => !asked.has(area));
  }
  function area<K extends AreaName>(
    name: K, core: boolean, estimate: number, interval: number,
    read: (input: Input, gh: Gh, glab: Glab) => Promise<{
      data: NonNullable<Facts[K]["data"]>; reads: readonly ReadRecord[];
      code?: SweepReasonCode;
      reason?: string;
    }>,
    judge?: (records: readonly ReadRecord[]) => readonly ReadRecord[],
  ) {
    // The discriminated union is preserved at the table boundary.
    const entry = {
      name,
      shouldRead: (input: Input): SweepReadDecision => {
        const { cache, facts, force, clock } = input;
        if (name === "upstream" && facts.upstream.data && !upstreamForks(input).length)
          return { state: "skipped", code: "cadence", reason: "not due" };
        if (name !== "upstream" && interval && facts[name].data && !(name === "radar" && upstreamChanged) &&
          !input.reads[name]?.some((r) => r.failure) && !isDeferred(cache, name) &&
          !due(facts[name].at, interval, clock.now(), force))
          return { state: "skipped", code: "cadence", reason: "not due" };
        const throttled = estimate > 0 && throttledReason();
        if (throttled) {
          defer(cache, name, throttled.reason);
          return { state: "throttled", ...throttled };
        }
        const before = account.snapshot();
        const decision = pacer.plan({
          ...(before.remaining === null ? {} : { remaining: before.remaining }),
          ...(before.resetAt === null ? {} : { resetAt: before.resetAt }),
          history: cache.history, areas: [{ area: name, core, estimate }], now: clock.now().getTime(),
        })[0];
        // Below the floor every GitHub read waits; auth must run so sign-in is known, and upstream
        // reads only GitLab. With the budget unknown the pacer still runs core areas.
        if (name !== "auth" && name !== "upstream" && decision?.kind !== "run") {
          const reason = decision?.reason ?? "budget unknown";
          defer(cache, name, reason);
          return {
            state: "deferred", code: "budget", reason,
            ...(decision?.kind === "wait-until-reset" ? { resumeAt: decision.until } : {}),
          };
        }
        return true;
      },
      read: async (input: Input) => {
        const { cache } = input;
        asked.add(name);
        readingSource = name;
        notify = input.progress;
        const before = account.snapshot();
        try {
          const glab = new Glab(input.exec);
          const result = await read(input, new Gh(input.exec, undefined, account), glab);
          const refused = glab.refusal;
          if (name !== "auth" && result.reads.length && result.reads.every((r) => r.failure)) {
            const failure = failureOf(result.reads);
            if (refused) throw refused;
            const throttled = throttledReason();
            if (failure && throttled && saysThrottled(failure)) throw new ForgeError(failure, null, "throttle", throttled.resumeAt);
            throw new Error(failure);
          }
          if (refused) return { ...result, code: "signin" as const, reason: refused.message, signinTool: refused.tool };
          return result;
        } finally {
          readingSource = undefined;
          notify = undefined;
          const cost = account.snapshot().spent - before.spent;
          cache.history = [...cache.history.filter((h) => h.area !== name), { area: name, cost }];
        }
      },
      putOff: (cache: CollectorCache, reason: string) => {
        asked.delete(name);
        defer(cache, name, throttledReason()?.reason ?? reason);
      },
      judge,
    };
    areas.push(entry as SweepArea<CollectorCache>);
  }
  area("auth", true, 0, 0, async ({ clock }, gh, glab) => {
    let signedOut = false;
    const data = {
      gh: await gh.status(() => { signedOut = true; }),
      glab: await glab.status(),
    };
    return { data, code: signedOut ? "signin" : "other",
      ...(signedOut ? { signinTool: "gh" as const } : {}),
      ...(!data.gh.ok ? { reason: data.gh.detail } : {}),
      reads: Object.entries(data).map(([source, result]) => ({
      source, object: "auth", observedAt: clock.now().toISOString(), completeness: { kind: "complete" as const },
      ...(!result.ok ? { failure: result.detail } : {}),
    })) };
  });
  area("fleet", true, 1, 0, async ({ facts, reads, clock }, gh) => {
    const { reads: records, ...data } = await readFleet(gh,
      facts.fleet.data ? { ...facts.fleet.data, reads: reads.fleet } : undefined,
      clock.now(), options.fleetFiles, options.ctx.stackRepo, options.ctx.voice);
    view = fleetView({ ...data, reads: records }, options.fleetFiles ?? {}, {
      now: clock.now(), readFile: options.readFile, previous: view, voice: options.ctx.voice,
    });
    return { data, reads: view.reads };
  });
  area("github", true, 10, 0, async ({ ctx, facts, reads }, gh) => {
    const result = await readGithub(gh, ctx, parseGithub);
    const lists = retainGithubLists(result, facts.github.data, reads.github ?? [], ctx.fleet.forks.map(({ repo }) => repo));
    const fresh = { ...result.facts.repos };
    const retained = retain(result.facts.repos, facts.github.data?.repos,
      result.records.filter((record) => record.source !== GITHUB_LIST_SOURCE),
      reads.github ?? [], (r) => r.object);
    const programReads = retainProgramLists(retained.data, fresh, facts.github.data, result.records,
      reads.github ?? [], [TEMPLATE_REPO, ctx.stackRepo]);
    return { data: { ...result.facts, lists, programReads, repos: retained.data }, reads: retained.reads };
  });
  area("runs", true, 0, 0, async (input, gh) => {
    readRunHistory = true;
    const { ctx, facts, reads, cache } = input;
    const result = await readForkRuns(gh, ctx);
    const retained = retain(result.data, facts.runs.data, result.reads, reads.runs ?? [], (r) => r.source);
    for (const [repo, entry] of Object.entries(retained.data)) {
      const read = retained.reads.find((r) => r.source === repo && r.object === "fork-runs");
      if (!read || read.failure) continue;
      const repair = await readMainRepair(gh, ctx, repo, entry, read, facts.github, reads.github);
      if (repair.proof) entry.mainRepair = repair.proof;
      result.reads.push(...repair.reads);
      const cut = new Set<string>();
      const readJobs = async (run: typeof entry.main[number]) => {
        const key = jobsKey(run);
        const known = cache.lifecycle.runJobs[key];
        if (known && settledJobReads(known.reads)) {
          result.reads.push(...known.reads);
          return known.data;
        }
        const jobs = await readRunJobs(gh, cache.details, repo, run, ctx, known);
        cache.details = jobs.cache;
        result.reads.push(...jobs.reads);
        const listing = jobs.reads.filter((r) => r.object.includes(`/runs/${run.id}/attempts/${run.attempt}/jobs`));
        if (listing.length === 0 || listing.some((r) => r.failure || r.completeness.kind !== "complete"))
          cut.add(key);
        if (jobs.data) cache.lifecycle.runJobs[key] = { data: jobs.data, reads: jobs.reads };
        return jobs.data;
      };
      delete entry.syncRunJobs;
      delete entry.syncBuildRuns;
      const failedSync = workflowFailure(entry.sync);
      const failedSyncs = new Map(failedSync ? [[failedSync.id, failedSync]] : []);
      for (const pr of facts.github.data?.repos[repo]?.prs ?? []) {
        const id = syncBuildStatus(pr)?.runId;
        if (id === undefined || failedSyncs.has(id)) continue;
        let run = entry.sync.find((listed) => listed.id === id);
        if (!run) {
          const older = await readRun(gh, ctx, repo, id);
          result.reads.push(...older.reads);
          run = older.data;
          if (run) entry.syncBuildRuns = [...entry.syncBuildRuns ?? [], run];
        }
        if (run && workflowRunFailed(run)) failedSyncs.set(id, run);
      }
      const syncRunJobs: Record<string, JobDetail[]> = {};
      for (const run of failedSyncs.values()) {
        const key = jobsKey(run);
        const { jobs, cache: details, reads: jobReads } =
          await readFailedRun(gh, cache.details, repo, run, ctx, cache.lifecycle.runJobs[key]);
        cache.details = details;
        result.reads.push(...jobReads);
        if (!jobs) continue;
        cache.lifecycle.runJobs[key] = jobs;
        syncRunJobs[key] = jobs.data;
      }
      if (Object.keys(syncRunJobs).length) entry.syncRunJobs = syncRunJobs;
      entry.mainRunJobs = {};
      const newest = entry.main[0];
      if (newest && newest.status !== "completed" && newest.attempt > 1) {
        const failed = { ...newest, attempt: newest.attempt - 1 };
        const jobs = await readJobs(failed);
        if (jobs) entry.mainRunJobs[jobsKey(failed)] = jobs;
      }
      for (const run of entry.main.filter((r) => r.status === "completed").slice(0, 5)) {
        const jobs = await readJobs(run);
        if (!jobs) break;
        entry.mainRunJobs[run.id] = jobs;
        if (javaBuilt(jobs)) break;
      }
      if (cut.size > 0) entry.mainJobsCut = [...cut];
      else delete entry.mainJobsCut;
      const cascade = entry.cascade[0];
      if (cascade?.status === "completed" && cascade.conclusion === "failure") {
        const jobs = await readJobs(cascade);
        if (jobs) entry.cascadeRunJobs = { [cascade.id]: jobs };
        const object = `repos/${repo}/commits/fork_integration`;
        const record = { source: repo, object, observedAt: ctx.clock.now().toISOString(),
          completeness: { kind: "complete" as const } };
        try {
          entry.integration = await gh.rest<{ sha: string; at: string }>(
            object, "{sha: .sha, at: .commit.committer.date}");
          result.reads.push(record);
        } catch (error) {
          result.reads.push({ ...record, failure: errorText(error) });
        }
      }
    }
    return { data: retained.data, reads: [...retained.reads, ...result.reads.slice(retained.reads.length)] };
  });
  area("approvals", true, 0, 0, async ({ ctx, facts, reads, cache }, gh) => {
    const result = await readApprovals(gh, ctx, cache.approvals);
    cache.approvals = result.cache;
    return retain(result.data, facts.approvals.data, result.reads, reads.approvals ?? [], (r) => r.source);
  });
  area("lifecycle", true, 0, 0, async ({ ctx, cache }, gh) => {
    const result = await readLifecycle(gh, cache.details, cache.lifecycle, ctx);
    cache.lifecycle = result.state;
    cache.details = result.cache;
    return result;
  });
  area("template", true, 0, 0, async ({ ctx, facts, reads, cache }, gh) => {
    const result = await readTemplate(ctx, gh, facts.github.data?.repos ?? {}, cache.template,
      facts.template.data ? { ...facts.template.data, reads: [...(reads.template ?? [])], state: cache.template } : undefined);
    cache.template = result.state;
    const { state: _state, reads: records, ...data } = result;
    return { data, reads: records };
  });
  area("details", false, 1, 0, async ({ ctx, facts, cache, reads: previousReads }, gh) => {
    const data: Record<string, JobDetail> = {};
    const reads: ReadRecord[] = [];
    for (const repo of ctx.fleet.repos) for (const pr of facts.github.data?.repos[repo]?.prs ?? []) {
      // One running job of a template PR's newest Validation run names the attempt it is on.
      const running = pr.head.startsWith("template-sync/")
        ? currentValidation(pr)?.checks.find((c) => c.status !== "COMPLETED")
        : undefined;
      for (const check of [...failedChecks(pr), ...(running ? [running] : [])]) {
        if (!check.workflow || check.name === "Validation Summary") continue;
        const result = await readJob(gh, cache.details, repo, check.id, check.name, ctx);
        cache.details = result.cache;
        const key = `${repo}#${check.id}`;
        if (result.data) {
          data[key] = result.data;
          reads.push(...result.reads);
        } else {
          const retained = retain({}, facts.details.data, result.reads,
            previousReads.details ?? [], () => key);
          Object.assign(data, retained.data);
          reads.push(...retained.reads);
        }
      }
    }
    return { data, reads };
  });
  area("upstream", true, 0, GITLAB_EVERY_MS, async (input, _gh, glab) => {
    const { ctx, facts, cache, reads } = input;
    const forks = upstreamForks(input);
    const sources = new Set(forks.map((fork) => fork.upstream));
    const evaluated = facts.fleet.data?.evaluated ?? {};
    const result = await readUpstream(glab, facts.github.data?.repos ?? {}, cache.upstream,
      { ...ctx, fleet: { ...ctx.fleet, forks } }, evaluated);
    const idOf = (r: ReadRecord) => ctx.fleet.forks.find((f) => f.upstream === r.source)?.id ?? "";
    const failures = new Map(result.reads.filter((r) => r.failure).map((r) => [r.source, r.failure]));
    const records = result.reads.map((r) =>
      !result.upstream[idOf(r)] && failures.has(r.source)
        ? { ...r, failure: r.failure ?? `Upstream frame incomplete: ${failures.get(r.source)}` } : r);
    const retained = retain(result.upstream, facts.upstream.data, records, reads.upstream ?? [], idOf);
    // Carry other forks' last reads, but only for forks still in the fleet.
    const ids = new Set(ctx.fleet.forks.map((fork) => fork.id));
    const live = new Set(ctx.fleet.forks.map((fork) => fork.upstream));
    const data = Object.fromEntries(Object.entries({ ...facts.upstream.data, ...retained.data })
      .filter(([id]) => ids.has(id)));
    upstreamChanged = !isDeepStrictEqual(data, facts.upstream.data);
    return { data, reads: [
      ...(reads.upstream ?? []).filter((r) => !sources.has(r.source) && live.has(r.source)),
      ...retained.reads,
    ] };
  });
  area("radar", false, 5, GITLAB_EVERY_MS, async ({ ctx, facts, reads, cache }, gh, glab) => {
    const result = await readRadar(gh, glab, facts.upstream.data ?? {}, cache.radar, ctx,
      reads.upstream, facts.radar.data, reads.radar);
    const lists = result.reads.filter((r) => isMergeRequestListObject(r.object));
    if (lists.length && lists.every((r) => r.failure))
      throw glab.refusal ?? new ForgeError(failureOf(lists) ?? "GitLab merge request lists failed", null);
    const { reads: records, ...data } = result;
    return { data, reads: records };
  });
  area("security", false, 0, SECURITY_EVERY_MS, async ({ ctx, exec, facts, reads }) =>
    readSecurity(exec, facts.security.data ? {
      data: facts.security.data, reads: reads.security ?? [], at: facts.security.at,
    } : undefined, ctx, {
      kept: facts.securitySources, keep: (sources) => { securitySources = sources; },
    }), (records) => alertReads(securitySources, records));

  return new Sweeper({
    ...options, areas, cacheSchema, emptyCache, inflight: collectorInflight,
    prune: (facts, cache) => pruneCache(facts, cache, options.ctx),
    context: (facts) => {
      const resolved = resolveSweepContext(options, facts, view);
      view = resolved.view ?? view;
      return resolved.context;
    },
    beforeSweep: ({ cache }) => {
      baseline = account.snapshot();
      account.allowThrottleWait(THROTTLE_WAIT_ALLOWANCE_MS);
      upstreamChanged = false;
      throttleMet = false;
      readRunHistory = false;
      securitySources = undefined;
      asked.clear();
      cache.budget.deferred = cache.budget.deferred.filter(({ area }) =>
        area === "releases" || areas.some(({ name }) => name === area));
    },
    afterAreas: async (input) => {
      const { ctx, exec, facts, cache, reads, force, clock, progress } = input;
      dropAsked(cache);
      // Kept even where the area failed: one list can be read in every repository that lost the other.
      if (securitySources) facts.securitySources = securitySources;
      const now = () => clock.now().toISOString();
      const reading = (source: SweepSource) =>
        progress?.({ kind: "source", source, state: "reading", startedAt: now() });
      const ended = (source: SweepSource, records: readonly ReadRecord[]) => {
        if (!progress) return;
        const held = saysThrottled(failureOf(records) ?? "") ? throttledReason() : undefined;
        const outcome = sweepReadProgress(source, records, now(), held?.code, undefined, ctx.fleet);
        progress({
          ...outcome,
          ...(outcome.state === "read" || outcome.state === "cut"
            ? reusedReads(source, records, input.startedAt.getTime()) : {}),
          ...(outcome.state !== "cut" && held ? { state: "throttled", code: "throttled", resumeAt: held.resumeAt } : {}),
        });
      };
      // A read after the areas is a source of its own, so the list accounts for the sweep's time.
      const source = async (
        name: SweepSource, read: () => Promise<readonly ReadRecord[]>, made: () => readonly ReadRecord[] = () => [],
      ) => {
        reading(name);
        readingSource = name;
        notify = progress;
        try {
          ended(name, await read());
        } catch (error) {
          progress?.(sweepFailureProgress(name, error, made(), now()));
          throw error;
        } finally {
          readingSource = undefined;
          notify = undefined;
        }
      };
      // A read that waits on an area the sweep put off says why that area waited.
      const notRead = (name: SweepSource, needs: AreaName) => {
        const held = throttledReason();
        const deferred = cache.budget.deferred.find(({ area }) => area === needs);
        const { resetAt } = account.snapshot();
        progress?.({
          kind: "source", source: name, endedAt: now(),
          ...(held ? { state: "throttled", ...held }
            : deferred
              ? { state: "deferred", code: "budget", reason: deferred.reason, ...(resetAt ? { resumeAt: resetAt } : {}) }
              : { state: "skipped", code: "cadence", reason: "not due" }),
        });
      };
      if (!readRunHistory) notRead("history", "runs");
      else await source("history", async () => {
        facts.serviceRuns = await readServiceRuns(new Gh(exec, undefined, account), ctx,
          facts.serviceRuns, cache.lifecycle.runJobs,
          [...ctx.fleet.forks.map(({ repo }) => repo), TEMPLATE_REPO]);
        return Object.entries(facts.serviceRuns).flatMap(([repo, { read, workflowReads, jobs }]) =>
          [read, ...(workflowReads ?? []), ...jobs].map((record) => ({ ...record, source: repo })));
      });
      if (throttledReason()) notRead("rollout", "template");
      else {
        reading("rollout");
        readingSource = "rollout";
        notify = progress;
        try {
          const records = await readRolloutPage(input, { budget: account });
          // With no template change to follow, or every fork settled, it asked nothing.
          if (records) ended("rollout", records);
          else notRead("rollout", "template");
        } catch (error) {
          progress?.(sweepFailureProgress("rollout", error, [], now()));
          throw error;
        } finally {
          readingSource = undefined;
          notify = undefined;
        }
      }
      // A read that failed or was cut by failures is due again before its interval.
      const releasesDue = due(cache.releases.at, RELEASES_EVERY_MS, clock.now(), force) ||
        cache.releases.records.some((r) => r.failure) || isDeferred(cache, "releases") ||
        releasedSince(facts.github.data, cache.releases.at);
      const releaseReader = () => new ReleaseReader(new Gh(exec, undefined, account), {
        load: async () => cache.releases,
        save: async (state) => { cache.releases = state; },
      }, ctx);
      const planned = (area: string, estimate: number) => {
        const { remaining, resetAt } = account.snapshot();
        return pacer.plan({
          ...(remaining === null ? {} : { remaining }), ...(resetAt === null ? {} : { resetAt }),
          history: cache.history, areas: [{ area, core: false, estimate }], now: clock.now().getTime(),
        })[0];
      };
      const throttled = releasesDue && throttledReason();
      if (throttled) {
        defer(cache, "releases", throttled.reason);
        progress?.({
          kind: "source", source: "releases", state: "throttled",
          endedAt: clock.now().toISOString(), ...throttled,
        });
      }
      else if (releasesDue) {
        const snapshot = account.snapshot();
        const decision = planned("releases", 5);
        if (decision?.kind === "run") {
          const reader = releaseReader();
          await source("releases", async () => {
            await reader.read({ force: true, ...(facts.github.data ? { openPrs: facts.github.data.repos } : {}) });
            asked.add("releases");
            dropAsked(cache);
            return reader.records;
          }, () => reader.records);
          cache.history = [...cache.history.filter((h) => h.area !== "releases"),
            { area: "releases", cost: account.snapshot().spent - snapshot.spent }];
        } else {
          const reason = decision?.reason ?? "budget unknown";
          defer(cache, "releases", reason);
          progress?.({
            kind: "source", source: "releases", state: "deferred",
            endedAt: clock.now().toISOString(), code: "budget", reason,
            ...(decision?.kind === "wait-until-reset" ? { resumeAt: decision.until } : {}),
          });
        }
      } else {
        const open = facts.github.data?.repos;
        const bodies = open ? unreadBodies(ctx, open, cache.releases.bodies).length : 0;
        if (open && bodies > 0 && !throttledReason() && planned("release bodies", bodies)?.kind === "run") {
          const reader = releaseReader();
          await source("releases", async () => {
            await reader.readNewBodies(open);
            return reader.records;
          }, () => reader.records);
        } else progress?.({
          kind: "source", source: "releases", state: "skipped",
          endedAt: clock.now().toISOString(), code: "cadence", reason: "not due",
        });
      }
      // Nothing else reads these, so a sweep that put off any other read, or met a throttle, asks for none of them.
      const putOff = cache.budget.deferred.length > 0 || throttleMet || !!account.throttle();
      const held = new Set(reads.upstream?.flatMap(({ source, failure }) => (failure === undefined ? [] : [source])));
      // It reads GitLab only for a range not yet whole, so it is listed as read only when it asks.
      let ranged = false;
      try {
        facts.syncRanges = await readOlderRanges(new Glab(exec), {
          repos: facts.github.data?.repos ?? {}, githubReads: reads.github, githubFailed: facts.github.error !== undefined,
          compares: cache.upstream, kept: facts.syncRanges,
          asks: (fork, last) => {
            const asks = !putOff && !!facts.upstream.data?.[fork.id] && !held.has(fork.upstream) &&
              due(last?.observedAt, GITLAB_EVERY_MS, clock.now(), force);
            if (asks && !ranged) {
              ranged = true;
              reading("ranges");
            }
            return asks;
          },
        }, ctx);
      } catch (error) {
        progress?.(sweepFailureProgress("ranges", error, [], now()));
        throw error;
      }
      if (ranged) ended("ranges", Object.values(facts.syncRanges).flatMap((ranges) => ranges.flatMap(({ read }) => read ?? [])));
      else progress?.({ kind: "source", source: "ranges", state: "skipped", endedAt: now(), code: "cadence", reason: "not due" });
      const snapshot = account.snapshot();
      cache.budget = {
        cost: snapshot.spent - baseline.spent, calls: snapshot.calls - baseline.calls,
        remaining: snapshot.remaining, resetAt: snapshot.resetAt, deferred: cache.budget.deferred,
      };
    },
  });
}
