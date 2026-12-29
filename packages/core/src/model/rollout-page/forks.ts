// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutBarState, RolloutBinding, RolloutVerb } from "@spi-code/contracts";
import type { CoreContext } from "../../context.js";
import type { ReadRecord } from "../../evidence/index.js";
import type {
  Facts, PrFact, RepoFact, RolloutPageFacts, RolloutPageFork, RolloutPull, RolloutRun, RunFact,
} from "../../facts.js";
import type { SweepReads } from "../../sweep/index.js";
import { type ForkBorrow, predicted } from "../borrow.js";
import { FAILED_CONCLUSIONS, failedChecks, pendingChecks } from "../checks.js";
import { buildModel, type Model } from "../index.js";
import { noiseRule } from "../noise.js";
import { forkFacts } from "../phase-plan.js";
import type { RolloutFork, RolloutModel } from "../rollout.js";
import { carriesTemplateTarget, type EffectiveTemplateTarget, templatePosition, type TemplateRow } from "../template.js";
import { assessed, isTemplateProofCandidate, templateProofKey } from "../template-proof.js";
import { latestTemplateMerge } from "../verified.js";
import type { RolloutHeld, RolloutSend } from "./index.js";

export const MINUTE = 60_000;
/** How long a send, a push, a merge or a green sync has before its absence says something is wrong. */
export const SHOWS_MS = 10 * MINUTE;
const READ_MS = 12 * MINUTE;
/** GitHub's clock against this one. */
const SKEW_MS = MINUTE;
const SLOW_MS = 60 * MINUTE;

export type Step = "sync" | "checks" | "main";

export interface Judged {
  state: RolloutBarState;
  /** The one verb GitHub would take now, with what it was read from. */
  can?: { verb: Exclude<RolloutVerb, "open">; again?: true; on?: RolloutBinding };
  link?: { label: string; url: string };
  why?: string;
  step?: Step;
  run?: RunFact;
  /** When the step now running began, or the thing waited for was due from. */
  since?: string;
  sent?: RolloutSend;
}

export interface PageFork extends Judged {
  service: string;
  repo: string;
  fact?: RepoFact;
  row?: RolloutPageFork;
  pull?: RolloutPull;
  pr?: PrFact;
  borrow: ForkBorrow;
  /** Checks have passed on the commit, here or on main. */
  passed: boolean;
  /** A merge GitHub shows with no main CI yet. */
  unstarted: boolean;
  settledAt?: string;
  slow: boolean;
  /** The forks in trouble it comes after. */
  waitsFor: string[];
  unreadSince?: string;
}

export interface Projection {
  context: CoreContext;
  facts: Facts;
  reads: SweepReads;
  model: Model;
  rollout?: RolloutModel;
  target?: { sha: string; at: string };
  page?: RolloutPageFacts;
  forks: PageFork[];
}

const upper = (text: string | undefined) => (text ?? "").toUpperCase();
export const failedRun = (run: RunFact) => run.status === "completed" && FAILED_CONCLUSIONS.has(upper(run.conclusion));
const time = (at: string | undefined) => Date.parse(at ?? "");
const newest = <T extends { createdAt: string }>(runs: readonly T[]): T | undefined =>
  [...runs].sort((a, b) => time(b.createdAt) - time(a.createdAt))[0];
export const startOf = (run: RolloutRun) => run.startedAt ?? run.createdAt;
const lately = (at: string | undefined, now: Date) => {
  const age = now.getTime() - time(at);
  return age >= -SKEW_MS && age <= READ_MS;
};
export const isMain = (run: RunFact) => run.event === "push" && run.branch === "main";

