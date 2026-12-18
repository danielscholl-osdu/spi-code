// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { timeUnit } from "@spi-code/contracts";
import { HISTORY_DAYS, type LifecycleData, type LifecycleKind } from "../config.js";
import type {
  Declaration,
  DeploymentFact,
  JobDetail,
  LifecycleRun,
  PrFact,
  ReleaseFact,
  RepoFact,
  StepFact,
} from "../facts.js";
import { clip, took } from "../util.js";
import {
  type BehindDay,
  behindDays,
  type Day,
  type DeployDay,
  deployDays,
  deployResult,
  type Hold,
  type HoldDay,
  holdDays,
  median,
  type RunDay,
  runDays,
  windowDays,
} from "./history.js";
import { summarizeReason } from "./reason.js";
import { type Cron, toCrons } from "./schedule.js";

export type StageState = "ok" | "failed" | "running" | "waits" | "skipped" | "cancelled";

export interface Stage {
  label: string;
  state: StageState;
  startedAt?: string;
  completedAt?: string;
}

// Where a run is now, or where it stopped.
export interface Position {
  stage: string;
  step?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface RunView {
  run: LifecycleRun;
  stages: Stage[];
  // "provision › spi up"
  failedAt?: string;
  reason?: string;
  // The stage running now, for an in-flight run.
  current?: string;
  at?: Position;
}

export interface LifecycleStat {
  green: number;
  total: number;
  streak?: { green: boolean; n: number };
  last?: LifecycleRun;
  // Every run in the window, oldest first.
  runs: LifecycleRun[];
}

export interface StackModel {
  declaration?: Declaration;
  declared?: string;
  latest?: string;
  latestAt?: string;
  running?: { version: string; source: string; at: string };
  maintenance: { state: "set" | "clear" | "unknown"; since?: string; run?: LifecycleRun };
  deployable: { state: "yes" | "no" | "unknown"; reason: string };
  inflight?: RunView;
  lastGreen?: LifecycleRun;
  // Every refresh and upgrade since the newest green one, oldest first,
  // cancelled and running ones included, less those a green reset superseded.
  attempts: RunView[];
  // The run in flight is proven to have started after every failed attempt ended.
  handling?: true;
  // How long the in-flight run's current step took on green runs of its kind.
  usual?: { min: number; max: number; n: number };
  recent: RunView[];
  lifecycle: Record<LifecycleKind, LifecycleStat>;
  // Workflows whose runs were not read; their lifecycle stats are empty, not proven idle.
  unread: LifecycleKind[];
  // The app reads resets and did not read them, so neither readiness nor an idle environment is proven.
  resetsUnread?: true;
  // Workflows whose runs a failed listing kept, with when that listing was read (null: unknown).
  retainedFrom?: Partial<Record<LifecycleKind, string | null>>;
  bumpPr?: PrFact;
  releasePr?: PrFact;
  // The one release PR that proposes a version above the latest published, proved on a whole PR read.
  next?: { version: string; pr: PrFact };
  // Undefined while the workflow files are unread; a workflow whose file is unread is absent.
  schedules?: Partial<Record<LifecycleKind, Cron[]>>;
  history: {
    days: Day[];
    runs: Record<LifecycleKind, RunDay[]>;
    // Undefined while the releases are unread.
    behind?: BehindDay[];
    // Undefined while no lifecycle run is read.
    held?: HoldDay[];
    // Undefined while no fork's deployments are read.
    deploys?: DeployDay[];
  };
  // How much of the window the environment was not held in maintenance.
  availability?: {
    share: number;
    // Holds over an hour, clipped to the window.
    long: number;
    longMs: number;
    heldNow: boolean;
    // The newest clear; with heldNow, when the current hold began.
    since?: number;
  };
  // Each fork's newest finished deploy to the lane environment.
  forks?: {
    newest: { fork: string; passed: boolean; at: string }[];
    // Forks read that have never deployed in the window.
    noLane: string[];
    sinceBack?: { passed: number; failed: number };
    window: { passed: number; failed: number };
  };
  // The green upgrade that put the running version in place, and how long after its release.
  landed?: { at: string; release?: ReleaseFact; lagMs?: number };
  usualLagMs?: number;
  // greenMs is every green run's span in the window, oldest first; grew is the step
  // that moved most against its own usual on a slow green last run.
  durations: Record<
    "smoke" | "refresh",
    {
      lastMs?: number;
      usualMs?: number;
      greenMs: number[];
      grew?: { step: string; ms: number; usualMs: number };
    }
  >;
}

/** Why readiness is unknown, and the environment held, while the resets were not read. */
export const RESETS_UNREAD = "resets not read";

/** Why readiness is unknown when a reset's clear would make it ready and the reads do not yet prove it. */
export const RECOVERY_UNPROVEN = "a reset cleared maintenance, and the reads since do not yet prove it ready";

const SET_STEP = /set maintenance/i;
const CLEAR_STEP = /^Clear maintenance$/i;

function steps(jobs: readonly JobDetail[] | undefined) {
  return (jobs ?? []).flatMap((j) => j.steps.map((s) => ({ job: j, step: s })));
}

function stepOk(jobs: readonly JobDetail[] | undefined, re: RegExp): boolean {
  return steps(jobs).some(({ step }) => re.test(step.name) && step.conclusion === "success");
}

// A cold Reset provision writes a new deploy record with maintenance set, even when quiesce skipped the set.
function setStep(run: LifecycleRun) {
  return steps(run.jobs).find(
    ({ job, step }) =>
      step.conclusion === "success" &&
      (SET_STEP.test(step.name) ||
        (run.kind === "reset" && /^provision$/.test(job.name) && /^spi up$/.test(step.name))),
  );
}

function stateOf(status: string, conclusion: string | undefined): StageState {
  if (status !== "completed") return status === "in_progress" ? "running" : "waits";
  switch (conclusion) {
    case "success":
      return "ok";
    case "skipped":
      return "skipped";
    case "cancelled":
      return "cancelled";
    default:
      return "failed";
  }
}

const UPGRADE_JOBS: ReadonlyArray<[RegExp, string]> = Object.freeze([
  [/^declare$/, "declare"],
  [/^verify-release$/, "verify-release"],
  [/^detect/, "detect"],
  [/^quiesce/, "quiesce"],
  [/^provision$/, "provision"],
  [/^verify$/, "verify"],
]);

const RESET_JOBS: ReadonlyArray<[RegExp, string]> = Object.freeze([
  [/^declare$/, "declare"],
  [/^verify-release$/, "verify-release"],
  [/^detect-existing-environment$/, "detect-existing-environment"],
  [/^quiesce-and-drain$/, "quiesce-and-drain"],
  [/^teardown$/, "teardown"],
  [/^provision$/, "provision"],
  [/^verify$/, "verify"],
]);

const REFRESH_STEPS: ReadonlyArray<[RegExp, string]> = Object.freeze([
  [/^Quiesce/, "quiesce"],
  [/^spi reconcile$/, "reconcile"],
  [/^Wait for Flux/, "flux"],
  [/^Acceptance probe/, "probes"],
  [/^Verify stack version/, "verify"],
  [/^Clear maintenance$/, "clear"],
  [/^Require deployable/, "deployable"],
]);

function worst(states: StageState[]): StageState {
  for (const s of ["failed", "running", "cancelled", "waits", "ok", "skipped"] as StageState[]) {
    if (states.includes(s)) return s;
  }
  return "waits";
}

function jobStages(jobs: readonly JobDetail[], named: typeof UPGRADE_JOBS): Stage[] {
  const out: Stage[] = named.map(([re, label]) => {
    const job = jobs.find((j) => re.test(j.name));
    if (!job) return { label, state: "waits" };
    return {
      label,
      state: stateOf(job.status, job.conclusion),
      startedAt: job.startedAt,
      completedAt: job.completedAt,
    };
  });
  const clear = steps(jobs).find(({ step }) => CLEAR_STEP.test(step.name));
  out.push(
    clear
      ? {
          label: "clear",
          state: stateOf(clear.step.status, clear.step.conclusion),
          startedAt: clear.step.startedAt,
          completedAt: clear.step.completedAt,
        }
      : { label: "clear", state: "waits" },
  );
  return out;
}

function refreshStages(jobs: readonly JobDetail[]): Stage[] {
  const all = steps(jobs);
  return REFRESH_STEPS.map(([re, label]) => {
    const matched = all.filter(({ step }) => re.test(step.name)).map(({ step }) => step);
    if (matched.length === 0) return { label, state: "waits" };
    const starts = matched.flatMap((m) => (m.startedAt ? [m.startedAt] : [])).sort();
    const ends = matched.flatMap((m) => (m.completedAt ? [m.completedAt] : [])).sort();
    return {
      label,
      state: worst(matched.map((m) => stateOf(m.status, m.conclusion))),
      startedAt: starts[0],
      completedAt: ends.length === matched.length ? ends[ends.length - 1] : undefined,
    };
  });
}

function stageLabel(kind: LifecycleKind, job: JobDetail, step: StepFact | undefined): string {
  if (kind === "upgrade" || kind === "reset") {
    if (step && CLEAR_STEP.test(step.name)) return "clear";
    const named = kind === "reset" ? RESET_JOBS : UPGRADE_JOBS;
    return named.find(([re]) => re.test(job.name))?.[1] ?? job.name;
  }
  return (step && REFRESH_STEPS.find(([re]) => re.test(step.name))?.[1]) ?? job.name;
}

const STOPPED: ReadonlySet<string> = new Set(["failure", "timed_out"]);
// Conclusions that are not a failure of the environment.
const SETTLED: ReadonlySet<string> = new Set(["success", "cancelled", "skipped"]);

function positionOf(run: LifecycleRun): Position | undefined {
  const jobs = run.jobs ?? [];
  let job: JobDetail | undefined;
  let step: StepFact | undefined;
  if (run.status !== "completed") {
    job = jobs.find((j) => j.status === "in_progress");
    step = job?.steps.find((s) => s.status === "in_progress");
  } else if (run.conclusion === "cancelled") {
    job = jobs.find((j) => j.conclusion === "cancelled");
    step = job?.steps.find((s) => s.conclusion === "cancelled");
  } else if (run.conclusion !== "success") {
    job = jobs.find((j) => STOPPED.has(j.conclusion ?? ""));
    step = job?.steps.find((s) => STOPPED.has(s.conclusion ?? ""));
  }
  if (!job) return undefined;
  return {
    stage: stageLabel(run.kind, job, step),
    step: step?.name,
    startedAt: step?.startedAt ?? job.startedAt,
    completedAt: step?.completedAt ?? job.completedAt,
  };
}

function usualFor(view: RunView | undefined, runs: readonly LifecycleRun[]): StackModel["usual"] {
  const name = view?.at?.step;
  if (!view || !name) return undefined;
  const took: number[] = [];
  for (const run of runs) {
    if (run.kind !== view.run.kind || run.conclusion !== "success") continue;
    for (const { step } of steps(run.jobs)) {
      if (step.name !== name || !step.startedAt || !step.completedAt) continue;
      const ms = Date.parse(step.completedAt) - Date.parse(step.startedAt);
      if (Number.isFinite(ms) && ms >= 0) took.push(ms);
    }
  }
  if (took.length === 0) return undefined;
  return { min: Math.min(...took), max: Math.max(...took), n: took.length };
}

export function viewRun(run: LifecycleRun): RunView {
  const jobs = run.jobs ?? [];
  const built =
    run.kind === "upgrade" || run.kind === "reset"
      ? jobStages(jobs, run.kind === "reset" ? RESET_JOBS : UPGRADE_JOBS)
      : run.kind === "refresh"
        ? refreshStages(jobs)
        : [];
  // A finished run never reaches the stages still waiting, so they read as skipped.
  const stages =
    run.status === "completed"
      ? built.map((s) => (s.state === "waits" ? { ...s, state: "skipped" as const } : s))
      : built;
  const failedJob = jobs.find((j) => j.conclusion === "failure" || j.conclusion === "timed_out");
  const failedStep = failedJob?.failedStep;
  const current = stages.find((s) => s.state === "running")?.label;
  return {
    run,
    stages,
    failedAt: failedJob ? [failedJob.name, failedStep].filter(Boolean).join(" › ") : undefined,
    reason: summarizeReason(failedJob?.reason),
    current,
    at: positionOf(run),
  };
}

function byCreated(a: LifecycleRun, b: LifecycleRun): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt);
}

