// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PrFact, RolloutReadFork } from "../facts.js";
import { FAILED_CONCLUSIONS, latestChecks, prVerdict } from "./checks.js";
import { laneRoom } from "./lanes.js";
import { noiseRule } from "./noise.js";
import type { RolloutFork, RolloutModel } from "./rollout.js";
import { currentValidation } from "./rollout-stop.js";
import { firesBetween, toCrons } from "./schedule.js";
import { pastCovers } from "./settled.js";
import { carriesTemplateTarget, templatePosition } from "./template.js";
import { latestTemplateMerge } from "./verified.js";

export interface DeliveryTarget {
  service: string;
  repo: string;
}

export interface MergeTarget extends DeliveryTarget {
  number: number;
  headSha: string;
}

export type PhaseTarget = DeliveryTarget | MergeTarget;
export type PhaseLedgerEntry =
  | { state: "pending" | "sent" | "applied" | "failed" }
  | { state: "left-out"; reason?: PhaseRetirement }
  | { state: "unknown"; sentAt: string; url?: string };

export type SingleDelivery =
  | { state: "waiting" | "sent" | "applied" | "failed" }
  | Extract<PhaseLedgerEntry, { state: "unknown" }>;

export type PhaseStop = DeliveryTarget & {
  id: string;
  at: string;
  url?: string;
} & (
    | { code: "main-failed"; run: number }
    | { code: "pr-failed"; run: number; number: number; headSha: string }
    | { code: "step-limit"; step: PhaseStepLimit["step"]; number?: number; fact?: string }
    | { code: "send-unknown" }
    | { code: "local-refusal"; reason: string }
  );

export interface PhaseStepLimit extends DeliveryTarget {
  id: string;
  deadline: string;
  step: "sync" | "checks" | "main" | "read" | "reverted" | "binding";
  number?: number;
  url?: string;
  fact?: string;
}

export type PhaseWait = Omit<PhaseStepLimit, "deadline"> & { since?: string };

export type StartedRolloutPhase = {
  commit: { sha: string; at: string; label: string };
  state: "not-approved" | "active" | "paused" | "finished" | "ended" | "superseded";
  newer?: "finish-first";
  ledger: Readonly<Record<string, PhaseLedgerEntry | undefined>>;
  held?: readonly { service: string; stopId: string }[];
  stops?: readonly PhaseStop[];
  limits?: readonly PhaseStepLimit[];
} & (
  | { kind: "deliver"; targets: readonly DeliveryTarget[] }
  | { kind: "merge"; targets: readonly MergeTarget[] }
);

export interface PhasePlanInput {
  model: RolloutModel | undefined;
  phase: StartedRolloutPhase;
  now: Date;
  targetRead: boolean;
  environment: "free" | "held" | "not-read";
  otherRollout: false | { commit: string } | "not-read";
  singleDeliveries?: ReadonlyMap<string, SingleDelivery>;
  mergeAttempts?: readonly (MergeTarget & { covered: boolean; inBatch?: boolean })[];
  schedule: {
    crons: readonly string[] | undefined;
    currentReadAt?: string;
    read?: { at: string; forks: Readonly<Record<string, RolloutReadFork | undefined>> };
  };
}

type NotRead = {
  code: "not-read";
  fact: "target" | "fleet" | "schedule" | "environment" | "other-rollout" |
    "history" | "lanes" | "fork" | "ledger" | "prs" | "marker" | "checks" |
    "review" | "mergeability" | "auto-merge";
};

type PhaseGate =
  | NotRead
  | { code: "inactive" | "paused" | "environment" }
  | { code: "newer-commit"; sha: string }
  | { code: "stopped"; stops: readonly PhaseStop[] }
  | { code: "scheduled-sync"; at: string; forks: readonly string[] }
  | { code: "other-rollout"; commit: string };

export type PhaseRetirement =
  | { code: "other-commit"; marker: string }
  | { code: "new-head"; headSha: string }
  | { code: "held"; forks: readonly string[] }
  | { code: "closed" | "merged" | "on-commit" | "already-open" | "current" | "nothing-to-take" | "mirror" };

type ForkReason =
  | NotRead
  | PhaseRetirement
  | { code: "sent" | "applied" | "failed" | "left-out" | "unknown" }
  | { code: "order" | "first" | "batch"; forks: readonly string[] }
  | { code: "sync-active"; url?: string }
  | { code: "sync-not-read" | "lane-busy" | "room" }
  | { code: "needs-approval" | "approval-dismissed" | "changes-requested" | "auto-merge" | "draft" |
      "conflicts" | "behind" | "merge-blocked" | "checks-running" | "checks-failed" };

/** Why a fork's merge into main is not proved done, when it is not simply still going. */
export type MergeHold = "marker" | "history" | "main" | "reverted";

const HOLD_WORDS: Readonly<Record<MergeHold, string>> = Object.freeze({
  marker: "its template marker was not read",
  history: "its merge history was not read",
  main: "its CI on main was not read",
  reverted: "its template change was reverted",
});
const HOLD_READS: Readonly<Partial<Record<MergeHold, string>>> = Object.freeze({
  marker: "template marker",
  history: "merge history",
  main: "CI on main",
});

export type PhaseReason = PhaseGate | ForkReason;
export type RolloutWord = "not-started" | "delivering" | "reviews" | "merging" |
  "paused" | "stopped" | "held" | "done" | "ended" | "superseded";

export interface MissingRead {
  id: string;
  service: string;
  /** The one thing not read, when it is known. */
  what?: string;
  blocks: boolean;
}

