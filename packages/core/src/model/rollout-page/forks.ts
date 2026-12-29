// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { isDeepStrictEqual } from "node:util";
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
  /** Every check that applies has passed on the commit, here or on main. */
  passed?: boolean;
}

export interface PageFork extends Judged {
  service: string;
  repo: string;
  fact?: RepoFact;
  row?: RolloutPageFork;
  /** Its pull requests for the commit, and the open one. */
  pulls: RolloutPull[];
  pull?: RolloutPull;
  pr?: PrFact;
  borrow: ForkBorrow;
  passed: boolean;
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
  /** The sends still kept: one GitHub may yet show, one a bar draws, or one Auto could otherwise repeat. */
  sends: RolloutSend[];
}

const upper = (text: string | undefined) => (text ?? "").toUpperCase();
export const failedRun = (run: RunFact) => run.status === "completed" && FAILED_CONCLUSIONS.has(upper(run.conclusion));
const time = (at: string | undefined) => Date.parse(at ?? "");
const newest = <T extends { createdAt: string }>(runs: readonly T[]): T | undefined =>
  [...runs].sort((a, b) => time(b.createdAt) - time(a.createdAt))[0];
export const startOf = (run: RolloutRun) => run.startedAt ?? run.createdAt;
export const lately = (at: string | undefined, now: Date) => {
  const age = now.getTime() - time(at);
  return age >= -SKEW_MS && age <= READ_MS;
};
export const isMain = (run: RunFact) => run.event === "push" && run.branch === "main";

/** Both lists newest first; of one run, its newest attempt, and the end of an attempt over its middle. */
function merged(a: readonly RolloutRun[], b: readonly RolloutRun[]): RolloutRun[] {
  const runs = new Map<number, RolloutRun>();
  const ended = (run: RolloutRun) => Number(run.status === "completed");
  for (const run of [...a, ...b]) {
    const had = runs.get(run.id);
    if (!had || (run.attempt - had.attempt || ended(run) - ended(had) || time(run.updatedAt) - time(had.updatedAt)) > 0)
      runs.set(run.id, run);
  }
  return [...runs.values()].sort((x, y) => time(y.createdAt) - time(x.createdAt));
}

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
  const pageForks = Object.fromEntries(Object.entries(page?.forks ?? {}).map(([repo, row]) => {
    const swept = runs.data?.[repo];
    // The row's lists begin at the commit, so of the sweep's runs it takes those it holds or that came after it.
    const known = (own: readonly RolloutRun[], other: readonly RunFact[] = []) => merged(own, other.filter((run) =>
      own.some(({ id }) => id === run.id) || time(run.createdAt) > time(row.readAt)));
    return [repo, { ...row, sync: known(row.sync, swept?.template), validation: known(row.validation, swept?.main) }];
  }));
  const rows = Object.entries(pageForks).filter(([, row]) => lately(row.readAt, now));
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
          template: merged(row.sync, held.template),
          main: merged(row.validation.filter(isMain), held.main),
        }]] : [];
      })) } } : runs,
      ...(page ? { rolloutPage: { ...page, forks: pageForks } } : {}),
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

/** Nothing more is expected of it: GitHub refused it, or it has had its time to show. */
const spent = (send: RolloutSend, now: Date) => send.refused !== undefined || now.getTime() - time(send.at) >= SHOWS_MS;

/** Whether a read begun after the send shows something that came after what it was bound to. */
function sendSettled(send: RolloutSend, facts: Facts): boolean {
  const row = facts.rolloutPage?.forks[send.repo];
  const at = time(send.at);
  if (!row || time(row.readAt) <= at) return false;
  if (send.head !== undefined && row.pulls.find(({ headSha }) => headSha === send.head)?.state !== "OPEN") return true;
  if (send.verb === "merge") return false;
  const swept = facts.runs.data?.[send.repo];
  const syncs = merged(row.sync, swept?.template ?? []);
  const runs = [...syncs, ...merged(row.validation, swept?.main ?? [])];
  const bound = runs.find(({ id }) => id === send.run?.id);
  if (bound && bound.attempt > (send.run?.attempt ?? 0)) return true;
  const recent = (run: RunFact) => time(run.createdAt) >= at - SKEW_MS;
  // Without the bound run's own time, only a run after the send is surely later.
  const later = (run: RunFact) => recent(run) && time(run.createdAt) > time(bound?.createdAt ?? send.at);
  return send.verb === "send" ? syncs.some(later) || (!send.run && row.sync.some(recent))
    : runs.some((run) => run.path === bound?.path && run.branch === bound.branch && run.event === bound.event && later(run));
}

