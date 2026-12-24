// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type CoreContext, defaultContext } from "../context.js";
import type { CanvasTone } from "../tone.js";
import { type ForkDef, HISTORY_DAYS } from "../config.js";
import type {
  DeploymentFact,
  ForkRuns,
  IssueFact,
  JobDetail,
  PastPrFact,
  PrFact,
  RepoFact,
  RunFact,
  TemplateCompare,
  UpstreamFact,
} from "../facts.js";
import { days, plural, since, dailySyncTime, timeClause } from "../util.js";
import {
  classOf,
  type Failure,
  type FailureClass,
  type PrClass,
  prFailures,
  toolchainText,
} from "./attribution.js";
import { javaBuilt, provingRun, prVerdict } from "./checks.js";
import { failedJobs, type RerunJudgement, rerunRule, SUMMARY_JOB } from "./rerun-rule.js";
import { runFailedAt, syncItselfFailed } from "./workflow-failure.js";
import { type LineHistory, lineHistory, windowDays } from "./history.js";
import { certainText, type Prediction, type Verdict } from "./radar.js";
import type { StackModel } from "./stack.js";
import {
  type EffectiveTemplateTarget,
  templatePosition,
} from "./template.js";

export type StationId = "upstream" | "sync" | "cascade" | "main" | "release" | "lane";
export type StationState = "idle" | "moving" | "waiting" | "stopped" | "unknown";

export interface Station {
  id: StationId;
  state: StationState;
  text: string;
}

export interface Halt {
  code: string;
  detail: string;
  issue: IssueFact;
  days: number;
}

export interface LinePr {
  pr: PrFact;
  prClass: PrClass;
  failures: Failure[];
}

export interface Delivery {
  run?: RunFact;
  state: "ok" | "failed" | "stale" | "unknown";
}

export type PillKind =
  | "broken"
  | "halted"
  | "blocked"
  | "stale"
  | "waiting"
  | "unmeasured"
  | "current";

export interface Pill {
  label: string;
  kind: PillKind;
  tone: CanvasTone;
}

const TONE: Readonly<Record<PillKind, CanvasTone>> = Object.freeze({
  broken: "error",
  halted: "error",
  blocked: "warn",
  stale: "warn",
  waiting: "info",
  unmeasured: "neutral",
  current: "ok",
});

function pillOf(label: string, kind: PillKind, tone: CanvasTone = TONE[kind]): Pill {
  return { label, kind, tone };
}

export interface MainFailure {
  run: RunFact;
  job?: JobDetail;
  jobsRead: boolean;
  cls: FailureClass;
  jobs: JobDetail[];
  jobsComplete: boolean;
  // When the failed attempt reached its result; absent when no failed job's completion was read.
  failedAt?: string;
  // A later attempt of the failed run, queued or running.
  later?: number;
  // The whole attempt judged once; job and cls name its decisive job.
  rerun: RerunJudgement;
}

export interface LineModel {
  fork: ForkDef;
  url: string;
  stations: Station[];
  pill: Pill;
  current: boolean;
  upstream?: UpstreamFact;
  release?: RepoFact["release"];
  releasePr?: LinePr;
  syncPr?: LinePr;
  cascadePr?: LinePr;
  templatePr?: LinePr;
  tracking?: IssueFact;
  halt?: Halt;
  // A sync-failed issue the sync engine opened whose body names no halt code.
  syncFailedIssue?: IssueFact;
  conflicts: IssueFact[];
  cascadeLabels: string[];
  labelsIssue?: IssueFact;
  mainRed?: MainFailure;
  mainRun?: RunFact;
  runsRead: boolean;
  // Whether this fork's PRs and issues were read; a missing halt means nothing until then.
  repoRead: boolean;
  forkHead?: string;
  // No-PR template states stay unread when the open pull request page is incomplete.
  prsIncomplete?: true;
  cascadeRunning: boolean;
  cascadeStop: boolean;
  syncRun?: RunFact;
  syncFailedSince?: number;
  templateRun?: RunFact;
  // A Sync Template run queued or in progress now.
  templateSyncing?: RunFact;
  // When this rib dispatched Sync Template, while no run for it has appeared yet.
  templateDispatched?: string;
  templateDelivery: Delivery;
  lane: { ok: number; failed: number; last?: DeploymentFact };
  template: {
    marker?: string;
    label?: string;
    behind?: number;
    target?: string;
    awaitingRun?: boolean;
  };
  autoMerge?: boolean;
  why?: string;
  prs: LinePr[];
  // Merged and closed PRs; undefined when the history was not read.
  past?: PastPrFact[];
  history?: LineHistory;
}