// Remote mode cannot ask the cluster, so maintenance is replayed from the
// lifecycle runs: a run that set it and did not reach Clear maintenance left it set.
// A retry sets it again; the hold dates from the run that first set it.
export function inferMaintenance(runs: readonly LifecycleRun[]): StackModel["maintenance"] {
  let state: StackModel["maintenance"] = { state: "unknown" };
  for (const run of [...runs].sort(byCreated)) {
    if (!run.jobs) continue;
    if (stepOk(run.jobs, CLEAR_STEP)) {
      state = { state: "clear", since: run.updatedAt, run };
    } else if (setStep(run) && state.state !== "set") {
      state = { state: "set", since: run.createdAt, run };
    }
  }
  return state;
}

// The current attempt's own span; a finished run ends no earlier than its record's last change.
function attemptSpan(run: LifecycleRun): { start: number; end: number } | undefined {
  const jobs = run.jobs ?? [];
  // Older recordings number no job, and a run on its first attempt has no other.
  if (jobs.some((j) => (j.attempt ?? 1) !== run.attempt)) return undefined;
  const done = run.status === "completed";
  const begun = jobs.filter((j) => done || j.status === "in_progress" || j.status === "completed");
  const start = Math.min(...begun.map((j) => Date.parse(j.startedAt ?? "")));
  const end = done
    ? Math.max(Date.parse(run.updatedAt), ...begun.map((j) => Date.parse(j.completedAt ?? "")))
    : Number.POSITIVE_INFINITY;
  return Number.isFinite(start) && !Number.isNaN(end) ? { start, end } : undefined;
}

