// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { isDeepStrictEqual } from "node:util";
import type {
  RolloutActivity, RolloutBar, RolloutBarState, RolloutBinding, RolloutPage, RolloutPress,
} from "@spi-code/contracts";
import { githubUrl, SLOW_SERVICES, TEMPLATE_REPO } from "../../config.js";
import { type CoreContext, defaultContext } from "../../context.js";
import type { Facts, JobDetail } from "../../facts.js";
import type { SweepReads } from "../../sweep/index.js";
import { names, short, stamp } from "../../util.js";
import { failedChecks, FAILED_CONCLUSIONS, pendingChecks } from "../checks.js";
import {
  after, clears, failedRun, isMain, MINUTE, type PageFork, project, type Projection, SHOWS_MS, type Step, usualOf,
} from "./forks.js";
import { gate, type Move, plan, type Rules, rulesOf } from "./moves.js";

/** What the host holds and GitHub does not. */
export interface RolloutHeld {
  auto?: { target: string; since: string };
  sends: RolloutSend[];
  sender?: { sends: boolean; undo?: RolloutPage["undo"]; approving?: RolloutPage["approving"] };
}

export interface RolloutSend {
  repo: string;
  target: string;
  verb: "send" | "merge" | "rerun";
  at: string;
  head?: string;
  run?: { id: number; attempt: number };
  /** Why it did not go, in the app's own words. */
  refused?: string;
}

type RolloutFact = RolloutBar["facts"][number];

const WORDS: Readonly<Record<RolloutBarState, string>> = Object.freeze({
  "not-read": "Not read", unsent: "Unsent", checking: "Checking", "to-approve": "To approve", different: "Different",
  approved: "Approved", merging: "Merging", done: "Done", failed: "Failed", stuck: "Stuck", blocked: "Blocked",
  "taken-out": "Taken out", waiting: "Waiting",
});
const VERBS = Object.freeze({ approve: "Approve", send: "Send", merge: "Merge", rerun: "Re-run" });
const STEPS: Readonly<Record<Step, string>> = Object.freeze({ sync: "Sync Template", checks: "Checks", main: "Main CI" });

interface Headline {
  text: string;
  icon: RolloutPage["headline"]["icon"];
  tone: RolloutPage["headline"]["tone"];
  selected?: PageFork[];
}

function view(facts: Facts, reads: SweepReads, held: RolloutHeld, now: Date, context: CoreContext) {
  const p = project(facts, reads, held, now, context);
  const rules = rulesOf(p, held, now);
  return { p, rules, moves: plan(p, rules), auto: rules.auto.on && !rules.auto.stopped };
}

function headlineOf(p: Projection, rules: Rules, moves: readonly Move[], auto: boolean, now: Date): Headline {
  const { forks } = p;
  const at = (...states: RolloutBarState[]) => forks.filter((fork) => states.includes(fork.state));
  const done = at("done");
  const one = (rows: PageFork[], word: (fork: PageFork) => string, many: string) =>
    rows.length === 1 && rows[0] ? `${rows[0].service} ${word(rows[0])}` : `${rows.length} ${many}`;
  const osdu = p.rollout && p.page;
  if (osdu && forks.length > 0 && forks.every((fork) => fork.state === "done" || fork.state === "taken-out")) return {
    text: done.length === forks.length ? "Done" : `${done.length} of ${forks.length} done`, icon: "done", tone: "success",
  };
  if (!osdu || rules.moved || forks.every((fork) => fork.state === "done" || fork.state === "not-read"))
    return { text: "Not read", icon: "reading", tone: "work" };
  const failed = at("failed");
  if (failed.length) return { text: one(failed, () => "failed", "failed"), icon: "failed", tone: "error", selected: failed.slice(0, 1) };
  if (rules.nightly) return { text: "Nightly sync", icon: "clock", tone: "work" };
  const review = approvable(p, rules);
  if (review.length) return { text: "Approve", icon: "approve", tone: "warning", selected: review };
  const need = forks.filter((fork) => ["stuck", "blocked", "different"].includes(fork.state) ||
    (fork.state === "not-read" && now.getTime() - Date.parse(fork.unreadSince ?? "") >= SHOWS_MS));
  if (need.length) return {
    text: one(need, (fork) => WORDS[fork.state].toLowerCase(), "need you"), icon: "warning", tone: "warning", selected: need.slice(0, 1),
  };
  const slow = forks.filter((fork) => fork.slow);
  if (slow.length) return { text: one(slow, () => "slow", "slow"), icon: "clock", tone: "warning", selected: slow };
  const left = at("unsent", "approved", "waiting");
  if (rules.held && left.length) return { text: "Environment held", icon: "clock", tone: "work" };
  const first = moves[0]?.verb;
  if (at("merging").length || (auto && first === "merge")) return { text: "Merging", icon: "running", tone: "work" };
  if (at("checking").length || (auto && first)) return { text: "Checking", icon: "running", tone: "work" };
  if (untouched(forks)) return { text: "Ready", icon: "ready", tone: "accent" };
  if (!auto && first) return first === "merge"
    ? { text: "Merge", icon: "merge", tone: "accent" } : { text: "Send", icon: "send", tone: "accent" };
  return { text: "Waiting", icon: "clock", tone: "work" };
}