export function upstreamStation(
  line: Pick<LineModel, "upstream" | "halt" | "syncPr">,
  certain: readonly Verdict[] = [],
  sharedFacts: ReadonlySet<string> = new Set(),
): Station {
  const lag = line.upstream?.lag;
  if (lag === undefined) return { id: "upstream", state: "unknown", text: "lag unmeasured" };
  if (lag === 0) return { id: "upstream", state: "idle", text: "0 behind" };
  const verdict = certainText(
    certain.filter((v) => v.bucket !== "Toolchain" || !v.value || !sharedFacts.has(v.value)),
  );
  return {
    id: "upstream",
    state: "waiting",
    text: `${lag} behind${line.halt ? " · held by the halt" : line.syncPr ? " · in the sync PR" : ""}${verdict ? ` · ${verdict}` : ""}`,
  };
}

const CASCADE_STOP = Object.freeze(["cascade-failed", "cascade-blocked", "conflict", "validation-failed"]);

// Sync Template runs daily, so a delivery older than one and a half days is stale.
const STALE_MS = 36 * 3_600_000;

export function deliveryOf(run: RunFact | undefined, now: Date): Delivery {
  if (!run) return { state: "unknown" };
  if (run.conclusion !== "success") return { run, state: "failed" };
  return { run, state: now.getTime() - Date.parse(run.createdAt) > STALE_MS ? "stale" : "ok" };
}

export function parseHaltCode(issue: IssueFact, now: Date): Halt | undefined {
  if (!issue.halt) return undefined;
  const m = /^([A-Z][A-Z_]+):\s*(.*)$/.exec(issue.halt);
  return {
    code: m?.[1] ?? "HALT",
    detail: (m?.[2] ?? issue.halt).trim(),
    issue,
    days: days(issue.createdAt, now) ?? 0,
  };
}

// "unclassified top-level entries: schemathesis-tests" reads as its subject.
function haltSubject(detail: string): string {
  const parts = detail.split(":");
  return (parts[parts.length - 1] ?? detail).trim();
}

function laneStats(deployments: readonly DeploymentFact[], now: Date): LineModel["lane"] {
  const cutoff = now.getTime() - HISTORY_DAYS * 86_400_000;
  const recent = deployments.filter((d) => Date.parse(d.createdAt) >= cutoff);
  return {
    ok: recent.filter((d) => d.state === "SUCCESS").length,
    failed: recent.filter((d) => d.state === "FAILURE" || d.state === "ERROR").length,
    last: deployments.find(
      (d) => d.state === "SUCCESS" || d.state === "FAILURE" || d.state === "ERROR",
    ),
  };
}

export function prRed(p: LinePr | undefined): boolean {
  return !!p && prVerdict(p.pr) === "red";
}

function failureText(f: Failure | undefined): string {
  if (!f) return "red";
  const tool = f.cls === "TOOLCHAIN" ? toolchainText(f.raw ?? f.reason) : undefined;
  return `${f.check}${tool ? `: ${tool}` : f.reason ? `: ${f.reason}` : ""}`;
}

const jobsKey = (run: Pick<RunFact, "id" | "attempt">) => `${run.id}#${run.attempt}`;

// A failed attempt stays the decisive failure while its re-run is queued or running; a cut listing that
// still shows a failed job proves the failure without proving Java Build ran.
function rerunning(
  runs: ForkRuns | undefined,
  fresh: boolean,
): { run: RunFact; jobs: JobDetail[]; later?: number; failedAt: string | undefined } | undefined {
  const newest = runs?.main[0];
  if (!newest || newest.status === "completed" || newest.attempt < 2) return undefined;
  const run = { ...newest, attempt: newest.attempt - 1, status: "completed", conclusion: "failure" };
  const jobs = runs?.mainRunJobs?.[jobsKey(run)];
  const failed = failedJobs(jobs);
  const proven = jobs && failed.length > 0 &&
    (javaBuilt(jobs) || (runs?.mainJobsCut ?? []).includes(jobsKey(run)));
  const ends = failed.flatMap(({ completedAt }) => completedAt && Number.isFinite(Date.parse(completedAt)) ? [completedAt] : []);
  const failedAt = ends.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
  return proven
    ? { run, jobs, ...(fresh ? { later: newest.attempt } : {}), failedAt }
    : undefined;
}