/** The same facts judged by the page's own rule: a read counts until it is 12 minutes old, whatever failed since. */
function asRead(facts: Facts, reads: SweepReads, now: Date): { facts: Facts; reads: SweepReads } {
  const at = now.toISOString();
  const good = (record: ReadRecord): ReadRecord => {
    const { failure, retainedFrom, ...rest } = record;
    return failure !== undefined && lately(retainedFrom, now) ? { ...rest, observedAt: at } : record;
  };
  const github = facts.github.data;
  const listRead = (repo: string) => {
    const read = github?.lists?.[repo]?.pullRequests.read;
    return read?.failure === undefined && lately(read?.observedAt, now);
  };
  const area = <K extends "github" | "runs" | "template" | "fleet">(name: K): Facts[K] => {
    const { error, ...rest } = facts[name];
    return error !== undefined && lately(rest.at, now) ? rest as Facts[K] : facts[name];
  };
  const page = facts.rolloutPage;
  const runs = area("runs");
  const rows = Object.entries(page?.forks ?? {}).filter(([, row]) => lately(row.readAt, now));
  const newestFirst = (fresh: readonly RunFact[], held: readonly RunFact[]) =>
    [...new Map([...held, ...fresh].map((run) => [run.id, run])).values()]
      .sort((a, b) => time(b.createdAt) - time(a.createdAt));
  return {
    facts: {
      ...facts,
      fleet: area("fleet"),
      template: area("template"),
      github: {
        ...area("github"),
        ...(github ? { data: { ...github, lists: Object.fromEntries(Object.entries(github.lists ?? {}).map(([repo, lists]) => {
          const fresh = <T extends { read: ReadRecord }>(list: T): T => {
            const read = good(list.read);
            return read.failure === undefined && lately(read.observedAt, now)
              ? { ...list, read: { ...read, observedAt: at } } : list;
          };
          return [repo, { ...lists, pullRequests: fresh(lists.pullRequests), pastPrs: fresh(lists.pastPrs) }];
        })) } } : {}),
      },
      runs: runs.data ? { ...runs, data: { ...runs.data, ...Object.fromEntries(rows.flatMap(([repo, row]) => {
        const held = runs.data?.[repo];
        return held ? [[repo, {
          ...held,
          template: newestFirst(row.sync, held.template),
          main: newestFirst(row.validation.filter(isMain), held.main),
        }]] : [];
      })) } } : runs,
      rolloutRead: {
        at, templateMain: facts.rolloutRead?.templateMain ?? null,
        forks: Object.fromEntries(rows.map(([repo]) => [repo, {
          repo, slot: null, readAt: at, scheduledRun: "not read" as const, checksEnded: false,
        }])),
      },
    },
    reads: Object.fromEntries(Object.entries(reads).map(([name, records]) => [name, records?.map((record) =>
      name === "github" && record.source === "github" && record.failure !== undefined && listRead(record.object)
        ? good({ ...record, retainedFrom: at }) : good(record))])) as SweepReads,
  };
}

/** Whether a read begun after the send shows what it did, or that the fork has moved on from it. */
export function sendSettled(send: RolloutSend, page: RolloutPageFacts | undefined): boolean {
  if (page && page.target !== send.target) return true;
  const row = page?.forks[send.repo];
  const at = time(send.at);
  if (!row || time(row.readAt) <= at) return false;
  const since = (runs: readonly RunFact[]) => runs.some((run) => time(run.createdAt) >= at - SKEW_MS);
  if (send.verb === "send") return since(row.sync);
  const pull = row.pulls.find(({ headSha }) => headSha === send.head);
  if (send.verb === "merge") return pull?.state !== "OPEN";
  const run = [...row.sync, ...row.validation].find(({ id }) => id === send.run?.id);
  return (!!run && run.attempt > (send.run?.attempt ?? 0)) ||
    (send.head !== undefined && pull?.state !== "OPEN") ||
    (run ? since((row.sync.includes(run) ? row.sync : row.validation).filter((other) =>
      other.id !== run.id && other.branch === run.branch)) : false);
}

type Core = ReturnType<typeof forkFacts>;