const approvable = (p: Projection, rules: Rules) =>
  p.forks.filter((fork) => fork.state === "to-approve" && !gate(p, rules, fork, "approve"));

const untouched = (forks: readonly PageFork[]) => forks.some((fork) => fork.state === "unsent") &&
  forks.every((fork) => !fork.row?.sync.length && !fork.passed && !fork.sent && !fork.pull);

function pressOf(p: Projection, rules: Rules, fork: PageFork, auto: boolean, headline: string): RolloutPress | undefined {
  const { can, link } = fork;
  if (!can) return link && { verb: "open", ...link };
  if (auto && fork.state === "approved") return undefined;
  const held = gate(p, rules, fork, can.verb);
  return {
    verb: can.verb,
    label: [
      VERBS[can.verb], ...(headline.startsWith(`${fork.service} `) ? [] : [fork.service]),
      ...(can.again && can.verb !== "rerun" ? ["again"] : []), ...(held ? [held.text] : []),
    ].join(" "),
    ...(can.on ? { on: can.on } : {}),
    ...(held ? { off: true } : {}),
  };
}

/** The job a fork's failed run failed in, when it was read. */
function failedJob({ facts }: Projection, fork: PageFork): JobDetail | undefined {
  const red = (job: JobDetail) => FAILED_CONCLUSIONS.has((job.conclusion ?? "").toUpperCase());
  if (fork.step === "main") return facts.runs.data?.[fork.repo]?.mainRunJobs?.[String(fork.run?.id)]?.find(red);
  if (fork.step !== "checks" || !fork.pr) return undefined;
  return failedChecks(fork.pr).filter((check) => check.runId === fork.run?.id)
    .flatMap((check) => facts.details.data?.[`${fork.repo}#${check.id}`] ?? [])[0];
}

const minutes = (ms: number) => Math.max(1, Math.round(ms / MINUTE));

function factsOf(p: Projection, rules: Rules, fork: PageFork, auto: boolean, now: Date): RolloutFact[] {
  const { pull, row, state, step } = fork;
  const facts: RolloutFact[] = [];
  const add = (label: string, text: string | undefined, more: Partial<RolloutFact> = {}) => {
    if (text) facts.push({ label, text, ...more });
  };
  const at = (iso: string | undefined) => stamp(iso, now, p.context);
  const merged = fork.pulls.filter((other) => other.mergedAt).sort((a, b) =>
    Date.parse(b.mergedAt ?? "") - Date.parse(a.mergedAt ?? ""))[0];
  const own = pull ?? (state === "done" || step === "main" || state === "taken-out" ? merged : undefined);
  add("Fork", fork.service);
  if (own) add("PR", `#${own.number}`, { tone: "pill", url: own.url });
  switch (state) {
    case "unsent":
    case "waiting":
    case "approved": {
      if (state === "approved" || fork.can?.verb === "merge")
        add("Approved", at(pull?.reviews.filter((review) => review.state === "APPROVED" && review.headSha === pull.headSha).at(-1)?.at));
      else add("Now on", fork.fact?.marker && short(fork.fact.marker));
      if (state === "waiting") add("Waits for", names(fork.waitsFor));
      else if (auto) {
        const first = after(fork.service, p.context).filter((service) =>
          !clears(p.forks.find((other) => other.service === service), state === "approved" ? "merge" : "send"));
        add("Next", rules.held ? "When the environment is free" : first.length ? `After ${names(first)}` : "In turn");
      }
      break;
    }
    case "checking":
    case "merging": {
      const job = step === "checks" && fork.pr ? pendingChecks(fork.pr).find((check) => check.status === "IN_PROGRESS")?.name : undefined;
      add("Step", job ?? (step && STEPS[step]));
      const usual = usualOf(p.page, fork, step);
      if (fork.sent) add("Sent", at(fork.sent.at));
      else if (fork.run && fork.since) add("Time",
        `${minutes(now.getTime() - Date.parse(fork.since))} min${usual ? `, usually ${minutes(usual)}` : ""}`);
      break;
    }
    case "to-approve": add("Checks", "Passed"); break;
    case "different": {
      const differs = pull?.exact?.differs ?? [];
      add("Differs in", differs.length > 1 ? `${differs[0]} and ${differs.length - 1} more` : differs[0]);
      break;
    }
    case "taken-out": {
      const closed = merged && row?.marked && Date.parse(row.marked.at) >= Date.parse(merged.mergedAt ?? "");
      if (closed) add("Reverted by", row.marked?.by);
      add("When", at(fork.since));
      break;
    }
    case "done":
      add("Merged", at(merged?.mergedAt));
      break;
    case "failed": {
      const job = failedJob(p, fork);
      add("Step", job?.name ?? (step && STEPS[step]), { tone: "bad" });
      add("Cause", job?.environment?.[0] ?? job?.reason ?? job?.failedStep);
      break;
    }
    case "stuck":
      add(fork.sent ? "Sent" : "Since", at(fork.since));
      if (fork.sent?.refused) add("Refused", fork.sent.refused, { tone: "bad" });
      else add("Missing", fork.why);
      break;
    case "blocked": add("Blocked by", fork.why); break;
    case "not-read": add("Not read", fork.why); break;
  }
  return facts;
}