function startedAfter(run: LifecycleRun, ended: LifecycleRun): boolean {
  const start = attemptSpan(run)?.start;
  const end = attemptSpan(ended)?.end;
  return start !== undefined && end !== undefined && start >= end;
}

function clearEnd(run: LifecycleRun): number | undefined {
  const at = steps(run.jobs).find(
    ({ step }) => CLEAR_STEP.test(step.name) && step.conclusion === "success",
  )?.step.completedAt;
  const ms = at === undefined ? Number.NaN : Date.parse(at);
  return Number.isNaN(ms) ? undefined : ms;
}

const greenClear = (run: LifecycleRun): number | undefined =>
  run.status === "completed" && run.conclusion === "success" ? clearEnd(run) : undefined;

// Each completed attempt dispatched at or before a green reset that cleared maintenance and started after it ended.
function supersededBy(
  tried: readonly LifecycleRun[],
  resets: readonly LifecycleRun[],
): ReadonlySet<LifecycleRun> {
  const gone = new Set<LifecycleRun>();
  for (const reset of resets) {
    if (greenClear(reset) === undefined) continue;
    for (const run of tried)
      if (
        byCreated(run, reset) <= 0 &&
        startedAfter(reset, run)
      )
        gone.add(run);
  }
  return gone;
}

