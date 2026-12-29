// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { SLOW_SERVICES, TEMPLATE_REPO } from "../../config.js";
import type { CoreContext } from "../../context.js";
import type { Facts, RunFact } from "../../facts.js";
import { firesBetween, nextFire, toCrons } from "../schedule.js";
import { heldText } from "../stack.js";
import { templateMergeRolloutReads } from "../template-merge.js";
import { latestTemplateMerge } from "../verified.js";
import { after, clears, failedRun, isMain, lately, MINUTE, type PageFork, type Projection, SHOWS_MS, startOf } from "./forks.js";
import type { RolloutHeld } from "./index.js";

const BEFORE_SLOT_MS = 30 * MINUTE;
const AFTER_SLOT_MS = 60 * MINUTE;
const PLACES = 5;

export interface Rules {
  nightly: boolean;
  /** The next nightly sync, when every fork's schedule was read. */
  slot?: number;
  held?: string;
  /** osdu-spi has moved on from the read the commit was found in. */
  moved: boolean;
  /** Something every send needs is not read. */
  unread: boolean;
  cap: number;
  /** Services holding a place, whoever started their work. */
  places: Set<string>;
  /** Slow services whose turn it is. */
  turn: Set<string>;
  auto: { on: boolean; stopped: boolean };
}

const slow = (service: string) => SLOW_SERVICES.includes(service);

function nightly(facts: Facts, context: CoreContext, now: number): { nightly: boolean; slot?: number } {
  const repos = context.fleet.forks.map(({ repo }) => ({ repo, crons: facts.github.data?.repos[repo]?.syncCrons }));
  const crons = toCrons([...new Set(repos.flatMap((fork) => fork.crons ?? []))]);
  const next = nextFire(crons, new Date(now));
  if (next !== undefined && next - now <= BEFORE_SLOT_MS) return { nightly: true, slot: next };
  const last = firesBetween(crons, now - AFTER_SLOT_MS + 1, now + 1).at(-1);
  const running = last !== undefined && repos.some(({ repo, crons: own }) => {
    if (own && !firesBetween(toCrons(own), last, last + 1).length) return false;
    const run = [...(facts.rolloutPage?.forks[repo]?.sync ?? []), ...(facts.runs.data?.[repo]?.template ?? [])]
      .find((r) => r.event === "schedule" && Date.parse(r.createdAt) >= last);
    return run?.status !== "completed";
  });
  return { nightly: running, ...(next === undefined ? {} : { slot: next }) };
}

/** One result per change tested on the commit, by when its newest attempt began: true is a pass. */
function results({ forks }: Projection, since: number): boolean[] {
  const again = (run: RunFact) => run.status !== "completed" && run.attempt > 1;
  const rows = forks.flatMap(({ row, pulls }) => {
    if (!row) return [];
    const branches = new Set(pulls.map((pull) => pull.branch));
    const merges = new Set(pulls.map((pull) => pull.mergeSha));
    const heads = new Set(pulls.map((pull) => pull.headSha));
    // An earlier head of the branch holds the commit once a sync has begun since it landed.
    const began = Math.min(...row.sync.map((run) => Date.parse(run.createdAt)));
    const tested = row.validation.filter((run) => isMain(run) ? merges.has(run.sha)
      : heads.has(run.sha) || (branches.has(run.branch ?? "") && Date.parse(run.createdAt) >= began));
    const bySha = new Map<string, RunFact[]>();
    for (const run of tested) {
      // A run stopped because its pull request was rebuilt judged nothing.
      if (run.conclusion === "cancelled" && !isMain(run) && !heads.has(run.sha)) continue;
      bySha.set(run.sha, [...bySha.get(run.sha) ?? [], run]);
    }
    return [...bySha.values(), ...row.sync.filter((run) => failedRun(run) || again(run)).map((run) => [run])];
  });
  return rows.flatMap((runs) => {
    const red = runs.find(again) ?? runs.find((run) => failedRun(run) && Date.parse(run.updatedAt) > since);
    if (!red && (runs.some((run) => run.status !== "completed" || run.conclusion !== "success") ||
      runs.every((run) => Date.parse(run.updatedAt) <= since))) return [];
    return [{ at: Math.max(...runs.map((run) => Date.parse(startOf(run)))), pass: !red }];
  }).sort((a, b) => a.at - b.at).map(({ pass }) => pass);
}