function barOf(p: Projection, rules: Rules, fork: PageFork, auto: boolean, headline: string, now: Date): RolloutBar {
  const { state, pull, step, run } = fork;
  const usual = usualOf(p.page, fork, step);
  const going = state === "checking" || state === "merging";
  const press = pressOf(p, rules, fork, auto, headline);
  const links = state === "failed" && run ? [{ label: "Log ↗", url: run.url }]
    : state === "stuck" && fork.fact && press?.verb !== "open" ? [{ label: "Actions ↗", url: `${fork.fact.url}/actions` }] : [];
  return {
    repo: fork.repo, service: fork.service, state, word: fork.slow ? "Slow" : WORDS[state],
    ...(fork.slow ? { slow: true } : {}),
    ...(going && usual && fork.since && !fork.sent
      ? { progress: Math.min(0.99, Math.max(0, (now.getTime() - Date.parse(fork.since)) / usual)) } : {}),
    ...(pull ? {
      pr: { number: pull.number, url: pull.url, head: pull.headSha },
      change: { files: pull.files, added: pull.added, removed: pull.removed, url: `${pull.url}/files` },
    } : {}),
    facts: factsOf(p, rules, fork, auto, now),
    ...(links.length ? { links } : {}),
    ...(state === "failed" && run ? { run: { id: run.id, url: run.url } } : {}),
    ...(press ? { press } : {}),
  };
}

const PERSON: readonly RolloutBarState[] = ["not-read", "to-approve", "different", "blocked", "stuck", "failed", "unsent", "checking"];