function mainFailure(
  proof: { run: RunFact; jobs: JobDetail[]; later?: number; failedAt?: string | undefined } | undefined,
  cut: readonly string[] = [],
  deployable = false,
): MainFailure | undefined {
  const run = proof?.run;
  if (
    !proof ||
    !run ||
    run.conclusion === "success" ||
    run.conclusion === "cancelled" ||
    run.conclusion === "skipped"
  ) {
    return undefined;
  }
  const jobsComplete = !cut.includes(jobsKey(run));
  const rerun = rerunRule({
    attempt: run.attempt, jobs: proof.jobs, complete: jobsComplete, deployable,
    ...(proof.later ? { later: proof.later } : {}),
  });
  const job = rerun.job ?? proof.jobs.find((j) => j.conclusion === "failure" && j.name !== SUMMARY_JOB);
  const cls = rerun.state === "real" && rerun.cls ? rerun.cls : job ? classOf(job.name, "human", job.failedStep, job) : "UNREAD";
  const failedAt = proof.later ? proof.failedAt : runFailedAt(run);
  return {
    run, job, jobsRead: proof.jobs.length > 0, cls, jobs: proof.jobs,
    jobsComplete, ...(failedAt ? { failedAt } : {}), ...(proof.later ? { later: proof.later } : {}), rerun,
  };
}