const jobsWholeAt = (lifecycle: Partial<LifecycleData<unknown>> | undefined, run: LifecycleRun) =>
  lifecycle?.jobsWhole?.[`${run.id}#${run.attempt}`] === run.updatedAt;

// Ready on a reset's clear needs every listing read whole since it ended, and every run since its clear read whole and quiet.
function resetProven(
  reset: LifecycleRun,
  lifecycle: Partial<LifecycleData<unknown>> | undefined,
  held: readonly LifecycleRun[],
  stale: boolean,
): boolean {
  const clearedAt = greenClear(reset);
  if (stale || clearedAt === undefined) return false;
  const listings = (["refresh", "upgrade", "reset"] as const).every((kind) => {
    const at = lifecycle?.whole?.[kind];
    return (
      lifecycle?.retainedFrom?.[kind] === undefined &&
      at !== undefined &&
      Date.parse(at) >= Date.parse(reset.updatedAt)
    );
  });
  if (!listings || !jobsWholeAt(lifecycle, reset)) return false;
  return held
    .filter((run) => run !== reset && !(Date.parse(run.updatedAt) <= clearedAt))
    .every((run) => {
      if (run.conclusion === "skipped") return true;
      const start = attemptSpan(run)?.start;
      const quiet =
        run.conclusion === "success" || (run.conclusion === "cancelled" && !setStep(run));
      return quiet && jobsWholeAt(lifecycle, run) && start !== undefined && start >= clearedAt;
    });
}

// Every hold in maintenance the runs show: from a run's set step to the next
// clear step, a green run's own few minutes included.
export function replayHolds(runs: readonly LifecycleRun[]): { holds: Hold[]; unreadAt: number[] } {
  const holds: Hold[] = [];
  const unreadAt: number[] = [];
  let open: number | undefined;
  for (const run of [...runs].sort(byCreated)) {
    if (!run.jobs) {
      if (run.conclusion !== "skipped") unreadAt.push(Date.parse(run.createdAt));
      continue;
    }
    const all = steps(run.jobs);
    const set = setStep(run);
    const clear = all.find(
      ({ step }) => CLEAR_STEP.test(step.name) && step.conclusion === "success",
    );
    if (set && open === undefined) open = Date.parse(set.step.startedAt ?? run.createdAt);
    if (clear && open !== undefined) {
      holds.push({ from: open, to: Date.parse(clear.step.completedAt ?? run.updatedAt) });
      open = undefined;
    }
  }
  if (open !== undefined) holds.push({ from: open });
  return { holds, unreadAt };
}

const HOUR_MS = 3_600_000;

function availability(
  holds: readonly Hold[],
  from: number,
  now: Date,
): NonNullable<StackModel["availability"]> {
  const clipped = holds
    .map((h) => ({ from: Math.max(h.from, from), to: h.to ?? now.getTime() }))
    .filter((h) => h.to > h.from);
  const held = clipped.reduce((sum, h) => sum + (h.to - h.from), 0);
  const long = clipped.filter((h) => h.to - h.from > HOUR_MS);
  const last = holds[holds.length - 1];
  const heldNow = last !== undefined && last.to === undefined;
  return {
    share: Math.max(0, 1 - held / Math.max(1, now.getTime() - from)),
    long: long.length,
    longMs: long.reduce((sum, h) => sum + (h.to - h.from), 0),
    heldNow,
    since: heldNow ? last?.from : last?.to,
  };
}