/** When the last merge would pass, run forward over usual times by the same rules; undefined with nothing to go on. */
function finishOf(p: Projection, rules: Rules, auto: boolean, now: Date): RolloutPage["time"] {
  const { forks } = p;
  const started = forks.flatMap((fork) => fork.row?.sync ?? []).map((run) => run.createdAt).sort()[0];
  const start = started ? { start: started } : {};
  if (forks.length > 0 && forks.every((fork) => fork.state === "done")) {
    const finish = forks.map((fork) => fork.settledAt ?? "").sort().at(-1);
    return { ...start, ...(finish ? { finish, kind: "done" as const } : {}) };
  }
  const left = forks.filter((fork) => fork.state !== "done" && fork.state !== "taken-out");
  const going = left.some((fork) => fork.state === "checking" || fork.state === "merging");
  if (!left.length || rules.nightly || (!auto && !going) || left.some((fork) => fork.slow || fork.state === "not-read")) return start;
  const jobs = left.map((fork) => {
    const ran = fork.since && fork.run ? now.getTime() - Date.parse(fork.since) : 0;
    const rest = (step: Step) => Math.max(MINUTE, (usualOf(p.page, fork, step) ?? Number.NaN) - (fork.step === step ? ran : 0));
    const merging = fork.state === "merging" || (fork.state === "failed" && fork.step === "main") || (fork.state === "stuck" && fork.step === "main");
    const checking = fork.state === "checking" || (fork.state === "failed" && fork.step === "checks");
    const checks = merging || (fork.passed && !checking) ? 0 : (fork.step === "checks" ? 0 : rest("sync")) + rest("checks");
    return { fork, checks, main: rest("main"), stage: merging ? 2 : checks ? 0 : 1, live: merging || checking, ends: 0 };
  });
  if (jobs.some((job) => !Number.isFinite(job.checks + job.main))) return start;
  // The run below does not wait for the first fork alone, nor for work it did not start.
  const alone = !forks.some((fork) => fork.state === "done") || !forks.some((fork) => fork.passed);
  const others = [...rules.places, ...rules.turn].some((id) => !jobs.some(({ fork, live }) => live && fork.service === id));
  let clock = now.getTime();
  for (const job of jobs) if (job.live) job.ends = clock + (job.stage === 2 ? job.main : job.checks);
  const slow = (service: string) => SLOW_SERVICES.includes(service);
  const reached = (service: string, stage: number) => jobs.every((job) => job.fork.service !== service || job.stage >= stage);
  let last = clock;
  while (jobs.some((job) => job.stage < 3)) {
    for (const job of [...jobs].sort((a, b) => Number(slow(b.fork.service)) - Number(slow(a.fork.service)))) {
      if (job.live || job.stage === 3) continue;
      const running = jobs.filter((other) => other.live);
      const merge = job.stage === 1;
      if (running.length >= rules.cap || (slow(job.fork.service) && running.some((other) => slow(other.fork.service))) ||
        !after(job.fork.service, p.context).every((service) => reached(service, merge ? 3 : 1))) continue;
      job.live = true;
      if (merge) job.stage = 2;
      job.ends = clock + (merge ? job.main : job.checks);
      last = clock;
    }
    const next = jobs.filter((job) => job.live).sort((a, b) => a.ends - b.ends)[0];
    if (!next) return start;
    clock = next.ends;
    next.live = false;
    next.stage += 1;
  }
  // The nightly sync would rebuild what is still open by then.
  if (rules.slot !== undefined && last > rules.slot - 30 * MINUTE) return start;
  const person = !auto || alone || others || !!rules.held || rules.unread || rules.moved ||
    left.some((fork) => PERSON.includes(fork.state));
  return { ...start, finish: new Date(clock).toISOString(), kind: person ? "after" : "exact" };
}