/** Why a fork's own bar cannot be proved, or what it is: the table in the design, read from the top. */
function judge(input: {
  f: Core; repo: string; fact: RepoFact | undefined; row: RolloutPageFork | undefined;
  pull: RolloutPull | undefined; pr: PrFact | undefined; template: TemplateRow | undefined;
  effective: EffectiveTemplateTarget; facts: Facts; reads: SweepReads; now: Date;
}): Judged {
  const { f, repo, fact, row, pull, pr, template, effective, facts, reads, now } = input;
  const unread = (why: string): Judged => ({ state: "not-read", why });
  const old = (at: string | undefined) => now.getTime() - time(at) >= SHOWS_MS;
  if (!row || !fact) return unread("GitHub");
  if (!lately(row.readAt, now)) return unread("GitHub");
  if (f.data?.repoRead !== true) return unread("GitHub");
  if (f.pos === undefined) return unread("Template marker");
  if (!f.historyRead) return unread("Merge history");
  const carries = (marker: string | undefined) => carriesTemplateTarget(effective, marker);

  if (!f.on) {
    const gone = row.pulls.filter((p) => p.state !== "OPEN" && p.base === "main");
    if (gone.some((p) => templatePosition(effective, p.marker) === undefined)) return unread("Closed pull request");
    const out = gone.filter((p) => carries(p.marker));
    if (out.length > 0) {
      if (out.some((p) => p.mergedAt) && row.main !== fact.head?.sha) return unread("main");
      const at = Math.max(...out.map((p) => p.mergedAt ? time(row.marked?.at) : time(p.closedAt)));
      const back = row.pulls.some((p) => p.state === "OPEN" && carries(p.marker) && p.reviews.some((review) =>
        review.state === "APPROVED" && review.headSha === p.headSha && time(review.at) > at));
      if (!back) return {
        state: "taken-out", since: new Date(at).toISOString(),
        ...(pull ? { link: { label: "Open PR ↗", url: pull.url } } : {}),
      };
    }
  }

  if (f.on) {
    const settle = f.settlement;
    if (!f.campaign || !settle) return unread("main CI");
    const step = "main" as const;
    if (settle.state === "settled") return { state: "done" };
    if (settle.state === "pending")
      return { state: "merging", step, since: settle.run ? startOf(settle.run) : f.campaign.at, ...(settle.run ? { run: settle.run } : {}) };
    if (settle.state === "red") {
      const { run } = settle;
      const later = row.validation.find((other) => isMain(other) && other.status !== "completed" && time(other.createdAt) > time(run.createdAt));
      if (settle.newerMainRunning || later) return { state: "merging", step, run: later ?? run, since: startOf(later ?? run) };
      return {
        state: "failed", step, run,
        ...(run.sha === fact.head?.sha
          ? { can: { verb: "rerun" as const, on: { run: { id: run.id, attempt: run.attempt } } } }
          : { link: { label: "Open run ↗", url: run.url } }),
      };
    }
    return settle.reason === "expected main run absent"
      ? { state: "stuck", step, why: "main CI run", since: f.campaign.at,
          link: { label: "Open Actions ↗", url: `${fact.url}/actions/workflows/validate.yml` } }
      : unread("main CI");
  }

  const sync = newest(row.sync);
  const syncing = row.sync.find((run) => run.status !== "completed");
  if (row.pulls.some((p) => p.state === "OPEN" && p.base === "main" && templatePosition(effective, p.marker) === undefined))
    return unread("Pull request's template");
  if (pull) {
    const open = { label: "Open PR ↗", url: pull.url };
    const again = { verb: "send" as const, again: true as const, on: { head: pull.headSha } };
    if (syncing) return { state: "checking", step: "sync", run: syncing, since: startOf(syncing) };
    if (!pr || pr.headSha !== pull.headSha || pr.checksCut) return unread("Checks");
    const runs = row.validation.filter((run) => run.sha === pull.headSha && !isMain(run));
    const going = runs.find((run) => run.status !== "completed");
    if (going || pendingChecks(pr).length > 0)
      return { state: "checking", step: "checks", ...(going ? { run: going, since: startOf(going) } : { since: pull.headAt }) };
    if (runs.length === 0 && pr.checks.length === 0) return old(pull.headAt)
      ? { state: "stuck", step: "checks", why: "Checks", since: pull.headAt, can: again }
      : { state: "checking", step: "checks", since: pull.headAt };
    const lanes = [...new Set(runs.map((run) => run.event))].map((event) => newest(runs.filter((run) => run.event === event)));
    const red = lanes.find((run) => run && failedRun(run));
    if (red) return {
      state: "failed", step: "checks", run: red,
      can: { verb: "rerun", on: { head: pull.headSha, run: { id: red.id, attempt: red.attempt } } },
    };

    const proof = facts.template.data?.proofs?.[templateProofKey(repo, pull.number)];
    const blocked = (why: string, press: Partial<Judged> = { link: open }): Judged => ({ state: "blocked", why, ...press });
    const approval = pull.reviews.some((review) => review.state === "APPROVED" && review.headSha === pull.headSha);
    const approved = approval && pull.decision === "APPROVED";
    if (pull.mergeState === "DIRTY") return blocked("Conflict", { can: again });
    if (pull.mergeState === "BEHIND" || (row.main === fact.head?.sha && proof?.headSha === pull.headSha &&
      (proof.baseSha !== row.main || (proof.mergeBaseSha ?? row.main) !== row.main)))
      return blocked("Behind main", { can: again });
    if (pull.draft) return blocked("Draft");
    if (pull.decision === "CHANGES_REQUESTED") return blocked("Changes requested");
    if (pull.openThreads > 0) return blocked("Open conversation");
    if (pull.autoMerge) return blocked("Auto-merge is on");
    const other = failedChecks(pr)[0];
    if (other) return blocked(other.name);
    if (pull.mergeState === "UNKNOWN" && old(pull.unknownSince)) return blocked("GitHub cannot say if it merges");
    if (!template || !proof || proof.headSha !== pull.headSha) return unread("Pull request proof");
    const { gates, reasons } = assessed({ ...template, pr }, proof, reads, false);
    if (gates.some((gate) => gate === "not read" || gate === "rules not read" || gate === "checks not read"))
      return unread("Pull request proof");
    const itself = gates.find((gate) => gate !== "stale" && gate !== "review not read" && gate !== "auto-merge on");
    if (itself) return blocked(sentence(reasons[itself] ?? itself));
    if (approval && !approved) return blocked("Needs a code owner");
    if (approved && pull.mergeState === "BLOCKED") return blocked("GitHub still blocks it");
    if (approved) return { state: "approved", can: { verb: "merge", on: { head: pull.headSha } } };
    if (!pull.exact || pull.exact.base !== row.main) return unread("Changed files");
    if (pull.exact.differs.length > 0) return { state: "different", link: open };
    return { state: "to-approve", can: { verb: "approve", on: { head: pull.headSha } } };
  }

  if (syncing) return { state: "checking", step: "sync", run: syncing, since: startOf(syncing) };
  if (!sync) return { state: "unsent", can: { verb: "send" } };
  const again = { verb: "send" as const, again: true as const, on: { run: { id: sync.id, attempt: sync.attempt } } };
  if (failedRun(sync)) return { state: "failed", step: "sync", run: sync, can: again };
  return old(sync.updatedAt)
    ? { state: "stuck", step: "sync", why: "Pull request", since: sync.updatedAt, can: again }
    : { state: "checking", step: "sync", since: sync.updatedAt };
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A send GitHub does not show yet stands before everything but an unread fork. */
function withSend(own: Judged, send: RolloutSend | undefined, row: RolloutPageFork | undefined, now: Date): Judged {
  if (!send || own.state === "not-read") return own;
  const main = send.verb === "merge" || row?.validation.some((run) => run.id === send.run?.id && isMain(run));
  if (send.refused === undefined && now.getTime() - time(send.at) < SHOWS_MS)
    return { state: main ? "merging" : "checking", step: main ? "main" : send.verb === "send" ? "sync" : "checks", since: send.at, sent: send };
  return {
    state: "stuck", since: send.at, sent: send,
    why: send.verb === "merge" ? "Merge" : send.verb === "send" ? "Sync run" : "Re-run",
    ...(own.can?.verb === send.verb ? { can: { ...own.can, again: true } } : own.link ? { link: own.link } : {}),
  };
}

/** Whether a fork takes the commit at all, proved by what it holds when only the forecast is out of date. */
function membership(f: Core, model: Model, facts: Facts, reads: SweepReads, fact: RepoFact | undefined, row: RolloutPageFork | undefined, carried: boolean) {
  if (f.member !== "not-read") return f.member;
  if (carried || row?.sync.some((run) => run.event !== "schedule") || f.prediction !== "stale" || !facts.template.data) return "in";
  const line = model.template.rows.find(({ repo }) => repo === f.fork.repo);
  const files = line && predicted(line, facts.template.data, model.template.head?.sha, fact?.head?.sha, reads.template);
  return files?.length === 0 ? "out" : "in";
}

function inOrder(forks: PageFork[], context: CoreContext): PageFork[] {
  const out: PageFork[] = [];
  const waiting = [...forks];
  while (waiting.length > 0) {
    const at = waiting.findIndex((fork) => !after(fork.service, context).some((service) =>
      waiting.some((other) => other !== fork && other.service === service)));
    out.push(...waiting.splice(Math.max(0, at), 1));
  }
  return out;
}

export const after = (service: string, context: CoreContext): readonly string[] =>
  context.rollout?.ordering?.filter((rule) => rule.service === service).flatMap((rule) => rule.after) ?? [];

/** Whether the fork this one comes after has got far enough for a sync, or for a merge. */
export const clears = (before: PageFork | undefined, verb: "send" | "merge") =>
  !before || before.state === "taken-out" || (verb === "send" ? before.passed : before.state === "done");

/** A pull request that deploys takes what main takes; the last green checks are mostly of ones that did not. */
export function usualOf(page: RolloutPageFacts | undefined, fork: Pick<PageFork, "repo" | "borrow">, step: Step | undefined) {
  const usual = page?.usual?.[fork.repo];
  return step && usual?.[step === "checks" && fork.borrow.pr ? "main" : step];
}

const troubled = (fork: PageFork) => fork.slow || ["failed", "stuck", "blocked"].includes(fork.state);

/** Every fork that takes the commit, each with its bar: the one reading the page, the moves and a press share. */
export function project(given: Facts, records: SweepReads, held: RolloutHeld, now: Date, context: CoreContext): Projection {
  const { facts, reads } = asRead(given, records, now);
  const model = buildModel(facts, now, { reads, rolloutPhaseEvidence: true, rolloutKept: true }, context);
  const { rollout } = model;
  const target = model.template.target;
  const effective = { target, history: model.template.history, ahead: model.template.ahead };
  const page = target && facts.rolloutPage?.target === target.sha ? facts.rolloutPage : undefined;
  if (!target || !rollout) return {
    context, facts, reads, model, page: facts.rolloutPage, forks: [],
    ...(facts.rolloutPage ? { target: { sha: facts.rolloutPage.target, at: "" } } : {}),
  };
  const forks = rollout.forks.flatMap((fork: RolloutFork): PageFork[] => {
    const { repo, service } = fork;
    const f = forkFacts(fork, rollout, { commit: target });
    const fact = facts.github.data?.repos[repo];
    const row = page?.forks[repo];
    const on = (p: RolloutPull) => carriesTemplateTarget(effective, p.marker);
    const pull = row?.pulls.filter((p) => p.state === "OPEN" && p.base === "main" && on(p)).sort((a, b) => b.number - a.number)[0];
    if (membership(f, model, facts, reads, fact, row, row?.pulls.some(on) ?? false) === "out") return [];
    // On main since before the rollout reached it: nothing was sent here.
    if (f.on && f.historyRead && !f.campaign) return [];
    const found = fact?.prs.find((pr) => pr.number === pull?.number && isTemplateProofCandidate(pr));
    const pr = found && { ...found, checks: found.checks.filter((check) => !noiseRule(found, check)) };
    const own = judge({
      f, repo, fact, row, pull, pr, effective, facts, reads, now,
      template: model.template.rows.find((line) => line.repo === repo),
    });
    const send = held.sends.filter((s) => s.repo === repo && s.target === target.sha && !sendSettled(s, page))
      .sort((a, b) => time(b.at) - time(a.at))[0];
    const shown = withSend(own, send, row, now);
    const usual = usualOf(page, { repo, borrow: fork.borrow }, shown.step);
    const elapsed = now.getTime() - time(shown.since);
    const slow = (shown.state === "checking" || shown.state === "merging") && !!shown.run && !!usual &&
      elapsed > 2 * usual && elapsed >= SLOW_MS;
    const passed = f.on || ["to-approve", "different", "approved"].includes(own.state) ||
      (own.state === "blocked" && !!row?.validation.some((run) => run.sha === pull?.headSha && run.conclusion === "success"));
    const latest = latestTemplateMerge(f.data?.past);
    const main = facts.runs.data?.[repo]?.main ?? [];
    return [{
      ...shown, service, repo, borrow: fork.borrow, passed, slow, waitsFor: [],
      ...(fact ? { fact } : {}), ...(row ? { row } : {}), ...(pull ? { pull } : {}), ...(pr ? { pr } : {}),
      ...(slow && shown.run ? { link: { label: "Open run ↗", url: shown.run.url } } : {}),
      ...(f.settlement?.state === "settled" ? { settledAt: f.settlement.at } : {}),
      unstarted: f.on && f.settlement?.state !== "settled" && !!latest?.mergeSha && !main.some((run) => run.sha === latest.mergeSha),
      ...(shown.state === "not-read" ? { unreadSince: page?.failing?.[repo] ??
        (row && !lately(row.readAt, now) ? row.readAt : row ? pull?.headAt ?? target.at : undefined) } : {}),
    }];
  });
  for (const fork of forks) {
    const verb = fork.can?.verb;
    if ((fork.state !== "approved" && fork.state !== "unsent") || (verb !== "send" && verb !== "merge")) continue;
    fork.waitsFor = after(fork.service, context).filter((service) => {
      const before = forks.find((other) => other.service === service);
      return !!before && troubled(before) && !clears(before, verb);
    });
    if (fork.waitsFor.length > 0) fork.state = "waiting";
  }
  return { context, facts, reads, model, rollout, target, ...(page ? { page } : {}), forks: inOrder(forks, context) };
}