export function rulesOf(p: Projection, held: RolloutHeld, now: Date): Rules {
  const { model, page, target, facts, reads, context } = p;
  const { lanes } = model;
  const idOf = (repo: string) => context.fleet.forks.find((fork) => fork.repo === repo)?.id ?? repo;
  const borrows = new Map(model.rollout?.forks.map((fork) => [fork.repo, fork.borrow]));
  /** The run of a pull request or merge proved not to deploy. */
  const idle = (repo: string, sha: string | undefined) => {
    if (!sha) return false;
    const borrow = borrows.get(repo);
    const fork = p.forks.find((other) => other.repo === repo);
    return (fork?.pr?.headSha === sha && !!borrow?.proved.pr && !borrow.pr) ||
      (borrow?.push?.sha === sha && !!borrow?.push?.proved.merge && !borrow.push.merge);
  };
  const running = p.forks.filter((fork) => {
    if (fork.state === "not-read" || (fork.sent && fork.state !== "stuck")) return true;
    if (fork.state === "checking") return fork.step === "sync" || fork.borrow.pr || !fork.borrow.proved.pr;
    return fork.state === "merging" && !(fork.borrow.proved.merge && !fork.borrow.merge);
  }).map(({ service }) => service);
  // A read that failed or is old says nothing of what runs there now.
  const busy = context.fleet.forks.filter(({ repo }) => {
    const row = page?.forks[repo];
    return !row || !!page?.failing?.[repo] || !lately(row.readAt, now) ||
      row.validation.some((run) => run.status !== "completed" && !idle(repo, run.sha));
  }).map(({ id }) => id);
  /** Merges of any template commit whose main CI has not shown; a later one that finished says it will not. */
  const unstarted = context.fleet.forks.flatMap(({ id, repo }) => {
    const merge = latestTemplateMerge(facts.github.data?.repos[repo]?.pastPrs);
    if (!merge?.mergedAt || idle(repo, merge.mergeSha)) return [];
    const at = Date.parse(merge.mergedAt);
    return facts.runs.data?.[repo]?.main.some((run) => run.sha === merge.mergeSha ||
      (run.status === "completed" && Date.parse(run.createdAt) > at)) ? [] : [{ id, at }];
  });
  const places = new Set([
    ...lanes.inflight.map(({ repo }) => idOf(repo)), ...(lanes.claims ?? []).map(({ repo }) => idOf(repo)),
    ...(lanes.cut ?? []), ...running, ...busy,
    ...unstarted.filter(({ at }) => now.getTime() - at < SHOWS_MS).map(({ id }) => id),
  ]);
  const on = held.auto !== undefined && held.auto.target === target?.sha;
  const last = on ? results(p, Date.parse(held.auto?.since ?? "")).slice(-2) : [];
  const heldBy = heldText(model.stack);
  return {
    ...nightly(facts, context, now.getTime()),
    ...(heldBy ? { held: heldBy } : {}),
    moved: !page?.templateMain || page.templateMain !== facts.github.data?.repos[TEMPLATE_REPO]?.head?.sha,
    unread: !page || !!lanes.unread || model.stack.deployable.state === "unknown" ||
      !templateMergeRolloutReads(facts, context, reads, now.getTime()).order,
    cap: lanes.cap ?? PLACES,
    places,
    turn: new Set([...places, ...unstarted.map(({ id }) => id)].filter(slow)),
    auto: { on, stopped: last.length === 2 && last.every((pass) => !pass) },
  };
}

export interface Wait { code: "read" | "nightly" | "order" | "turn" | "held" | "place" | "merge-state"; text: string }

const wait = (code: Wait["code"], text: string): Wait => ({ code, text });

/** What stops one press or move on a fork now, in the words the button ends with. */
export function gate(p: Projection, rules: Rules, fork: PageFork, verb: "send" | "merge" | "rerun" | "approve", auto = false): Wait | undefined {
  if (rules.nightly) return wait("nightly", "after the nightly sync");
  if (rules.moved || p.page?.failing?.[fork.repo]) return wait("read", "when GitHub is read");
  if (verb === "approve") return undefined;
  if (rules.unread) return wait("read", "when GitHub is read");
  if (verb !== "rerun") {
    const first = after(fork.service, p.context).find((service) =>
      !clears(p.forks.find((other) => other.service === service), verb));
    if (first) return wait("order", `after ${first}`);
  }
  if (verb === "merge" && fork.pull?.mergeState === "UNKNOWN") return wait("merge-state", "when GitHub can merge it");
  const { borrow } = fork;
  const deploys = verb === "merge" || (verb === "rerun" && fork.step === "main")
    ? !(borrow.proved.merge && !borrow.merge) : !(borrow.proved.pr && !borrow.pr);
  if (!deploys) return undefined;
  if (rules.held) return wait("held", "when the environment is free");
  const other = slow(fork.service) && [...rules.turn].find((service) => service !== fork.service);
  if (other) return wait("turn", `after ${other}`);
  const busy = [...rules.places].filter((service) => service !== fork.service).length;
  return busy >= rules.cap + (auto ? 0 : 1) ? wait("place", "when a place is free") : undefined;
}

export interface Move { fork: PageFork; verb: "send" | "merge" }

/** Every move Auto's own rules allow now, in order, each counted before the next is weighed. */
export function plan(p: Projection, rules: Rules): Move[] {
  const moves: Move[] = [];
  const now: Rules = { ...rules, places: new Set(rules.places), turn: new Set(rules.turn) };
  const pick = (verb: "send" | "merge", state: PageFork["state"], alone: boolean, busy: boolean) => {
    let going = busy;
    const ready = p.forks.filter((fork) => fork.state === state);
    const [quick, long] = [ready.filter(({ service }) => !slow(service)), ready.filter(({ service }) => slow(service))];
    for (const fork of alone ? [...quick, ...long] : [...long, ...quick]) {
      if ((alone && going) || gate(p, now, fork, verb, true)) continue;
      moves.push({ fork, verb });
      going = true;
      now.places.add(fork.service);
      if (slow(fork.service)) now.turn.add(fork.service);
    }
  };
  const some = (test: (fork: PageFork) => boolean) => p.forks.some(test);
  pick("merge", "approved", !some((fork) => fork.state === "done"), some((fork) => fork.state === "merging"));
  pick("send", "unsent", !some((fork) => fork.passed), some((fork) => fork.state === "checking"));
  return moves;
}