export interface PhasePlan {
  send: PhaseTarget[];
  waiting: {
    target: PhaseTarget;
    reason: PhaseReason;
    retire?: PhaseRetirement;
    pr?: { number: number; url: string };
  }[];
  word: RolloutWord;
  gate?: PhaseGate;
  /** What stops the rollout, also when no phase is sending and the gate says only that. */
  stoppedBy?: Extract<PhaseGate, { code: "newer-commit" | "stopped" }>;
  stops: PhaseStop[];
  allStops: PhaseStop[];
  finished: boolean;
  singleFirst?: string;
  /** What the order still holds back, or not read when whether the change deploys is unproved. */
  order: "not-read" | {
    deploys: boolean;
    first?: string;
    cap: number | null;
    after: { service: string; after: string[] }[];
    outside: { service: string; after: string[] }[];
  };
  firstAlone?: string;
  firstPending?: string;
  mergeBatch: string[];
  /** Forks whose merge is not proved done and that hold the next send, and why. */
  holds: { service: string; why: MergeHold; words: string }[];
  /** Forks proved to have lost the commit to a revert. */
  reverted: string[];
  waits: PhaseWait[];
  /** Reads that failed or are missing, and whether the rollout can go no further until each succeeds. */
  missingReads: MissingRead[];
  waitsOn?: { service: string; stage: boolean }[];
  finishable: boolean;
  mainSettled: { service: string; how: "green" | "unvalidated" }[];
  /** Forks whose membership in this rollout is not read. */
  unread: string[];
  /** Those of them whose marker or open pull request still puts them in it. */
  kept: string[];
  counts: {
    taking: number;
    notRead: number;
    green: number;
    open: number;
    approved: number;
    toReview: number;
    merged: number;
    named: number;
    namedOpen: number;
    namedMerged: number;
  };
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RUNNING_CHECK: ReadonlySet<string> = new Set([
  "IN_PROGRESS",
  "QUEUED",
  "REQUESTED",
  "WAITING",
  "PENDING",
]);
const notRead = (fact: NotRead["fact"]): NotRead => ({ code: "not-read", fact });
const hasHead = (target: PhaseTarget | undefined): target is MergeTarget =>
  target !== undefined && "headSha" in target;
type Verdict = ReturnType<typeof prVerdict> | "not-read";

function checksOf(pr: PrFact): Verdict {
  if (pr.checksCut) return "not-read";
  const unstable = pr.mergeState === "UNSTABLE";
  const validation = unstable ? undefined : currentValidation(pr);
  const checks = unstable ? pr.checks.filter((c) => !noiseRule(pr, c)) : validation
    ? [...pr.checks.filter((c) => c.workflow !== "Validation"), ...validation.checks] : pr.checks;
  // The rollup does not prove which contexts are required; merge_pr binds that live.
  const jobs = latestChecks(checks).filter((c) => unstable || c.workflow);
  if (jobs.some((c) => (unstable && c.status === "UNKNOWN") || (c.status === "COMPLETED" &&
      !["SUCCESS", "SKIPPED", "NEUTRAL"].includes(c.conclusion ?? "") &&
      !FAILED_CONCLUSIONS.has(c.conclusion ?? "")))) return "not-read";
  const verdict = prVerdict({ ...pr, checks });
  return unstable && verdict !== "red" && jobs.some((c) => c.status !== "COMPLETED")
    ? "pending" : verdict;
}

/** What one read proves about a fork on a rollout's commit: the phase plans from it and the rollout's board draws it. */
export function forkFacts(
  fork: RolloutFork, model: RolloutModel, phase: Pick<StartedRolloutPhase, "commit">,
) {
  const data = fork.phaseEvidence;
  const template = {
    target: phase.commit,
    history: model.phaseEvidence?.history ?? [],
    ahead: model.phaseEvidence?.ahead,
  };
  const pos = templatePosition(template, data?.mainMarker);
  const on = carriesTemplateTarget(template, data?.mainMarker);
  const open = data?.prsRead || data?.repoRead ? data.pr : undefined;
  const pr = data?.prsRead ? open : undefined;
  const prPos = templatePosition(template, pr?.headMarker);
  const retargeted = model.target.sha !== phase.commit.sha;
  const markerIndex = open?.headMarker ? template.history.indexOf(open.headMarker) : -1;
  const markerRank = markerIndex >= 0 ? markerIndex : open?.headMarker
    ? template.ahead?.[open.headMarker] : undefined;
  // Commits past the phase's that no fork takes leave core's target alone; a PR built on one still carries it.
  const nextTarget = template.history.indexOf(model.target.sha);
  const newerPr = retargeted && markerRank !== undefined &&
    (nextTarget < 0 ? markerRank < template.history.indexOf(phase.commit.sha) : markerRank <= nextTarget);
  const offered = !newerPr && carriesTemplateTarget(template, open?.headMarker);
  const carries = !!pr && offered;
  const kept = on || offered;
  const checks = pr && checksOf(pr);
  const merge = data?.latestMerge;
  const since = Date.parse(phase.commit.at);
  const campaign = merge && Date.parse(merge.at) >= since ? merge : undefined;
  const latest = latestTemplateMerge(data?.past, since);
  // Once the target moved, the merge judged must be the one that brought this commit, or put main where it is.
  const brought = !on || !retargeted || (!!latest?.templateCommit &&
    [phase.commit.sha, data?.mainMarker].includes(latest.templateCommit));
  const historyRead = pastCovers(data?.past, since) && (campaign ? brought : !latest);
  // The board may have moved on. Read core's result on the actual merge, not its new target's row.
  const settlement = campaign && (
    model.target.sha === phase.commit.sha ? fork.settle ?? data?.latestSettlement : data?.latestSettlement
  );
  // What else of the fork was cut, or what its next sync will do, says nothing about a merge main carries.
  const landed = on && historyRead && !!campaign;
  const green = landed && settlement?.state === "settled";
  const prediction = retargeted ? undefined : data?.nextSync;
  const mirror = fork.skip === "mirror";
  // An open pull request on the commit puts a reverted fork back among those still to merge.
  const reverted = !mirror && pos !== undefined && !on && !offered && historyRead &&
    !!campaign && carriesTemplateTarget(template, latest?.templateCommit);
  const prsRead = data?.prsRead || (data?.openRead && !data.pr);
  const membershipRead = landed || reverted || (pos !== undefined && prsRead &&
    (!pr || prPos !== undefined) && historyRead && prediction !== "unknown" && prediction !== "stale");
  const member = mirror ? "out" :
    !membershipRead ? "not-read" :
    carries || (on && campaign) || reverted ? "in" :
    retargeted || prediction === "nothing" || (on && prediction === "stage")
      ? "out" : "in";
  const unread = member !== "out" && (member === "not-read" ||
    (campaign && (!settlement || settlement.state === "held")) ||
    (!landed && carries && (checks === "not-read" || checks === "none")));
  const taking = member !== "out";
  const hold: MergeHold | undefined = taking && reverted ? "reverted" :
    taking && pos === undefined ? "marker" :
    taking && !historyRead ? "history" :
    campaign && (!settlement || settlement.state === "held") ? "main" : undefined;
  return {
    fork, data, pos, on, pr, prPos, offered, carries, checks, campaign, historyRead, settlement,
    green, landed, prediction, member, unread, hold, kept, done: green && member === "in",
  } as const;
}

type Fork = ReturnType<typeof forkFacts>;

function validationResult(pr: PrFact) {
  if (pr.checksCut) return undefined;
  const validation = currentValidation(pr);
  if (!validation || validation.checks.some((c) => c.status !== "COMPLETED")) return undefined;
  const failed = validation.checks.find((c) => FAILED_CONCLUSIONS.has(c.conclusion ?? ""));
  return {
    run: validation.runId,
    failed,
    passed: !failed && validation.checks.some((c) => c.conclusion === "SUCCESS") &&
      validation.checks.every((c) => ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(c.conclusion ?? "")),
  };
}

function stopsOf(
  phase: StartedRolloutPhase,
  forks: readonly Fork[],
  named: ReadonlyMap<string, PhaseTarget>,
  now: number,
  singleFirst?: DeliveryTarget & { delivery: SingleDelivery },
): PhaseStop[] {
  const raised = new Map<string, PhaseStop>();
  const add = (stop: PhaseStop) => {
    const key = stop.code === "main-failed" ? `${stop.repo}:main:${stop.run}` :
      stop.code === "pr-failed" ? `${stop.repo}:pr:${stop.number}:${stop.headSha}:${stop.run}` : stop.id;
    const previous = raised.get(key);
    if (!previous) raised.set(key, stop);
    else if (Date.parse(stop.at) < Date.parse(previous.at)) raised.set(key, { ...previous, at: stop.at });
  };
  const byService = new Map(forks.map((f) => [f.fork.service, f]));
  for (const stop of phase.stops ?? []) {
    const fact = byService.get(stop.service);
    if (stop.code === "step-limit") continue;
    if (stop.code === "main-failed" && fact?.green) continue;
    if (stop.code === "pr-failed" && fact?.data?.prsRead) {
      const pr = fact.pr;
      if (!pr || (pr.number === stop.number && (pr.headSha !== stop.headSha ||
          pr.state === "CLOSED" || pr.state === "MERGED" || validationResult(pr)?.passed)) ||
          fact.data.past?.some((p) => p.number === stop.number && (p.closedAt || p.mergedAt)))
        continue;
    }
    if (stop.code === "send-unknown" && phase.ledger[stop.service] &&
        phase.ledger[stop.service]?.state !== "unknown") continue;
    add(stop);
  }
  for (const f of forks) {
    const { service, repo } = f.fork;
    if (f.campaign && f.settlement?.state === "red") {
      const { id: run, attempt, updatedAt: at, url } = f.settlement.run;
      const id = `${repo}:main:${run}${attempt > 1 ? `#${attempt}` : ""}`;
      const previous = raised.get(`${repo}:main:${run}`);
      if (!previous || phase.held?.some((h) => h.stopId === previous.id))
        raised.set(`${repo}:main:${run}`, { service, repo, id, code: "main-failed", at, run, url });
    }
    const target = named.get(service);
    const pr = f.pr;
    if (phase.state !== "active" && phase.state !== "paused") continue;
    if (!target || !pr || pr.state === "CLOSED" || pr.state === "MERGED" || (hasHead(target)
      ? target.number !== pr.number || target.headSha !== pr.headSha
      : !f.carries)) continue;
    const validation = validationResult(pr);
    if (validation?.failed) {
      const { run, failed } = validation;
      add({
        service, repo, id: `${repo}:pr:${pr.number}:${pr.headSha}:${run}`, code: "pr-failed",
        at: failed.completedAt ?? pr.updatedAt, run, url: failed.url ?? pr.url,
        number: pr.number, headSha: pr.headSha,
      });
    }
  }
  for (const { id, deadline, ...step } of phase.limits ?? []) {
    if (now >= Date.parse(deadline) && !phase.held?.some((h) => h.service === step.service))
      add({ ...step, id, code: "step-limit", at: deadline });
  }
  for (const { service, repo } of [...named.values(), ...(singleFirst ? [singleFirst] : [])]) {
    const entry = singleFirst?.service === service ? singleFirst.delivery : phase.ledger[service];
    if (entry?.state === "unknown" && now - Date.parse(entry.sentAt) >= 5 * MINUTE) {
      add({
        service, repo, id: `${repo}:unknown:${entry.sentAt}`, code: "send-unknown",
        at: new Date(Date.parse(entry.sentAt) + 5 * MINUTE).toISOString(), url: entry.url,
      });
    }
  }
  return [...raised.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
}

function scheduledGate(
  input: PhasePlanInput, targets: readonly PhaseTarget[], late: Set<string>, unreadRuns: Set<string>,
): PhaseGate | undefined {
  const { crons, read, currentReadAt } = input.schedule;
  if (crons === undefined) return notRead("schedule");
  if (crons.length === 0 || targets.length === 0) return undefined;
  const parsed = toCrons(crons);
  if (parsed.length !== crons.length) return notRead("schedule");
  const slot = (now: number) => firesBetween(parsed, now - 9 * DAY, now + 30 * MINUTE + 1).at(-1);
  const now = input.now.getTime();
  const at = slot(now);
  if (at === undefined) return notRead("schedule");
  const atIso = new Date(at).toISOString();
  const readAt = Date.parse(read?.at ?? "");
  const sameSlot = at <= readAt && readAt <= now && slot(readAt) === at;
  const waiting = targets.filter(({ repo }) => {
    const row = sameSlot ? read?.forks[repo] : undefined;
    if (!row || row.repo !== repo || row.slot !== atIso || row.readAt !== read?.at ||
        row.scheduledRun === "not read") {
      if (now >= at) unreadRuns.add(repo);
      return true;
    }
    if (row.scheduledRun === "ended" && row.checksEnded) return false;
    (read.at === currentReadAt ? late : unreadRuns).add(repo);
    return true;
  });
  return waiting.length ? {
    code: "scheduled-sync", at: atIso, forks: waiting.map((t) => t.service),
  } : undefined;
}

function orderOf(model: RolloutModel | undefined, names: readonly string[]) {
  const edges = new Map<string, Set<string>>();
  for (const { service, after } of model?.ordering ?? []) {
    const previous = edges.get(service) ?? new Set<string>();
    for (const before of after) previous.add(before);
    edges.set(service, previous);
  }
  return new Map(names.map((service) => {
    const seen = new Set<string>();
    const pending = [...edges.get(service) ?? []];
    for (const before of pending) {
      if (seen.has(before)) continue;
      seen.add(before);
      for (const next of edges.get(before) ?? []) pending.push(next);
    }
    return [service, [...seen]] as const;
  }));
}

interface Admission {
  reason?: PhaseReason;
  alive?: boolean;
  after?: readonly string[];
  reserve?: boolean;
  checkOrder?: boolean;
  retire?: PhaseRetirement;
}

function retire(reason: PhaseRetirement, alive = false): Admission {
  return { reason, retire: reason, alive };
}

function namedMergeSettled(f: Fork | undefined, target: MergeTarget): boolean {
  const mergedAt = f?.data?.past?.find((p) => p.number === target.number)?.mergedAt;
  const latest = f?.campaign;
  if (!f?.historyRead || !mergedAt || !latest || f.settlement?.state !== "settled") return false;
  return latest.number === target.number ||
    (f.settlement.how === "green" && Date.parse(latest.at) > Date.parse(mergedAt));
}

function awaitsReview(target: PhaseTarget | undefined, pr: PrFact | undefined) {
  return hasHead(target) && pr?.number === target.number && pr.headSha === target.headSha &&
    (pr.reviewDecision === "REVIEW_REQUIRED" || pr.reviewDecision === "CHANGES_REQUESTED");
}

function mergeHold(f: Fork, pr: PrFact): ForkReason | undefined {
  if (pr.reviewDecision === "CHANGES_REQUESTED") return { code: "changes-requested" };
  if (pr.reviewDecision === "REVIEW_REQUIRED") {
    return { code: pr.reviewers?.latest.some((r) => r.state === "DISMISSED")
      ? "approval-dismissed" : "needs-approval" };
  }
  if (f.data?.autoMerge === true) return { code: "auto-merge" };
  if (pr.draft) return { code: "draft" };
  if (pr.mergeState === "DIRTY") return { code: "conflicts" };
  if (pr.mergeState === "BEHIND") return { code: "behind" };
  if (f.checks === "red") return { code: "checks-failed" };
  if (f.checks === "pending") return { code: "checks-running" };
  if (pr.mergeState && !["CLEAN", "UNKNOWN", "UNSTABLE"].includes(pr.mergeState))
    return { code: "merge-blocked" };
  return undefined;
}

function localAdmission(
  target: PhaseTarget,
  f: Fork | undefined,
  phase: StartedRolloutPhase,
  heldBy: readonly string[],
  entry = phase.ledger[target.service],
): Admission {
  const watchingMain = !!f?.campaign && !f.green &&
    f.settlement?.state !== "red" && f.settlement?.state !== "settled";
  const watchingPr = !!f?.carries && f.checks !== "green" && f.checks !== "red";
  const watchingDelivery = !hasHead(target) && (watchingPr || f?.data?.sync !== "idle");
  if (heldBy.length) return retire({ code: "held", forks: heldBy });
  if (entry?.state === "left-out" && entry.reason) return retire(entry.reason,
    !f || !!f.unread || watchingMain || (entry.reason.code === "already-open" && watchingDelivery));
  if (entry && entry.state !== "pending") {
    const alive = entry.state === "unknown" || (phase.kind === "deliver" && entry.state === "sent") || (
      (entry.state === "sent" || entry.state === "applied") &&
      (!f || f.unread || (hasHead(target)
        ? !namedMergeSettled(f, target)
        : (!f.on && !f.carries) || (!f.green && watchingDelivery)))
    );
    return { reason: { code: entry.state }, alive };
  }
  if (!f || f.fork.repo !== target.repo) return { reason: notRead("fork"), alive: true };
  if (f.fork.skip === "mirror") return retire({ code: "mirror" });
  const { data, pr } = f;
  const past = data?.past?.find((p) => hasHead(target) && p.number === target.number);
  if (hasHead(target) && pr?.number === target.number && pr.headSha !== target.headSha)
    return retire({ code: "new-head", headSha: pr.headSha });
  if (pr && (!hasHead(target) || pr.number === target.number) && f.prPos !== undefined &&
      !f.carries && pr.headMarker) return retire({ code: "other-commit", marker: pr.headMarker });
  if ((past?.closedAt && !past.mergedAt) || (hasHead(target) && pr?.number === target.number && pr.state === "CLOSED"))
    return retire({ code: "closed" });
  if ((hasHead(target) && ((past?.mergedAt && pr?.number !== target.number) ||
      (pr?.number === target.number && pr.state === "MERGED"))) ||
      (!hasHead(target) && f.on && f.campaign))
    return retire({ code: "merged" }, !!f.unread || watchingMain || (!f.campaign && !f.green));
  if (!hasHead(target) && f.on && f.prediction === "stage" && f.member === "out")
    return retire({ code: "current" });
  if (f.on && data?.prsRead && (!hasHead(target) || (!f.carries && !pr) || f.green))
    return retire({ code: "on-commit" }, !!f.unread || watchingMain || watchingDelivery);
  if (!hasHead(target) && f.carries) return retire({ code: "already-open" }, !!f.unread || watchingDelivery);
  if (f.member === "out") return retire({ code: "nothing-to-take" });

  const knownHold = hasHead(target) && pr?.number === target.number ? mergeHold(f, pr) : undefined;
  const unread = !entry ? notRead("ledger") :
    !data?.prsRead || (hasHead(target) && pr?.number !== target.number) ? notRead("prs") :
    f.pos === undefined || (pr && f.prPos === undefined) ? notRead("marker") :
    f.fork.skip || f.prediction === "unknown" || f.prediction === "stale" ? notRead("fork") :
    pr && (f.checks === "not-read" || f.checks === "none") ? notRead("checks") :
    hasHead(target) && pr?.draftUnread ? notRead("prs") :
    hasHead(target) && !["APPROVED", "REVIEW_REQUIRED", "CHANGES_REQUESTED"].includes(pr?.reviewDecision ?? "")
      ? notRead("review") :
    hasHead(target) && data.autoMerge === undefined ? notRead("auto-merge") :
    hasHead(target) && (!pr?.mergeState || pr.mergeState === "UNKNOWN")
      ? notRead("mergeability") :
    !f.historyRead ? notRead("history") :
    f.unread ? notRead("fork") : undefined;
  if (!hasHead(target) && data?.sync !== "idle") {
    return { reason: unread ?? (data?.sync === "active"
      ? { code: "sync-active", url: data.syncUrl } : { code: "sync-not-read" }), alive: true, checkOrder: !unread };
  }
  if (unread) return {
    reason: unread,
    alive: !awaitsReview(target, pr),
    reserve: !knownHold,
  };
  return knownHold
    ? { reason: knownHold, alive: ["checks-running", "behind", "merge-blocked"].includes(knownHold.code), checkOrder: true }
    : { checkOrder: true };
}

/** Plans one read of a phase; the host owns the ledger, stop acknowledgements and phase transitions. */
export function planRolloutPhase(input: PhasePlanInput): PhasePlan {
  const { model, phase } = input;
  const named = new Map(phase.targets.map((t) => [t.service, t]));
  const facts = model?.forks.map((fork) => forkFacts(fork, model, phase)) ?? [];
  const byName = new Map(facts.map((f) => [f.fork.service, f]));
  const ordered = [...new Set([...byName.keys(), ...named.keys()])];
  const order = orderOf(model, ordered);
  const targets = ordered.flatMap((service) => {
    const target = named.get(service);
    return target ? [target] : [];
  });
  const held = new Set(phase.held?.map((h) => h.service));
  const heldBy = (service: string) => [service, ...order.get(service) ?? []].filter((f) => held.has(f));
  const ledger = (service: string) => phase.ledger[service]?.state;
  const members = facts.filter((f) => f.member === "in");
  const deploysRead = members.length === 0 ||
    facts.some(({ fork: { service, borrow }, member }) => held.has(service)
      ? (borrow.pr && borrow.proved.pr) || (borrow.merge && borrow.proved.merge)
      : member === "in" && (borrow.pr || borrow.merge || !borrow.proved.pr || !borrow.proved.merge));
  const unreadMember = facts.some((f) => f.member === "not-read" && !heldBy(f.fork.service).length);
  const deploys = deploysRead || unreadMember;
  const awaitingRead = !deploysRead && unreadMember;
  const deliveryOf = (service: string) =>
    phase.kind === "deliver" && !named.has(service) ? input.singleDeliveries?.get(service) : undefined;
  const firstFact = deploys ? facts.find(({ fork: { service, repo, skip }, member, on }) => {
    const delivery = deliveryOf(service);
    if (member === "out" && !(delivery && on && skip !== "mirror")) return false;
    return heldBy(service).every((before) => before === service && delivery?.state === "unknown" &&
      phase.held?.some((h) => h.stopId === `${repo}:unknown:${delivery.sentAt}`));
  }) : undefined;
  const firstService = firstFact?.fork.service;
  const firstDelivery = firstService && deliveryOf(firstService);
  const singleFirst = firstFact && firstDelivery
    ? { service: firstFact.fork.service, repo: firstFact.fork.repo, delivery: firstDelivery } : undefined;
  const first = firstService && !heldBy(firstService).length ? firstService :
    deploys ? facts.find((f) => f.member !== "out" && !heldBy(f.fork.service).length)?.fork.service : undefined;
  const unsettledMerges = (service: string, f: Fork | undefined, includeBatch: boolean) => {
    const attempts = input.mergeAttempts?.filter((attempt) => attempt.service === service) ?? [];
    if (attempts.length) return attempts.some((attempt) =>
      (includeBatch || !attempt.inBatch) && (!attempt.covered || !namedMergeSettled(f, attempt)));
    const target = named.get(service);
    return hasHead(target) && (ledger(service) === "sent" || ledger(service) === "applied") &&
      !namedMergeSettled(f, target);
  };
  const singleState = (service: string) => singleFirst?.service === service ? singleFirst.delivery.state : undefined;
  const sentDelivery = (service: string) => phase.kind === "deliver" && ledger(service) === "sent";
  const through = (service: string) => {
    const single = singleState(service);
    if (ledger(service) === "unknown" || sentDelivery(service) || (single && single !== "applied"))
      return false;
    const f = byName.get(service);
    if (!f || f.unread) return false;
    if (phase.kind === "merge" && unsettledMerges(service, f, true)) return false;
    if (f.member === "out" && (!f.campaign || model?.target.sha === phase.commit.sha)) return true;
    return phase.kind === "merge" ? f.green : f.on || (f.carries && f.checks === "green");
  };
  const open = members.filter((f) => f.carries);
  const merged = members.filter((f) => f.on && f.campaign && f.historyRead);
  const counts = {
    taking: members.length,
    notRead: facts.filter((f) => f.member === "not-read").length,
    green: members.filter((f) => f.green).length,
    open: facts.filter((f) => f.member !== "out" && f.offered).length,
    approved: open.filter((f) => f.pr?.reviewDecision === "APPROVED").length,
    toReview: open.filter((f) => ["REVIEW_REQUIRED", "CHANGES_REQUESTED"].includes(f.pr?.reviewDecision ?? "")).length,
    merged: merged.length,
    named: targets.length,
    namedOpen: open.filter((f) => named.has(f.fork.service)).length,
    namedMerged: merged.filter((f) => named.has(f.fork.service)).length,
  };
  const reached = model?.phaseEvidence?.history.includes(phase.commit.sha) === true;
  const missing = targets.some((t) => !heldBy(t.service).length &&
    byName.get(t.service)?.fork.repo !== t.repo);
  const read = !!model && input.targetRead && reached &&
    Number.isFinite(Date.parse(phase.commit.at)) && Number.isFinite(input.now.getTime());
  const done = read && !missing && counts.taking > 0 &&
    (!singleFirst || heldBy(singleFirst.service).length > 0 || through(singleFirst.service)) &&
    !targets.some(({ service }) => sentDelivery(service) && !heldBy(service).length) &&
    facts.every((f) => !f.unread && !unsettledMerges(f.fork.service, f, true) && ledger(f.fork.service) !== "unknown") &&
    counts.green === counts.taking;
  const allStops = stopsOf(phase, facts, named, input.now.getTime(), singleFirst);
  const failedMain = new Set(allStops.flatMap((stop) =>
    stop.code === "main-failed" ? [stop.service] : []));
  const acknowledged = (stop: PhaseStop) =>
    phase.held?.some((h) => h.service === stop.service && h.stopId === stop.id) === true;
  const stops = allStops.filter((stop) => !acknowledged(stop));
  const history = model?.phaseEvidence?.history ?? [];
  const moved = read && model.target.sha !== phase.commit.sha;
  const newer = moved && history.indexOf(model.target.sha) >= 0 &&
    history.indexOf(model.target.sha) < history.indexOf(phase.commit.sha)
    ? { code: "newer-commit" as const, sha: model.target.sha } : undefined;
  const load = model?.phaseEvidence?.laneLoad;
  const openPhase = phase.state === "active" || phase.state === "paused";
  const late = new Set<string>();
  const unreadRuns = new Set<string>();
  const scheduled = openPhase && !done
    ? scheduledGate(input, targets.filter(({ service }) => !heldBy(service).length), late, unreadRuns)
    : undefined;
  const stopGate: PhasePlan["stoppedBy"] = newer && (phase.newer !== "finish-first" || phase.kind === "deliver")
    ? newer : stops.length ? { code: "stopped" as const, stops } : undefined;
  const unreadFailure = targets.some((t) => {
    if (held.has(t.service)) return false;
    const f = byName.get(t.service);
    if (f?.landed) return false;
    if (!f?.data?.prsRead) {
      if (!f?.data?.openRead) return true;
      const { pr } = f.data;
      if (!pr) return false;
      // No stop is raised from a cut read, so only the target's own checks, proved not to have failed, let the others go on.
      return (hasHead(t) && (pr.number !== t.number || pr.headSha !== t.headSha)) ||
        !["green", "pending"].includes(checksOf(pr));
    }
    if (f.pr && (f.checks === "not-read" || f.checks === "none") &&
        (!hasHead(t) || (f.pr.number === t.number && f.pr.headSha === t.headSha)))
      return true;
    return !hasHead(t) && !!f.pr && f.prPos === undefined && !!validationResult(f.pr)?.failed;
  });
  const gate: PhaseGate | undefined =
    !openPhase || done ? { code: "inactive" } :
    stopGate ??
    (phase.state === "paused" ? { code: "paused" } :
      !read || (moved && !newer) ? notRead("target") :
      missing || named.size !== phase.targets.length ? notRead("fleet") :
      scheduled ??
        (deploys && input.environment !== "free"
          ? input.environment === "held" ? { code: "environment" } : notRead("environment")
          : input.otherRollout === "not-read" ? notRead("other-rollout")
          : input.otherRollout ? { code: "other-rollout", commit: input.otherRollout.commit }
          : targets.some((t) => !phase.ledger[t.service]) ? notRead("ledger")
          : unreadFailure ? notRead("checks")
          : !load || (deploys && model?.lanes.cap !== null && load.unread) ? notRead("lanes") : undefined));
  const running = new Set(load?.inflight.map((lane) => lane.service));
  for (const claim of load?.claims ?? []) running.add(claim.service);
  for (const f of facts) {
    if (f.data?.sync !== "idle" || f.settlement?.state === "held" || f.settlement?.state === "pending" ||
        (held.has(f.fork.service) && (!f.data?.prsRead || f.checks === "not-read" || f.checks === "pending")))
      running.add(f.fork.service);
  }
  const batch = new Set<string>();
  for (const f of facts) {
    const { service } = f.fork;
    const settlement = f.settlement;
    const press = f.data?.mergePress;
    const waitingForMerge = unsettledMerges(service, f, false);
    const unseenPress = !!press && !(f.campaign && Date.parse(f.campaign.at) >= Date.parse(press));
    const batchMerge = input.mergeAttempts?.some((attempt) =>
      attempt.service === service && attempt.inBatch && attempt.number === f.campaign?.number);
    if (unseenPress || (unsettledMerges(service, f, true) && settlement?.state !== "red") || ledger(service) === "unknown" ||
        singleState(service) === "sent" || singleState(service) === "unknown")
      running.add(service);
    if (!held.has(service) && (waitingForMerge || unseenPress || (phase.kind === "merge" && ledger(service) === "unknown") ||
        f.hold || (f.campaign && settlement?.state === "pending" && !batchMerge)))
      batch.add(service);
  }
  // Delivery repairs a revert, so one holds it only where a fork it will not deliver to comes first.
  const blocksDelivery = (service: string) => !["pending", "sent"].includes(ledger(service) ?? "") &&
    targets.some((t) => t.service !== service && ledger(t.service) === "pending" &&
      (first === service || order.get(t.service)?.includes(service)));
  const holds = facts.flatMap(({ fork: { service }, hold, settlement }) =>
    hold && batch.has(service) && (phase.kind === "merge" || hold !== "reverted" || blocksDelivery(service))
      ? [{ service, why: hold, words: hold === "main" && settlement?.state === "held" &&
          settlement.reason === "expected main run absent" ? "CI on main has not started" : HOLD_WORDS[hold] }]
      : []);
  const holdOf = (service: string) => holds.find((h) => h.service === service);
  const settling = phase.kind === "merge" ? [...batch] :
    holds.flatMap(({ service, why }) => why === "reverted" ? [] : [service]);
  if (phase.kind === "deliver") {
    for (const t of targets) if (ledger(t.service) === "sent" || ledger(t.service) === "unknown") {
      running.add(t.service);
    }
  }
  // A fork takes at most one lane, so one whose pull requests were cut is charged as if it had it.
  const unseen = load?.cut?.filter((service) => !running.has(service)) ?? [];
  for (const service of unseen) running.add(service);
  const busy = Math.max(load?.inflight.length ?? 0, model?.lanes.busy ?? 0);
  const additional = Math.max(0, running.size - (load?.inflight.length ?? 0) - (load?.claims?.length ?? 0));
  const free = !deploys || !load ? Infinity :
    laneRoom({ ...load, cap: model?.lanes.cap ?? null }) - (busy - load.inflight.length) - additional;
  let room = Math.max(0, free);
  const heldLanes = [...running].filter((service) => {
    const f = byName.get(service);
    return held.has(service) && (load?.inflight.some((lane) => lane.service === service) ||
      load?.claims?.some((claim) => claim.service === service) || ledger(service) === "unknown" ||
      sentDelivery(service) || singleState(service) === "unknown" || f?.data?.sync === "active" ||
      f?.settlement?.state === "pending" || f?.checks === "pending" ||
      (!f?.green && phase.held?.some((h) => h.service === service && h.stopId.includes(":main:"))));
  });
  const cap = model?.lanes.cap;
  const heldRoom = deploys && !!cap && heldLanes.length >= cap;
  const send: PhaseTarget[] = [];
  const decisions = new Map(targets.map((t) => [
    t.service, localAdmission(t, byName.get(t.service), phase, heldBy(t.service)),
  ]));
  const admission = new Map(targets.map((target): [string, Admission] => {
    const { service } = target;
    const local = decisions.get(service) ?? {};
    if (local.reason && !local.reserve && !local.checkOrder) return [service, local];
    if (gate) return [service, { reason: local.reason ?? gate, alive: true }];
    const blockers = (order.get(service) ?? []).filter((before) => !through(before));
    const canWait = !local.reason || local.alive;
    if (blockers.length) return [service, {
      reason: local.reserve ? local.reason : { code: "order", forks: blockers },
      alive: local.reserve && local.alive,
      after: canWait ? blockers : undefined,
    }];
    if (first && first !== service && !through(first))
      return [service, {
        reason: local.reserve ? local.reason : { code: "first", forks: [first] },
        alive: (local.reserve && local.alive) || (canWait && awaitingRead),
        after: canWait ? [first] : undefined,
      }];
    if (local.reason && !local.reserve) return [service, local];
    if (settling.length)
      return [service, { reason: local.reason ?? { code: "batch", forks: settling }, alive: true }];
    if (running.has(service)) return [service, { reason: local.reason ?? { code: "lane-busy" }, alive: true }];
    if (room <= 0) return [service, !local.reason && heldRoom
      ? { reason: { code: "held", forks: heldLanes } }
      : { reason: local.reason ?? { code: "room" }, alive: true }];
    room--;
    if (local.reserve) return [service, local];
    send.push(target);
    return [service, { alive: true }];
  }));
  const alive = new Set([...admission].filter(([, a]) => a.alive).map(([service]) => service));
  const watching = (service: string) => {
    if (heldBy(service).length) return false;
    const single = singleState(service);
    if (single) return single !== "failed" && !through(service);
    if (holdOf(service)?.why === "reverted") return true;
    const f = byName.get(service);
    if (!f || f.unread) return !awaitsReview(named.get(service), f?.pr);
    return !named.has(service) && (batch.has(service) ||
      (phase.kind === "deliver" && (f.data?.sync !== "idle" || f.checks === "pending")));
  };
  // Least fixed point: waiting solely on a cycle is not work that can advance.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [service, a] of admission) {
      if (!alive.has(service) && a.after?.length && a.after.every((before) =>
        alive.has(before) || watching(before))) {
        alive.add(service);
        changed = true;
      }
    }
  }
  const laneBlocked = new Set([...admission].filter(([, a]) =>
    a.reason?.code === "held" && !a.retire).map(([service]) => service));
  for (const service of laneBlocked) {
    for (const [next, a] of admission) {
      if (!alive.has(next) && a.after?.includes(service) &&
          a.after.every((before) => laneBlocked.has(before))) laneBlocked.add(next);
    }
  }
  const externalMergePending = phase.kind === "merge" && (input.mergeAttempts ?? []).some(
    ({ service }) => batch.has(service),
  );
  const watchingUnread = facts.some((f) =>
    f.unread && !heldBy(f.fork.service).length && !awaitsReview(named.get(f.fork.service), f.pr));
  const finished = phase.state === "finished" ||
    (openPhase && (done || (!stopGate && gate?.code !== "not-read" && alive.size === 0 &&
      !externalMergePending && !watchingUnread &&
      (!singleFirst || !watching(singleFirst.service)))));
  const blockedByHeld = (heldRoom || facts.some((f) =>
    held.has(f.fork.service) && !f.green)) &&
    facts.every(({ fork: { service }, member, green }) => member === "out" || green ||
      heldBy(service).length > 0 || laneBlocked.has(service) ||
      admission.get(service)?.retire?.code === "held");
  const waiting = targets.flatMap((target) => {
    const decision = admission.get(target.service);
    const pr = byName.get(target.service)?.pr;
    const laneHold = finished && blockedByHeld && laneBlocked.has(target.service)
      ? { code: "held" as const, forks: heldLanes } : undefined;
    return decision?.reason ? [{
      target, reason: laneHold ?? decision.reason,
      ...(laneHold || decision.retire ? { retire: laneHold ?? decision.retire } : {}),
      ...(pr ? { pr: { number: pr.number, url: pr.url } } : {}),
    }] : [];
  });
  const finishableTargets = phase.kind === "merge" && openPhase ? targets.filter((t) => {
    const f = byName.get(t.service);
    const decision = decisions.get(t.service);
    return hasHead(t) && ledger(t.service) === "pending" && !decision?.retire &&
      f?.carries && f.pr?.number === t.number && f.pr.headSha === t.headSha &&
      f.pr.reviewDecision === "APPROVED" && !f.pr.draft && f.data?.autoMerge === false &&
      f.checks !== "red" && f.pr.mergeState !== "DIRTY";
  }) : [];
  const canSettle = (service: string) => through(service) ||
    (!heldBy(service).length && !stops.some((stop) => stop.service === service) &&
      (ledger(service) === "sent" || ledger(service) === "applied" ||
        (byName.get(service)?.on && byName.get(service)?.historyRead && byName.get(service)?.settlement?.state === "pending")));
  const finishable = finishableTargets.some(({ service }) =>
    (!first || first === service || canSettle(first)) &&
    (order.get(service) ?? []).every((before) => before !== service && canSettle(before)));
  const showNewer = newer && !stopGate && finished && (phase.newer || !done) ? newer : undefined;
  const word: RolloutWord =
    phase.state === "ended" || phase.state === "superseded" ? phase.state :
    done && !showNewer ? "done" :
    phase.state === "not-approved" ? "not-started" :
    stopGate || showNewer ? "stopped" :
    phase.state === "paused" ? "paused" :
    openPhase && !finished ? phase.kind === "merge" ? "merging" : "delivering" :
    blockedByHeld ? "held" : "reviews";
  const provedDeploys = facts.some(({ fork: { service, borrow }, member }) =>
    (held.has(service) || member === "in") &&
    ((borrow.pr && borrow.proved.pr) || (borrow.merge && borrow.proved.merge)));
  const holding = (service: string) => {
    const blockers = (order.get(service) ?? []).filter((before) => !through(before));
    if (first && first !== service && !through(first) && !named.has(first)) blockers.push(first);
    return [...new Set(blockers)];
  };
  const edges = targets.flatMap(({ service }) => {
    if (heldBy(service).length || through(service)) return [];
    const blockers = holding(service);
    const reaches = (from: string, to: string) => order.get(from)?.includes(to) === true;
    const direct = blockers.filter((b) => b === service ? blockers.length === 1 : !blockers.some((c) =>
      c !== b && c !== service && reaches(c, b) && !reaches(b, c)));
    return direct.length ? [{ service, direct }] : [];
  });
  const applies: PhasePlan["order"] = deploys && !provedDeploys ? "not-read" : {
    deploys,
    ...(first && named.has(first) && !through(first) ? { first } : {}),
    cap: deploys ? model?.lanes.cap ?? null : null,
    after: edges.flatMap(({ service, direct }) => {
      const after = direct.filter((b) => named.has(b));
      return after.length ? [{ service, after }] : [];
    }),
    outside: edges.flatMap(({ service, direct }) => {
      const after = direct.filter((b) => !named.has(b));
      return after.length ? [{ service, after }] : [];
    }),
  };
  const mainSettled = facts.flatMap((f) =>
    f.green && f.settlement?.state === "settled" && !unsettledMerges(f.fork.service, f, true)
      ? [{ service: f.fork.service, how: f.settlement.how }] : []);
  const waits: PhaseWait[] = [];
  const observe = (target: DeliveryTarget, step: PhaseWait["step"], key: string,
    details: Omit<PhaseWait, keyof DeliveryTarget | "id" | "step"> = {}) => {
    waits.push({ service: target.service, repo: target.repo, step, id: `${target.repo}:${step}:${key}`, ...details });
  };
  const shortOf = free <= 0 && free + unseen.length > 0 &&
    [...admission.values()].some(({ reason }) => reason?.code === "room") ? unseen : [];
  for (const f of facts) {
    const { fork, data, pr, campaign, settlement } = f;
    if (fork.skip === "mirror" || held.has(fork.service)) continue;
    const target = named.get(fork.service);
    const reason = decisions.get(fork.service)?.reason;
    const hold = holdOf(fork.service);
    if (hold?.why === "reverted") observe(fork, "reverted", "main");
    else if (hold || shortOf.includes(fork.service) ||
        ((f.unread || reason?.code === "not-read" || reason?.code === "sync-not-read") &&
          !awaitsReview(target, pr)))
      observe(fork, "read", "fork", {
        fact: hold ? `${hold.words.replace(/^i/u, "I")}.` : "The fork could not be read.",
      });
    if (data?.sync === "active")
      observe(fork, "sync", data.syncUrl ?? "active", { url: data.syncUrl });
    if (f.carries && pr && f.checks === "pending") {
      const validation = currentValidation(pr);
      observe(fork, "checks", `${pr.headSha}:${validation?.runId ?? "pending"}`, {
        number: pr.number,
        since: validation?.checks.map((check) => check.startedAt).filter(
          (at): at is string => !!at).sort()[0],
      });
    }
    if (target && (reason?.code === "behind" || reason?.code === "merge-blocked"))
      observe(target, "binding", "plan", {
        fact: reason.code === "behind" ? "GitHub shows the pull request behind main." : "GitHub still blocks the merge.",
      });
    if (campaign && settlement?.state === "pending" && !failedMain.has(fork.service)) {
      const rerun = settlement.run && settlement.run.attempt > 1 ? settlement.run : undefined;
      observe(fork, "main", rerun ? `${rerun.id}#${rerun.attempt}` :
        hasHead(target) && campaign.number === target.number ? target.headSha :
          campaign.sha ?? String(campaign.number), {
        since: rerun ? undefined : settlement.run?.createdAt ?? campaign.at,
        url: settlement.run?.url,
        fact: settlement.why === "awaiting" ? "CI on main has not started." : undefined,
      });
    }
  }
  for (const t of targets) {
    if (held.has(t.service)) continue;
    if (!byName.has(t.service))
      observe(t, "read", "fork", { fact: "The fork could not be read." });
    if (hasHead(t) && !failedMain.has(t.service) && unsettledMerges(t.service, byName.get(t.service), true) &&
        !waits.some((wait) => wait.service === t.service && wait.step === "main") &&
        (ledger(t.service) === "sent" || ledger(t.service) === "applied"))
      observe(t, "main", t.headSha, { fact: "CI on main for the merge was not read." });
  }
  if (scheduled?.code === "scheduled-sync" && +input.now >= Date.parse(scheduled.at)) {
    for (const service of scheduled.forks) {
      const target = named.get(service);
      if (target && late.has(target.repo))
        observe(target, "sync", `scheduled:${scheduled.at}`, {
          since: scheduled.at,
          fact: "The scheduled run and its pull request checks were not read as ended.",
        });
    }
  }
  const unreadBy = new Map<string, string | undefined>();
  for (const { service, step } of waits) {
    const settlement = byName.get(service)?.settlement;
    if (step !== "read" ||
        (settlement?.state === "held" && settlement.reason === "expected main run absent")) continue;
    const hold = holdOf(service)?.why;
    unreadBy.set(service, hold && HOLD_READS[hold]);
  }
  for (const { service } of targets)
    if (sentDelivery(service) && !held.has(service) && byName.get(service)?.data?.sync === "not-read" &&
        !unreadBy.has(service)) unreadBy.set(service, "Sync Template run");
  const moving = waits.some(({ service }) => !unreadBy.has(service)) ||
    [...batch, ...targets.flatMap(({ service }) => sentDelivery(service) && !held.has(service) ? [service] : [])]
      .some((service) => !unreadBy.has(service)) ||
    (!!singleFirst && !unreadBy.has(singleFirst.service) && watching(singleFirst.service)) ||
    waiting.some(({ target, reason }) => !unreadBy.has(target.service) &&
      (reason.code === "lane-busy" || (reason.code === "room" && !shortOf.length)));
  const missingReads: MissingRead[] = [
    ...[...unreadBy].map(([service, what]) => ({
      id: `${service}:read`, service, ...(what ? { what } : {}),
      blocks: !gate && !finished && !send.length && (!moving || !!holdOf(service) ||
        shortOf.includes(service) || waiting.some(({ reason }) =>
        "forks" in reason && reason.forks.includes(service))),
    })),
    ...targets.filter(({ repo }) => unreadRuns.has(repo)).map(({ service }) => ({
      id: `${service}:scheduled`, service, what: "scheduled sync run",
      blocks: gate?.code === "scheduled-sync",
    })),
  ];
  const displayWaits = phase.kind === "deliver" ? new Set(targets.flatMap((target) => {
    const decision = decisions.get(target.service);
    return decision?.reason && decision.alive && !held.has(target.service) ? [target.service] : [];
  })) : undefined;
  if (displayWaits) for (const wait of waits)
    if (named.has(wait.service) || wait.service === singleFirst?.service)
      displayWaits.add(wait.service);
  if (displayWaits) for (const { service } of holds) displayWaits.add(service);
  if (displayWaits && singleFirst && watching(singleFirst.service)) {
    displayWaits.add(singleFirst.service);
  }
  const staged = new Set(facts.flatMap((f) => {
    const { fork, data, pr } = f;
    if (data?.sync === "active") return [fork.service];
    return f.carries && pr && (pr.state ?? "OPEN") === "OPEN" && f.checks === "pending" &&
        latestChecks(pr.checks).some((check) => check.workflow && RUNNING_CHECK.has(check.status))
      ? [fork.service]
      : [];
  }));
  return {
    send, waiting, word, gate: showNewer ?? gate, stops, allStops, missingReads,
    ...(stopGate ? { stoppedBy: stopGate } : {}),
    finished: finished && !showNewer, order: applies, counts, mainSettled, waits, finishable,
    unread: facts.flatMap((f) => f.member === "not-read" ? [f.fork.service] : []),
    kept: facts.flatMap((f) => f.member === "not-read" && f.kept ? [f.fork.service] : []),
    mergeBatch: phase.kind === "merge" ? [...batch] : [],
    holds,
    reverted: facts.flatMap((f) => f.hold === "reverted" ? [f.fork.service] : []),
    ...(displayWaits ? {
      waitsOn: [...displayWaits].map((service) => ({ service, stage: staged.has(service) })),
    } : {}),
    ...(first && !through(first) ? { firstPending: first } : {}),
    ...(first && !through(first) && send[0]?.service === first ? { firstAlone: first } : {}),
    ...(singleFirst ? { singleFirst: singleFirst.service } : {}),
  };
}