function forkDeploys(
  deploys: readonly { fork: string; deployments: readonly DeploymentFact[] }[],
  cutoff: number,
  back: number | undefined,
): NonNullable<StackModel["forks"]> {
  const newest: NonNullable<StackModel["forks"]>["newest"] = [];
  const noLane: string[] = [];
  const count = (from: number) => {
    const all = deploys.flatMap((d) =>
      d.deployments.filter((x) => Date.parse(x.createdAt) >= from),
    );
    return {
      passed: all.filter((x) => deployResult(x.state) === "passed").length,
      failed: all.filter((x) => deployResult(x.state) === "failed").length,
    };
  };
  for (const { fork, deployments } of deploys) {
    const done = deployments
      .filter((d) => deployResult(d.state) && Date.parse(d.createdAt) >= cutoff)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (!done) noLane.push(fork);
    else
      newest.push({
        fork,
        passed: deployResult(done.state) === "passed",
        at: done.statusAt ?? done.createdAt,
      });
  }
  return {
    newest,
    noLane,
    ...(back !== undefined ? { sinceBack: count(back) } : {}),
    window: count(cutoff),
  };
}

const DRIFT = /deployed ref \((v[\d.]+)\) drifted from declared stackVersion/;

// The running version is the newest proof: a green upgrade or refresh proves
// its target, and a refresh that failed on drift names what is deployed.
export function inferRunning(runs: readonly LifecycleRun[]): StackModel["running"] {
  const events: { version: string; source: string; at: string }[] = [];
  for (const run of runs) {
    if (run.status !== "completed") continue;
    const verb = `env-${run.kind}`;
    if (run.conclusion === "success" && run.target) {
      events.push({ version: run.target, source: `green ${verb}`, at: run.updatedAt });
    } else if (run.kind === "refresh" && run.conclusion === "failure") {
      const reason = (run.jobs ?? []).map((j) => j.reason ?? "").find((r) => DRIFT.test(r));
      const m = reason ? DRIFT.exec(reason) : null;
      if (m?.[1])
        events.push({ version: m[1], source: "env-refresh drift check", at: run.updatedAt });
    }
  }
  events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const unnamed = runs.filter(
    (run) => run.kind === "reset" && run.status === "completed" && run.conclusion === "success" && !run.target,
  );
  const newest = events[0];
  if (newest && unnamed.some((run) => !(Date.parse(run.updatedAt) <= Date.parse(newest.at)))) return undefined;
  return newest;
}