function activityOf(p: Projection): RolloutActivity[] {
  type Event = { at: string; kind: RolloutActivity["kind"]; service: string; by?: string };
  const events = p.forks.flatMap((fork): Event[] => {
    const { row, service } = fork;
    if (!row) return [];
    const merges = fork.pulls.filter((pull) => pull.mergedAt);
    const end = fork.state === "done" ? Math.max(...merges.map((pull) => Date.parse(pull.mergedAt ?? ""))) : Number.POSITIVE_INFINITY;
    const syncs = row.sync.filter((run) => Date.parse(run.createdAt) <= end);
    const heads = new Set(fork.pulls.map((pull) => pull.headSha));
    const ready = [...heads].flatMap((head): Event[] => {
      const runs = row.validation.filter((run) => run.sha === head && !isMain(run));
      return runs.length && runs.every((run) => run.conclusion === "success")
        ? [{ at: runs.map((run) => run.updatedAt).sort().at(-1) ?? "", kind: "Ready", service }] : [];
    });
    const landed = new Set(merges.map((pull) => pull.mergeSha));
    const failed = [...syncs, ...row.validation.filter((run) => heads.has(run.sha) || (isMain(run) && landed.has(run.sha)))].filter(failedRun);
    return [
      ...syncs.map((run): Event => ({
        at: run.createdAt, kind: "Sent", service, ...(run.event === "schedule" ? { by: "nightly" } : run.by ? { by: run.by } : {}),
      })),
      ...ready,
      ...fork.pulls.flatMap((pull) => pull.reviews.filter((review) => review.state === "APPROVED").map((review): Event => ({
        at: review.at, kind: "Approved", service, ...(review.by ? { by: review.by } : {}),
      }))),
      ...merges.map((pull): Event => ({ at: pull.mergedAt ?? "", kind: "Merged", service, ...(pull.mergedBy ? { by: pull.mergedBy } : {}) })),
      ...(fork.settledAt ? [{ at: fork.settledAt, kind: "Done" as const, service }] : []),
      ...failed.map((run): Event => ({ at: run.updatedAt, kind: "Failed", service })),
    ];
  }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const lines: RolloutActivity[] = [];
  for (const { service, ...event } of events) {
    const line = lines.find((l) => l.kind === event.kind && l.by === event.by && Date.parse(l.at) - Date.parse(event.at) <= 2 * MINUTE);
    if (!line) lines.push({ ...event, services: [service] });
    else if (!line.services.includes(service)) line.services.push(service);
  }
  const order = new Map(p.forks.map((fork, i) => [fork.service, i]));
  for (const line of lines) line.services.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  return lines;
}

/** The rollout page as GitHub's last reads show it; undefined until osdu-spi has been read once. */
export function rolloutPage(facts: Facts, reads: SweepReads, held: RolloutHeld, now: Date, context: CoreContext): RolloutPage | undefined {
  const { p, rules, moves, auto } = view(facts, reads, held, now, context);
  if (!p.target) return undefined;
  const { sha } = p.target;
  const { selected = [], ...headline } = headlineOf(p, rules, moves, auto, now);
  const review = approvable(p, rules);
  const next = auto ? undefined : moves[0];
  const nextPress = next && pressOf(p, rules, next.fork, false, headline.text);
  const readAt = p.forks.flatMap((fork) => fork.row?.readAt ?? []).sort()[0];
  return {
    target: { sha, short: short(sha), url: githubUrl(TEMPLATE_REPO, `/commit/${sha}`) },
    ...(readAt ? { readAt } : {}),
    headline,
    done: p.forks.filter((fork) => fork.state === "done").length,
    total: p.forks.length,
    bars: p.forks.map((fork) => barOf(p, rules, fork, auto, headline.text, now)),
    selected: selected.map(({ service }) => service),
    ...(review.length ? { approve: {
      label: `${auto ? "Approve and merge" : "Approve"} ${review.length}`, services: review.map(({ service }) => service),
    } } : {}),
    ...(next && nextPress ? { next: { service: next.fork.service, press: nextPress } } : {}),
    ...(!rules.auto.on && untouched(p.forks) ? { ready: true } : {}),
    auto: { on: rules.auto.on, ...(rules.auto.stopped ? { stopped: true } : {}) },
    ...(held.sender?.undo ? { undo: held.sender.undo } : {}),
    ...(held.sender?.approving ? { approving: held.sender.approving } : {}),
    time: finishOf(p, rules, auto, now),
    activity: activityOf(p),
    sends: held.sender?.sends ?? false,
  };
}

/** Moves Auto may make now, in order. A press on one fork asks `mayPress`. */
export function nextMoves(facts: Facts, reads: SweepReads, held: RolloutHeld, now: Date, context: CoreContext): { repo: string; verb: "send" | "merge" }[] {
  const { moves, auto } = view(facts, reads, held, now, context);
  return auto ? moves.map(({ fork, verb }) => ({ repo: fork.repo, verb })) : [];
}

export function mayPress(
  facts: Facts, reads: SweepReads, held: RolloutHeld, now: Date, context: CoreContext,
  press: { repo: string; verb: "send" | "merge" | "rerun" | "approve"; on?: RolloutBinding },
): { ok: true; head?: string; number?: number; run?: number } | { ok: false; why: string } {
  const { p, rules } = view(facts, reads, held, now, context);
  const fork = p.forks.find(({ repo }) => repo === press.repo);
  if (!fork) return { ok: false, why: "This fork takes nothing from the commit" };
  if (fork.can?.verb !== press.verb) return { ok: false, why: `${fork.service} is ${WORDS[fork.state].toLowerCase()} now` };
  // Auto names no head for a merge and binds to the one answered here.
  const bound = press.on ?? (press.verb === "merge" || press.verb === "approve" ? fork.can.on : undefined);
  if (!isDeepStrictEqual(bound ?? {}, fork.can.on ?? {}))
    return { ok: false, why: `${fork.service} changed since the button was drawn` };
  const stop = gate(p, rules, fork, press.verb);
  if (stop) return { ok: false, why: `${VERBS[press.verb]} ${stop.text}` };
  const { head, run } = fork.can.on ?? {};
  return {
    ok: true,
    ...(head ? { head } : {}), ...(head && fork.pull ? { number: fork.pull.number } : {}),
    ...(run && press.verb === "rerun" ? { run: run.id } : {}),
  };
}

/** The lines on disk to keep; the host drops the rest. A fork the context does not know keeps its lines. */
export function unsettledSends(
  facts: Facts, reads: SweepReads, held: RolloutHeld, now: Date, context: CoreContext = defaultContext,
): RolloutSend[] {
  return project(facts, reads, held, now, context).sends;
}