export function buildLine(input: {
  fork: ForkDef;
  repo: RepoFact | undefined;
  runs: ForkRuns | undefined;
  runsFresh?: boolean;
  upstream: UpstreamFact | undefined;
  compares: Record<string, TemplateCompare>;
  targets: Record<string, string>;
  templateHead?: { sha: string; at: string };
  templateTarget?: EffectiveTemplateTarget;
  templateMarkerRead?: boolean;
  dispatchedAt?: string;
  details: Record<string, JobDetail>;
  stack: StackModel;
  radar?: Prediction;
  now: Date;
}, context: CoreContext = defaultContext): LineModel {
  const {
    fork,
    repo,
    runs,
    upstream,
    compares,
    targets,
    templateHead,
    dispatchedAt,
    details,
    stack,
    radar,
    now,
  } = input;
  const prs: LinePr[] = (repo?.prs ?? []).map((pr) => ({ pr, ...prFailures(pr, details, runs) }));
  const pick = (cls: PrClass) => prs.find((p) => p.prClass === cls);
  const syncPr = pick("sync");
  const cascadePr = pick("cascade");
  const templatePr = pick("template");
  const releasePr = pick("release");
  const issues = repo?.issues ?? [];
  const haltIssue = issues.find((i) => i.labels.includes("sync-failed"));
  const halt = haltIssue ? parseHaltCode(haltIssue, now) : undefined;
  const tracking = issues.find(
    (i) => i.labels.includes("upstream-sync") && /Upstream Sync/i.test(i.title),
  );
  const conflicts = issues.filter(
    (i) =>
      i !== tracking && (i.labels.includes("conflict") || i.labels.includes("cascade-blocked")),
  );
  const cascadeLabels =
    tracking?.labels.filter(
      (l) => l.startsWith("cascade-") || l === "validated" || l === "upstream-held",
    ) ?? [];
  const labelsIssue = issues.find((i) => /Label Configuration Update Required/i.test(i.title));
  const proof = rerunning(runs, input.runsFresh !== false) ?? provingRun(runs);
  const mainRed = mainFailure(proof, runs?.mainJobsCut, stack.deployable.state === "yes");
  const syncRun = runs?.sync.find((r) => r.status === "completed");
  const templateRun = runs?.template.find((r) => r.status === "completed");
  const cascadeRunning = runs?.cascade.some((r) => r.status !== "completed") ?? false;
  const syncFailedSince = halt
    ? runs?.sync.filter(
        (r) =>
          r.conclusion === "failure" && Date.parse(r.createdAt) >= Date.parse(halt.issue.createdAt),
      ).length
    : undefined;
  const lag = upstream?.lag;
  const marker = repo?.marker;
  const compare = marker ? compares[marker] : undefined;
  const templateBehind = input.templateTarget === undefined
    ? compare?.aheadBy
    : templatePosition(input.templateTarget, marker, input.templateMarkerRead);
  const templateDelivery = deliveryOf(templateRun, now);
  const targetSha = templatePr?.pr.headMarker;
  const templateFailure = templatePr?.failures.find(
    (f) => !f.hidden && f.cls !== "ENV" && f.cls !== "POLICY",
  );
  // A template change that landed after the last Sync Template run waits for the next one.
  const awaitingRun =
    !!templateBehind &&
    !templatePr &&
    (!templateRun ||
      (!!templateHead && Date.parse(templateHead.at) > Date.parse(templateRun.createdAt)));

  const stations: Station[] = [];
  stations.push(upstreamStation({ upstream, halt, syncPr }, radar?.certain));
  // sync
  if (halt) stations.push({ id: "sync", state: "stopped", text: `halted: ${halt.code}` });
  else if (syncPr && prRed(syncPr))
    stations.push({ id: "sync", state: "stopped", text: `PR #${syncPr.pr.number} red` });
  else if (syncPr)
    stations.push({ id: "sync", state: "waiting", text: `PR #${syncPr.pr.number}` });
  else if (syncRun && syncRun.conclusion === "failure" &&
    syncItselfFailed(runs, syncRun, undefined, repo?.pastPrs))
    stations.push({ id: "sync", state: "stopped", text: "Sync Upstream failed" });
  else stations.push({ id: "sync", state: "idle", text: "clean" });
  // cascade
  const cascadeStop = conflicts.length > 0 || cascadeLabels.some((l) => CASCADE_STOP.includes(l));
  if (cascadeStop)
    stations.push({
      id: "cascade",
      state: "stopped",
      text:
        conflicts.length > 0
          ? "conflict"
          : (cascadeLabels.find((l) => CASCADE_STOP.includes(l)) ?? "blocked"),
    });
  else if (cascadeRunning || cascadeLabels.includes("cascade-active"))
    stations.push({ id: "cascade", state: "moving", text: "running" });
  else if (cascadeLabels.includes("upstream-held"))
    stations.push({ id: "cascade", state: "waiting", text: "held" });
  else stations.push({ id: "cascade", state: "idle", text: "idle" });
  // main
  if (cascadePr && prRed(cascadePr))
    stations.push({
      id: "main",
      state: "stopped",
      text: `PR #${cascadePr.pr.number} red`,
    });
  else if (cascadePr)
    stations.push({ id: "main", state: "waiting", text: `PR #${cascadePr.pr.number}` });
  else if (mainRed && mainRed.cls !== "ENV")
    stations.push({ id: "main", state: "stopped", text: "main red" });
  else if (!proof) stations.push({ id: "main", state: "unknown", text: "unproven" });
  else stations.push({ id: "main", state: "idle", text: "idle" });
  // release
  if (releasePr) {
    const pr = releasePr.pr;
    const review =
      pr.reviewDecision === "CHANGES_REQUESTED"
        ? "changes requested"
        : pr.reviewDecision === "REVIEW_REQUIRED"
          ? "waiting on review"
          : pr.reviewDecision === "APPROVED" &&
              !pr.draft &&
              pr.mergeState === "CLEAN" &&
              prVerdict(pr) === "green"
            ? "ready"
            : undefined;
    stations.push({
      id: "release",
      state: "waiting",
      text: review ? `#${pr.number} ${review}` : `PR #${pr.number}`,
    });
  } else stations.push({ id: "release", state: "idle", text: repo?.release?.tag ?? "no release" });
  // stack lane
  const lane = laneStats(repo?.deployments ?? [], now);
  if (stack.deployable.state === "no")
    stations.push({ id: "lane", state: "stopped", text: "blocked by the stack" });
  else if (lane.last && lane.last.state !== "SUCCESS")
    stations.push({ id: "lane", state: "waiting", text: "last run failed" });
  else if (lane.last) stations.push({ id: "lane", state: "idle", text: "last run ok" });
  else stations.push({ id: "lane", state: "unknown", text: "no run yet" });

  let pill: Pill;
  let why: string | undefined;
  const syncFailure = syncPr?.failures.find((f) => f.cls !== "POLICY") ?? syncPr?.failures[0];
  if (mainRed && mainRed.cls !== "ENV") {
    pill = pillOf("main red", "broken");
    why = `${mainRed.job?.name ?? "Validation"} failed on main${mainRed.job?.failedStep ? ` › ${mainRed.job.failedStep}` : ""}`;
  } else if (halt) {
    pill = pillOf("sync halted", "halted");
    why = `${halt.code}: ${haltSubject(halt.detail)} · ${since(halt.issue.createdAt, now)}`;
  } else if (templateDelivery.state === "failed") {
    pill = pillOf("template halted", "halted");
    why = "Sync Template failed; template changes stop reaching this fork";
  } else if (templateBehind && !templatePr && !awaitingRun) {
    pill = pillOf("template halted", "halted");
    why = `${plural(templateBehind, "template commit")} behind and no template-sync PR open`;
  } else if (cascadeStop) {
    pill = pillOf("cascade blocked", "blocked");
    why = conflicts[0]
      ? `${conflicts[0].title}`
      : `tracking issue labeled ${cascadeLabels.join(", ")}`;
  } else if (syncPr && prRed(syncPr)) {
    pill = pillOf("sync blocked", "blocked");
    why = `${failureText(syncFailure)} · ${since(syncPr.pr.createdAt, now)}`;
  } else if (templatePr && templateFailure) {
    pill = pillOf("template blocked", "blocked");
    why = `template-sync PR #${templatePr.pr.number} fails ${failureText(templateFailure)}`;
  } else if (templateDelivery.state === "stale" && templateDelivery.run) {
    pill = pillOf("template stale", "stale");
    why = `Sync Template last ran${timeClause(templateDelivery.run.createdAt, now, context, " ")}; it runs daily`;
  } else if (syncPr) {
    pill = pillOf("gate 1 waiting", "waiting");
  } else if (cascadePr) {
    pill = pillOf("gate 2 waiting", "waiting");
  } else if (lag !== undefined && lag > 0) {
    pill = pillOf("behind", "waiting");
    why = `${plural(lag, "upstream commit")} not yet synced; the next daily sync runs${dailySyncTime(now, context)}`;
  } else if (templatePr && templateBehind) {
    pill = pillOf("template update", "waiting");
  } else if (awaitingRun) {
    pill = pillOf("template behind", "waiting");
    why = templateRun
      ? "osdu-spi main moved after the last Sync Template run; the next daily run opens the PR"
      : "no Sync Template run read for this fork";
  } else if (lag === undefined) {
    pill = pillOf("lag unmeasured", "unmeasured");
  } else if (templateBehind === undefined) {
    pill = pillOf("template unmeasured", "unmeasured");
  } else {
    pill = pillOf("current", "current");
  }
  const current = pill.kind === "current";
  const history = repo?.pastPrs
    ? lineHistory({
        seeded: fork.seeded,
        past: repo.pastPrs,
        pastIssues: repo.pastIssues ?? [],
        openPrs: prs,
        openIssues: issues,
        templateDeliveryFailedAt:
          templateDelivery.state === "failed" ? templateDelivery.run?.createdAt : undefined,
        days: windowDays(now),
      })
    : undefined;

  return {
    fork,
    url: repo?.url ?? `https://github.com/${fork.repo}`,
    stations,
    pill,
    current,
    upstream,
    release: repo?.release,
    releasePr,
    syncPr,
    cascadePr,
    templatePr,
    tracking,
    halt,
    ...(haltIssue && !halt ? { syncFailedIssue: haltIssue } : {}),
    conflicts,
    cascadeLabels,
    labelsIssue,
    mainRed,
    mainRun: proof?.run,
    runsRead: runs !== undefined,
    repoRead: repo !== undefined,
    ...(repo?.head ? { forkHead: repo.head.sha } : {}),
    ...(repo &&
    (repo.prsUnread ||
      (repo.openPrs !== undefined && repo.openPrs !== repo.prs.length))
      ? { prsIncomplete: true as const }
      : {}),
    cascadeRunning,
    cascadeStop,
    syncRun,
    syncFailedSince,
    templateRun,
    templateSyncing: runs?.template.find((r) => r.status !== "completed"),
    ...(dispatchedAt ? { templateDispatched: dispatchedAt } : {}),
    templateDelivery,
    lane,
    template: {
      marker,
      label: compare?.label,
      behind: templateBehind,
      target: targetSha && targetSha !== marker ? targets[targetSha] : undefined,
      awaitingRun,
    },
    autoMerge: repo?.autoMergeAllowed,
    why,
    prs,
    past: repo?.pastPrs,
    history,
  };
}