type Core = ReturnType<typeof forkFacts>;

/** Why a fork's own bar cannot be proved, or what it is: the table in the design, read from the top. */
function judge(input: {
  f: Core; repo: string; fact: RepoFact | undefined; row: RolloutPageFork | undefined;
  pull: RolloutPull | undefined; pr: PrFact | undefined; template: TemplateRow | undefined;
  member: boolean; effective: EffectiveTemplateTarget; facts: Facts; reads: SweepReads; now: Date;
}): Judged {
  const { f, repo, fact, row, pull, pr, template, member, effective, facts, reads, now } = input;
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
  // One begun before the commit landed still stops another.
  const syncing = [...row.sync, ...facts.runs.data?.[repo]?.template ?? []].find((run) => run.status !== "completed");
  const synced = sync && { run: { id: sync.id, attempt: sync.attempt } };
  if (row.pulls.some((p) => p.state === "OPEN" && p.base === "main" && templatePosition(effective, p.marker) === undefined))
    return unread("Pull request's template");
  if (pull) {
    const open = { label: "Open PR ↗", url: pull.url };
    const again = { verb: "send" as const, again: true as const, on: { head: pull.headSha, ...synced } };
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
    const proved = template && proof?.headSha === pull.headSha ? assessed({ ...template, pr }, proof, reads, false) : undefined;
    const other = failedChecks(pr)[0];
    const passed = !other && runs.some((run) => run.conclusion === "success") && !!proved &&
      !["rules not read", "checks not read", "checks not green"].some((gate) => proved.gates.includes(gate));
    const blocked = (why: string, press: Partial<Judged> = { link: open }): Judged => ({ state: "blocked", why, passed, ...press });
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
    if (other) return blocked(other.name);
    if (pull.mergeState === "UNKNOWN" && old(pull.unknownSince)) return blocked("GitHub cannot say if it merges");
    if (pr.headRepo?.toLowerCase() !== repo.toLowerCase()) return blocked("Not from this fork");
    if (row.main !== fact.head?.sha) return unread("main");
    if (!proved) return unread("Pull request proof");
    const { gates, reasons } = proved;
    if (gates.some((gate) => gate === "not read" || gate === "rules not read" || gate === "checks not read"))
      return unread("Pull request proof");
    const itself = gates.find((gate) => gate !== "stale" && gate !== "review not read" && gate !== "auto-merge on");
    if (itself) return blocked(sentence(reasons[itself] ?? itself));
    if (approval && !approved) return blocked("Needs a code owner");
    if (approved && pull.mergeState === "BLOCKED") return blocked("GitHub still blocks it");
    if (approved) return { state: "approved", passed, can: { verb: "merge", on: { head: pull.headSha } } };
    if (!pull.exact || pull.exact.base !== row.main) return unread("Changed files");
    if (pull.exact.differs.length > 0) return { state: "different", passed, link: open };
    return { state: "to-approve", passed, can: { verb: "approve", on: { head: pull.headSha } } };
  }

  if (syncing) return { state: "checking", step: "sync", run: syncing, since: startOf(syncing) };
  if (!member) return unread("What it takes");
  if (!sync) return { state: "unsent", can: { verb: "send" } };
  const again = { verb: "send" as const, again: true as const, on: { ...synced } };
  if (failedRun(sync)) return { state: "failed", step: "sync", run: sync, can: again };
  return old(sync.updatedAt)
    ? { state: "stuck", step: "sync", why: "Pull request", since: sync.updatedAt, can: again }
    : { state: "checking", step: "sync", since: sync.updatedAt };
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Whether the fork's own press is still the one that was sent. */
const repeats = ({ can }: Judged, send: RolloutSend, target: string) => send.target === target && can?.verb === send.verb &&
  isDeepStrictEqual([can.on?.head, can.on?.run], [send.head, send.run]);

/** Whether Auto's own press for it can come back: its merge at the same open head, its first sync while nothing has shown. */
const returns = ({ pull, pulls, row }: PageFork, send: RolloutSend) =>
  send.verb === "merge" ? pull?.headSha === send.head : !pulls.length && !row?.sync.length;

/** A send GitHub may still show stands before everything but an unread fork; a spent one only over the press it was. */
function withSend(own: Judged, sends: readonly RolloutSend[], row: RolloutPageFork | undefined, target: string, now: Date): Judged {
  const send = own.state === "not-read" ? undefined : [...sends].sort((a, b) => time(b.at) - time(a.at))
    .find((one) => !spent(one, now) || repeats(own, one, target));
  if (!send) return own;
  const main = send.verb === "merge" || row?.validation.some((run) => run.id === send.run?.id && isMain(run));
  if (!spent(send, now))
    return { state: main ? "merging" : "checking", step: main ? "main" : send.verb === "send" ? "sync" : "checks", since: send.at, sent: send };
  return {
    state: "stuck", since: send.at, sent: send, ...(own.can ? { can: { ...own.can, again: true } } : {}),
    why: send.verb === "merge" ? "Merge" : send.verb === "send" ? "Sync run" : "Re-run",
  };
}

/** Whether a fork takes the commit at all, proved by what it holds or by the files it would take. */
function membership(f: Core, model: Model, facts: Facts, reads: SweepReads, fact: RepoFact | undefined, row: RolloutPageFork | undefined, carried: boolean) {
  if (f.member !== "not-read") return f.member;
  if (carried || row?.sync.some((run) => run.event !== "schedule")) return "in";
  const line = model.template.rows.find(({ repo }) => repo === f.fork.repo);
  const files = line && facts.template.data && predicted(line, facts.template.data, model.template.head?.sha, fact?.head?.sha, reads.template);
  return !files ? "not-read" : files.length ? "in" : "out";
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
  const sends = held.sends.filter((send) => !sendSettled(send, facts));
  const target = model.template.target;
  const effective = { target, history: model.template.history, ahead: model.template.ahead };
  const page = target && facts.rolloutPage?.target === target.sha ? facts.rolloutPage : undefined;
  if (!target || !rollout) return {
    context, facts, reads, model, page: facts.rolloutPage, forks: [], sends,
    ...(facts.rolloutPage ? { target: { sha: facts.rolloutPage.target, at: "" } } : {}),
  };
  const forks = rollout.forks.flatMap((fork: RolloutFork): PageFork[] => {
    const { repo, service } = fork;
    const f = forkFacts(fork, rollout, { commit: target });
    const fact = facts.github.data?.repos[repo];
    const row = page?.forks[repo];
    const on = (p: RolloutPull) => carriesTemplateTarget(effective, p.marker);
    const pulls = row?.pulls.filter((p) => p.base === "main" && on(p)) ?? [];
    const pull = pulls.filter((p) => p.state === "OPEN").sort((a, b) => b.number - a.number)[0];
    const member = membership(f, model, facts, reads, fact, row, pulls.length > 0);
    if (member === "out") return [];
    // On main since before the rollout reached it: nothing was sent here.
    if (f.on && f.historyRead && !f.campaign) return [];
    const found = fact?.prs.find((pr) => pr.number === pull?.number && isTemplateProofCandidate(pr));
    const pr = found && { ...found, checks: found.checks.filter((check) => !noiseRule(found, check)) };
    const own = judge({
      f, repo, fact, row, pull, pr, member: member === "in", effective, facts, reads, now,
      template: model.template.rows.find((line) => line.repo === repo),
    });
    const shown = withSend(own, sends.filter((send) => send.repo === repo), row, target.sha, now);
    const usual = usualOf(page, { repo, borrow: fork.borrow }, shown.step);
    const elapsed = now.getTime() - time(shown.since);
    const slow = (shown.state === "checking" || shown.state === "merging") && !!shown.run && !!usual &&
      elapsed > 2 * usual && elapsed >= SLOW_MS;
    const passed = own.state !== "not-read" && (f.on || !!own.passed);
    return [{
      ...shown, service, repo, pulls, borrow: fork.borrow, passed, slow, waitsFor: [],
      ...(fact ? { fact } : {}), ...(row ? { row } : {}), ...(pull ? { pull } : {}), ...(pr ? { pr } : {}),
      ...(slow && shown.run ? { link: { label: "Open run ↗", url: shown.run.url } } : {}),
      ...(f.settlement?.state === "settled" ? { settledAt: f.settlement.at } : {}),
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
  const known = new Set(rollout.forks.map(({ repo }) => repo));
  const kept = sends.filter((send) => {
    const fork = forks.find(({ repo }) => repo === send.repo);
    return !spent(send, now) || !known.has(send.repo) || fork?.state === "not-read" ||
      (send.target === target.sha && (!fork || fork.sent === send || returns(fork, send)));
  });
  return { context, facts, reads, model, rollout, target, ...(page ? { page } : {}), forks: inOrder(forks, context), sends: kept };
}