function stat(runs: readonly LifecycleRun[], now: Date): LifecycleStat {
  const cutoff = now.getTime() - HISTORY_DAYS * 86_400_000;
  const window = runs
    .filter((r) => r.conclusion !== "skipped" && Date.parse(r.createdAt) >= cutoff)
    .sort(byCreated);
  const done = runs
    .filter(
      (r) =>
        r.status === "completed" && r.conclusion !== "skipped" && Date.parse(r.createdAt) >= cutoff,
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const green = done.filter((r) => r.conclusion === "success").length;
  let streak: LifecycleStat["streak"];
  if (done[0]) {
    const isGreen = done[0].conclusion === "success";
    let n = 0;
    for (const r of done) {
      if ((r.conclusion === "success") !== isGreen) break;
      n++;
    }
    streak = { green: isGreen, n };
  }
  return { green, total: done.length, streak, last: done[0], runs: window };
}

const isReleasePr = (p: PrFact) =>
  p.head.startsWith("release-please--") || p.labels.includes("autorelease: pending");

const VERSION = /\brelease v?(\d+\.\d+\.\d+)(?=\s|$)/i;
const PLAIN = /^v?\d+\.\d+\.\d+$/;

/**
 * The next version and the release PR it waits on: only on a whole PR read with the latest release
 * read, where exactly one PR is a release PR and it names a version above the latest. A PR whose
 * labels were cut could be a release PR, and a pre-release or other version form cannot be compared,
 * so either leaves the pairing unproved.
 */
export function upgradeNext(
  prs: readonly PrFact[],
  latest: string | undefined,
  read: "complete" | "capped" | "unread" | "retained",
): StackModel["next"] {
  if (read !== "complete" || !latest || !PLAIN.test(latest)) return undefined;
  if (prs.some((p) => p.labelsCut && !isReleasePr(p))) return undefined;
  const releases = prs.filter(isReleasePr);
  const [pr] = releases;
  if (!pr || releases.length > 1) return undefined;
  const version = VERSION.exec(pr.title)?.[1];
  return version && semverCmp(version, latest) > 0 ? { version, pr } : undefined;
}

export function semverCmp(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function spanMs(run: LifecycleRun): number | undefined {
  const ms = Date.parse(run.updatedAt) - Date.parse(run.createdAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

function stepSpans(run: LifecycleRun): Map<string, number> {
  const out = new Map<string, number>();
  for (const { step } of steps(run.jobs)) {
    if (!step.startedAt || !step.completedAt) continue;
    const ms = Date.parse(step.completedAt) - Date.parse(step.startedAt);
    if (Number.isFinite(ms) && ms >= 0) out.set(step.name, (out.get(step.name) ?? 0) + ms);
  }
  return out;
}

// The step of the last run that moved most against its own median on the other green runs.
function grewMost(
  last: LifecycleRun,
  others: readonly LifecycleRun[],
): StackModel["durations"]["smoke"]["grew"] {
  const spans = others.map(stepSpans);
  let best: StackModel["durations"]["smoke"]["grew"];
  for (const [step, ms] of stepSpans(last)) {
    const usualMs = median(spans.flatMap((m) => m.get(step) ?? []));
    if (usualMs === undefined) continue;
    if (ms - usualMs > (best ? best.ms - best.usualMs : 0)) best = { step, ms, usualMs };
  }
  return best;
}

const MINUTE_MS = 60_000;

function durations(
  runs: readonly LifecycleRun[],
  cutoff: number,
): StackModel["durations"]["smoke"] {
  const done = runs
    .filter((r) => r.status === "completed" && r.conclusion !== "skipped")
    .sort((a, b) => byCreated(b, a));
  const last = done[0];
  const greenRuns = done.filter(
    (r) => r.conclusion === "success" && Date.parse(r.createdAt) >= cutoff,
  );
  const green = greenRuns.flatMap((r) => spanMs(r) ?? []);
  const lastMs = last ? spanMs(last) : undefined;
  const usualMs = median(green);
  const slow =
    last?.conclusion === "success" &&
    lastMs !== undefined &&
    usualMs !== undefined &&
    lastMs - usualMs > MINUTE_MS;
  const grew = slow
    ? grewMost(
        last,
        greenRuns.filter((r) => r !== last),
      )
    : undefined;
  return {
    lastMs,
    usualMs,
    greenMs: green.reverse(),
    ...(grew ? { grew } : {}),
  };
}

// Each version's first green upgrade, against the release that published it.
function landings(
  upgrades: readonly LifecycleRun[],
  releases: readonly ReleaseFact[],
): { target: string; at: string; release?: ReleaseFact; lagMs?: number }[] {
  const seen = new Set<string>();
  const out: { target: string; at: string; release?: ReleaseFact; lagMs?: number }[] = [];
  for (const run of [...upgrades].sort(byCreated)) {
    if (run.status !== "completed" || run.conclusion !== "success" || !run.target) continue;
    if (seen.has(run.target)) continue;
    seen.add(run.target);
    const release = releases.find((r) => r.tag === run.target);
    const lag = release ? Date.parse(run.updatedAt) - Date.parse(release.at) : undefined;
    out.push({
      target: run.target,
      at: run.updatedAt,
      release,
      lagMs: lag !== undefined && lag >= 0 ? lag : undefined,
    });
  }
  return out;
}

export function buildStack(
  stackRepo: RepoFact | undefined,
  lifecycle: Partial<LifecycleData<LifecycleRun[]>> | undefined,
  now: Date,
  // Each fork whose repository was read, with its deploys to the lane environment.
  deploys?: readonly { fork: string; deployments: readonly DeploymentFact[] }[],
  // The rib does not read resets, so only the app replays them into maintenance.
  // stale: the lifecycle area failed this sweep, so its reads prove nothing now.
  opts: { reset?: boolean; stale?: boolean } = {},
): StackModel {
  const refresh = lifecycle?.refresh ?? [];
  const upgrade = lifecycle?.upgrade ?? [];
  const reset = opts.reset ? lifecycle?.reset : undefined;
  const both = [...refresh, ...upgrade];
  const held = [...both, ...(reset ?? [])];
  const resetsUnread = opts.reset && !reset;
  const started = (run: LifecycleRun) => Number(run.status === "in_progress");
  const inflightRun = held
    .filter((r) => r.status !== "completed")
    .sort((a, b) => (opts.reset ? started(b) - started(a) : 0) || byCreated(b, a))[0];
  const completed = both.filter((r) => r.status === "completed").sort((a, b) => byCreated(b, a));
  const lastGreen = completed.find((r) => r.conclusion === "success");
  const sinceGreen = lastGreen ? Date.parse(lastGreen.createdAt) : Number.NEGATIVE_INFINITY;
  const tried = both
    .filter((r) => r.conclusion !== "skipped" && Date.parse(r.createdAt) > sinceGreen)
    .sort(byCreated);
  const superseded = reset ? supersededBy(tried, reset) : new Set<LifecycleRun>();
  const standing = tried.filter((r) => !superseded.has(r));
  const attempts = standing.slice(-8).map(viewRun);
  const fails = (run: LifecycleRun) =>
    run.status === "completed" && !SETTLED.has(run.conclusion ?? "");
  const failed = attempts.some((a) => fails(a.run));
  const stopped = standing.filter((r) => r.status === "completed" && r.conclusion !== "success");
  const failures = stopped.filter(fails);
  const unhandled = failures.length > 0 ? failures : stopped;
  const fresh = (kind: LifecycleKind) => lifecycle?.retainedFrom?.[kind] === undefined;
  const handling =
    opts.reset &&
    inflightRun?.status === "in_progress" &&
    fresh(inflightRun.kind) &&
    unhandled.length > 0 &&
    unhandled.every((run) => fresh(run.kind) && startedAfter(inflightRun, run));
  const maintenance = inferMaintenance(held);
  const inflight = inflightRun ? viewRun(inflightRun) : undefined;

  let deployable: StackModel["deployable"];
  if (inflight) {
    deployable = {
      state: "no",
      reason: `env-${inflight.run.kind} in flight${inflight.current ? ` (${inflight.current})` : ""}`,
    };
  } else if (maintenance.state === "set") {
    deployable = { state: "no", reason: "The environment is in maintenance." };
  } else if (maintenance.state === "clear" && !failed) {
    deployable = resetsUnread
      ? { state: "unknown", reason: RESETS_UNREAD }
      : reset &&
          maintenance.run?.kind === "reset" &&
          !resetProven(maintenance.run, lifecycle, held, opts.stale === true)
        ? { state: "unknown", reason: RECOVERY_UNPROVEN }
        : { state: "yes", reason: "maintenance clear after the last lifecycle run" };
  } else {
    deployable = { state: "unknown", reason: "no lifecycle run in the window says" };
  }

  const prs = stackRepo?.prs ?? [];
  const running = inferRunning(held);
  const schedules = stackRepo?.schedules
    ? Object.fromEntries(
        Object.entries(stackRepo.schedules).map(([kind, texts]) => [kind, toCrons(texts)]),
      )
    : undefined;
  const days = windowDays(now);
  const runsOf = (kind: LifecycleKind) =>
    runDays((kind === "reset" ? reset : lifecycle?.[kind]) ?? [], schedules?.[kind] ?? [], days, now);
  const releases = stackRepo?.releases;
  const landed = releases ? landings(upgrade, releases) : [];
  const cutoff = now.getTime() - HISTORY_DAYS * 86_400_000;
  const current = running ? landed.filter((l) => l.target === running.version).at(-1) : undefined;
  const replay = held.length > 0 ? replayHolds(held) : undefined;
  const from = days[0]?.start ?? cutoff;
  const avail = replay ? availability(replay.holds, from, now) : undefined;
  const allDeploys = deploys?.flatMap((d) => d.deployments);
  return {
    declaration: stackRepo?.declaration,
    declared: stackRepo?.declaration?.stackVersion,
    latest: stackRepo?.release?.tag,
    latestAt: stackRepo?.release?.at,
    running,
    maintenance,
    deployable,
    inflight,
    lastGreen,
    attempts,
    ...(handling ? { handling } : {}),
    usual: usualFor(inflight, held),
    recent: completed.slice(0, 6).map(viewRun),
    lifecycle: {
      refresh: stat(refresh, now),
      reset: stat(reset ?? [], now),
      upgrade: stat(upgrade, now),
      smoke: stat(lifecycle?.smoke ?? [], now),
      sweeper: stat(lifecycle?.sweeper ?? [], now),
    },
    bumpPr: prs.find((p) => p.head.startsWith("env-bump/")),
    releasePr: prs.find(isReleasePr),
    unread: (["refresh", "reset", "upgrade", "smoke", "sweeper"] as const).filter((kind) =>
      kind === "reset" ? !reset : !lifecycle?.[kind]),
    ...(resetsUnread ? { resetsUnread: true as const } : {}),
    ...(lifecycle?.retainedFrom ? { retainedFrom: lifecycle.retainedFrom } : {}),
    schedules,
    history: {
      days,
      runs: {
        refresh: runsOf("refresh"),
        reset: runsOf("reset"),
        upgrade: runsOf("upgrade"),
        smoke: runsOf("smoke"),
        sweeper: runsOf("sweeper"),
      },
      behind: releases ? behindDays(releases, both, days) : undefined,
      held: replay ? holdDays(replay.holds, replay.unreadAt, days, now) : undefined,
      deploys: allDeploys && deploys?.length ? deployDays(allDeploys, days) : undefined,
    },
    ...(avail ? { availability: avail } : {}),
    ...(deploys?.length
      ? { forks: forkDeploys(deploys, from, avail && !avail.heldNow ? avail.since : undefined) }
      : {}),
    landed: current
      ? { at: current.at, release: current.release, lagMs: current.lagMs }
      : undefined,
    usualLagMs: median(
      landed.flatMap((l) => (l.lagMs !== undefined && Date.parse(l.at) >= cutoff ? [l.lagMs] : [])),
    ),
    durations: {
      smoke: durations(lifecycle?.smoke ?? [], cutoff),
      refresh: durations(refresh, cutoff),
    },
  };
}

// The attempts since the last green run that ended without one: failed and
// cancelled runs, which is what keeps forks off the stack.
export function stoppedAttempts(stack: StackModel): RunView[] {
  return stack.attempts.filter(
    (a) => a.run.status === "completed" && a.run.conclusion !== "success",
  );
}

/** The other lifecycle runs prove the environment ready; only the resets, not read, could say otherwise. */
export function resetsHideReady({ deployable }: Pick<StackModel, "deployable">): boolean {
  return deployable.state === "unknown" && deployable.reason === RESETS_UNREAD;
}

/** A reset's clear would make the environment ready, and the reads do not yet prove it. */
export function recoveryUnproven({ deployable }: Pick<StackModel, "deployable">): boolean {
  return deployable.state === "unknown" && deployable.reason === RECOVERY_UNPROVEN;
}

/** Maintenance is set and every run that could clear it was read, with none in flight. */
export function nothingClears(stack: StackModel): boolean {
  return stack.maintenance.state === "set" && !stack.inflight && !stack.resetsUnread;
}

// The step in flight has run past every green run of its kind, with room for noise.
export function overdue(stack: StackModel, now: Date): boolean {
  const started = stack.inflight?.at?.startedAt;
  const usual = stack.usual;
  if (!started || !usual) return false;
  return now.getTime() - Date.parse(started) > Math.max(usual.max * 1.5, usual.max + 5 * 60_000);
}

function minutes(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 90 ? `${m}` : `${timeUnit(Math.floor(m / 60), "h")} ${m % 60}`;
}

// "green runs 1–12 min"
export function usualText(usual: StackModel["usual"]): string | undefined {
  if (!usual) return undefined;
  const lo = minutes(usual.min);
  const hi = minutes(usual.max);
  return `green runs ${timeUnit(lo === hi ? hi : `${lo}–${hi}`, "min")}`;
}

export function runName(run: LifecycleRun): string {
  return `env-${run.kind}${run.target ? ` ${run.target}` : ""}`;
}

/** A lifecycle run's workflow and target as the app names them: "Refresh v2.2.1". */
export function runTitle({ kind, target }: Pick<LifecycleRun, "kind" | "target">): string {
  return [kind.charAt(0).toUpperCase() + kind.slice(1), target].filter(Boolean).join(" ");
}

export function runResult(run: LifecycleRun): string {
  if (run.status !== "completed") return "running";
  if (run.conclusion === "success") return "green";
  if (run.conclusion === "cancelled") return "cancelled";
  return run.conclusion === "timed_out" ? "timed out" : "failed";
}

// "verify › Wait for Flux Kustomizations to be Ready" for an upgrade or a reset; a refresh
// is one job, so its step alone.
export function runWhere(view: RunView): string | undefined {
  const at = view.at;
  if (!at) return view.failedAt;
  if (view.run.kind !== "upgrade" && view.run.kind !== "reset") return at.step ?? at.stage;
  return at.step ? `${at.stage} › ${at.step}` : at.stage;
}

export function attemptText(view: RunView, maintenanceRun?: number): string {
  const run = view.run;
  const name = `${runName(run)}${run.event === "workflow_dispatch" ? " (dispatched)" : ""}`;
  const where = runWhere(view);
  let text: string;
  if (run.status !== "completed") {
    text = `${name} in ${where ?? "progress"}`;
  } else if (run.conclusion === "cancelled") {
    const after = took(view.at?.startedAt, view.at?.completedAt);
    text = `${name} cancelled${after ? ` after ${after}` : ""}${where ? ` in ${where}` : ""}`;
  } else if (run.conclusion === "success") {
    text = `${name} green`;
  } else {
    text = `${name} failed${where ? ` in ${where}` : ""}${view.reason ? `: ${view.reason}` : ""}`;
  }
  return clip(run.id === maintenanceRun ? `${text} · set maintenance` : text, 220);
}

// Why the environment takes no new lane: "env-upgrade in verify", or undefined when it may.
export function heldText(stack: StackModel): string | undefined {
  if (recoveryUnproven(stack)) return RECOVERY_UNPROVEN;
  if (stack.deployable.state !== "no") return stack.resetsUnread ? RESETS_UNREAD : undefined;
  const run = stack.inflight;
  if (!run) return "maintenance mode";
  return `env-${run.run.kind} ${run.current ? `in ${run.current}` : "in flight"}`;
}
