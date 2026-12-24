// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

export { forkReads, serviceHome } from "./service-home.js";
export { serviceViews } from "./service/index.js";
export { serviceWork } from "./service-work.js";
export { todayFleet } from "./fleet.js";
export { todaySummary, todayHistory } from "./today-summary.js";
export {
  classifyRolloutForks,
  type ClassifiedRolloutFork,
  type RolloutForkState,
} from "./rollout.js";
export { repositoryToday, syncCompanions, type RepoToday } from "./repo-today.js";

export { todayLines, todayProjection, type TodayFlight, type TodayLine, type TodayMember, type TodayDeadline } from "./lines.js";

export { ambientOf, canWaitOf } from "./ambient.js";

export { placesOf } from "./places.js";
export { briefingVerdict, type VerdictInput } from "./verdict.js";

export { type PlatformSource, platformReleased, releasesToday } from "./releases-today.js";

import {
  AZURE_REMOVAL_DUE,
  HISTORY_DAYS,
  type LifecycleKind,
  SYNC_UPSTREAM_CRON,
} from "../config.js";
import type { Facts, LifecycleRun } from "../facts.js";
import type { CoreContext } from "../context.js";
import type { Model } from "../model/index.js";
import type { LineModel } from "../model/lines.js";
import { dueAtSync } from "../attention.js";
import { type SyncSplit, syncSplit } from "../model/upstream.js";
import { type Actor, type ItemClass, itemClass, nextActor, nextText, verbOf } from "../model/next.js";
import { programPrRow, type QueueItem, type Rung } from "../model/queue.js";
import type { Verdict } from "../model/radar.js";
import { toolchainScopes } from "../model/toolchain.js";
import { nextFire, toCrons } from "../model/schedule.js";
import type { SweepReads } from "../sweep/index.js";
import {
  RESETS_UNREAD,
  type RunView,
  replayHolds,
  resetsHideReady,
  runName,
  runResult,
  runWhere,
  stoppedAttempts,
  viewRun,
} from "../model/stack.js";
import { age, clip, firstAndMore, fitHeadline, plural, short, span, stamp, timeClause, whose } from "../util.js";
import {
  environmentOwnOpen,
  type EnvActivity, type EnvBorrow, type EnvStatus, type EnvTextParts, type EnvWords, environmentUsage, environmentDays, environmentFrom, holdAttribution, laneRhythm, runEnd,
  runMeaning, runTrigger,
} from "./environment.js";
import { type Horizon, type Origin, itemOrigin, upstreamHorizon } from "./horizon.js";
import { type Repositories, repositoriesOf } from "./repos.js";
import { blockerOf, type LinkKind, linkKind, subjectOf } from "./move.js";
import { rolloutWords } from "./rollout.js";
import { type UpstreamView, upstreamView } from "./upstream.js";
import { ago as agoText, deployableWords, streakText } from "./words.js";
import type { Voice } from "../voice.js";

export { runsObservedAt, sinceOf } from "./since.js";
export {
  briefingDecisions,
  type Decisions,
  type HorizonCard,
  type HorizonCounts,
  horizonCards,
  type TieredItem,
} from "./themes.js";

export type Tone = "bad" | "warn" | "ok" | "neutral";

export interface Link {
  label: string;
  url: string;
  // What the link opens, from its URL; every briefing item's evidence carries it.
  kind?: LinkKind | undefined;
}

// A figure is a version or a count, never a status word; status rides in sub and tone.
export interface BriefFact {
  label: string;
  figure: string;
  sub: string;
  tone: Tone;
}

export interface FocusItem {
  origin?: Origin | undefined;
  // A queue item id, so inspect resolves it; ids lists every item folded into this row.
  id: string;
  ids: string[];
  rung: Rung;
  cls: ItemClass;
  scope: string;
  title: string;
  sub: string;
  cause: string;
  effect: string;
  next: string;
  verb: string;
  evidence: Link[];
  // Further labelled lines a cause needs, such as a rollout's plan.
  more?: { label: string; text: string }[];
  // How long the item has stood ("2h"); absent when core cannot date it.
  age?: string | undefined;
  // What waits on the item; absent when nothing does or core cannot tell.
  blocks?: { count: number; text: string } | undefined;
  // Who makes the next move; every briefing item carries it.
  actor?: Actor | undefined;
  // The URL of the one object the next move acts on; absent when it acts on several.
  subject?: string | undefined;
  // The id of the item in this briefing whose move must come first.
  blockedBy?: string | undefined;
}

export interface ThemeFork {
  fork: string;
  state: string;
  url?: string;
  // An open MR's inspector id, so the console can open what it would do.
  inspect?: string;
}

export type ThemeKind = "halt" | "toolchain" | "port" | "rollout" | "deadline";

// One cause across forks. Certain is queued or already landed; possible is an open MR.
export interface Theme {
  id: string;
  kind: ThemeKind;
  title: string;
  sub: string;
  certain: ThemeFork[];
  possible: ThemeFork[];
  // Forks whose filters lack the entry and that nothing open brings it to yet.
  exposed: string[];
  when?: string;
  tone: Tone;
  next: string;
  // A queue item id shown in Related by the theme:<id> inspector.
  inspect?: string;
}

export interface DoctorView {
  state: "dark" | "partial" | "clear" | "waiting";
  problems: string[];
}

export type EnvState = "ok" | "failed" | "cancelled" | "running" | "held";

export interface EnvEvent {
  // Stable across sweeps: a run id, or a hold's start.
  id: string;
  start: string;
  // Open while the run or the hold still is.
  end?: string;
  state: EnvState;
  label: string;
  detail: string;
  inspect?: string;
  byHand?: true;
  likely?: string;
  trigger?: string;
  meaning?: string;
  meaningReady?: string;
}

export interface EnvLane {
  id: "upgrade" | "refresh" | "reset" | "smoke" | "holds";
  label: string;
  events: EnvEvent[];
  cadence?: string;
  last?: { text: string; parts?: EnvTextParts; note?: string; late?: true };
  lasts?: { from: string; to: string; text: string; parts?: EnvTextParts; note?: string; late?: true }[];
  missed?: string[];
  pending?: string;
  next?: { version: string; pr: { number: number; url: string }; text: string; waits?: string };
}

export interface Environment {
  headline: string;
  facts: BriefFact[];
  ownEmpty?: true;
  ownIssues?: number;
  deployable: "yes" | "no" | "unknown";
  lanes: EnvLane[];
  // The axis window.
  from: string;
  to: string;
  days?: { day: string; from: string }[];
  status?: EnvStatus;
  version?: string;
  up?: { text: string; title?: string; notRead?: true };
  lastReset?: { text: string; title?: string; tone?: "late" | "bad" };
  line?: string;
  lineParts?: EnvTextParts;
  borrows?: EnvBorrow[];
  forksNote?: string;
  activity?: EnvActivity;
  words?: EnvWords;
}

export interface Briefing {
  sweptAt?: string;
  nextSyncAt?: string;
  doctor: DoctorView;
  headline: string;
  summary: string;
  focus: FocusItem[];
  rest: FocusItem[];
  themes: Theme[];
  horizon: Horizon;
  flow: UpstreamView;
  environment: Environment;
  repositories: Repositories;
}

const FOCUS_MAX = 5;
const TITLE_MAX = 80;
const HEADLINE_CAUSES = 2;
const DEADLINE_WINDOW_DAYS = 60;
const DAY_MS = 86_400_000;
const STOPPED: ReadonlySet<string> = new Set(["halted", "blocked", "broken"]);
const ENVIRONMENT: ReadonlySet<string> = new Set(["stack", "maintenance", "lanes"]);

const HALT_PLACE: Readonly<Record<string, string>> = Object.freeze({
  UNKNOWN_TOP_LEVEL: "a top-level entry",
  UNKNOWN_TESTING_ENTRY: "a testing entry",
  UNKNOWN_PROFILE: "a Maven profile",
  UNKNOWN_FOSSA_MODULE: "a FOSSA module",
});

function cap(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function sentence(text: string): string {
  const t = cap(text.trim());
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

function list(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function fact(item: QueueItem, label: string): string | undefined {
  return item.cause.find((f) => f.label === label)?.value;
}

function javaOf(item: QueueItem): string | undefined {
  return (
    /allowed range \[(\d+)/.exec(fact(item, "reason") ?? "")?.[1] ??
    /^Java (\d+)$/.exec(fact(item, "value") ?? "")?.[1] ??
    /requires Java (\d+)/.exec(item.text)?.[1]
  );
}

function syncAt(now: Date): string | undefined {
  const at = nextFire(toCrons([SYNC_UPSTREAM_CRON]), now);
  return at === undefined || !Number.isFinite(at) ? undefined : new Date(at).toISOString();
}

function clock(iso: string | undefined, context?: Pick<CoreContext, "timeStyle">): string | undefined {
  return stamp(iso, new Date(iso ?? ""), context);
}

function stoppedLines(model: Model): LineModel[] {
  return model.lines.filter((l) => STOPPED.has(l.pill.kind));
}

// The imperative that clears an incident, as the headline says it; short names one entry and counts the rest.
function clause(item: QueueItem, cut = false): string {
  if (ENVIRONMENT.has(item.kind)) return "Restore the environment";
  switch (item.kind) {
    case "halt":
      return `Unhalt ${item.scope}`;
    case "main":
      return `Fix ${item.scope} main`;
    case "lane-deploy":
      return `Investigate the ${fact(item, "fork") ?? "fork"} lane`;
    case "conflict":
      return `Resolve the ${item.scope} conflict`;
    case "cascade":
      return `Restart the ${item.scope} cascade`;
    case "sync-run":
      return `Restart the ${item.scope} sync`;
    case "template-run":
      return `Restart Sync Template on ${item.scope}`;
    case "template-main":
      return "Fix osdu-spi main";
    case "access":
      return `Restore ${whose(item.scope)} image pulls`;
    case "rollout":
      return item.incident
        ? "Fix the template rollout forward"
        : item.text.startsWith("Template change on main")
          ? "Roll out the template change on main"
          : "Finish the template rollout";
    case "radar": {
      if (item.cls === "TOOLCHAIN") {
        const java = javaOf(item);
        return java
          ? `Move ${item.scope} to Java ${java}`
          : `Absorb the toolchain move on ${item.scope}`;
      }
      const entries = item.halt?.entries ?? ["the entry"];
      return `Classify ${cut ? firstAndMore(entries) : list(entries)} on ${item.scope}`;
    }
  }
  if (item.cls === "TOOLCHAIN") {
    const java = javaOf(item);
    return java
      ? `Move ${item.scope} to Java ${java}`
      : `Absorb the toolchain move on ${item.scope}`;
  }
  return `Unblock ${item.scope}`;
}

// Queued radar items that will repeat an incident at the next sync.
function followers(lead: QueueItem, radar: readonly QueueItem[]): QueueItem[] {
  if (lead.cls === "TOOLCHAIN") {
    const java = javaOf(lead);
    return java ? radar.filter((r) => r.cls === "TOOLCHAIN" && javaOf(r) === java) : [];
  }
  if (lead.kind === "halt") {
    const entries = new Set(lead.halt?.entries ?? []);
    return radar.filter(
      (r) => r.cls !== "TOOLCHAIN" && (r.halt?.entries ?? []).some((e) => entries.has(e)),
    );
  }
  return [];
}

function headlineOf(
  model: Model,
  focusable: readonly QueueItem[],
  ready: number,
  next: string | undefined,
  now: Date,
  context: CoreContext,
): string {
  const incidents = focusable.filter((i) => i.incident);
  const radar = focusable.filter((i) => i.kind === "radar");
  const rollout = focusable.filter((i) => i.kind === "rollout" && !i.incident);
  const used = new Set<string>();
  // Each cause in three lengths: its full sentence, with its lists cut to one name, and the bare imperative.
  const causes: { full: string; short: string; base: string }[] = [];
  const seen = new Set<string>();
  for (const lead of [...incidents, ...rollout, ...radar]) {
    if (used.has(lead.id)) continue;
    used.add(lead.id);
    let tail = "";
    let shortTail = "";
    if (lead.kind === "rollout") {
      const at = stamp(model.rollout?.schedule.template, now, context);
      if (model.rollout?.phase === "ready" && at) tail = ` before the ${at} template sync`;
      shortTail = tail;
    } else if (lead.kind === "radar") {
      if (dueAtSync(lead, model)) {
        tail = next ? ` before the ${next} sync` : " before the next sync";
      }
      shortTail = tail;
    } else {
      const follow = followers(lead, radar).filter((r) => !used.has(r.id));
      for (const f of follow) used.add(f.id);
      if (follow.length > 0) {
        const scopes = follow.map((f) => f.scope);
        const verb = lead.kind === "halt" ? "halts" : "follows";
        const agree = scopes.length === 1 ? verb : verb.slice(0, -1);
        const queued = follow.some((f) => dueAtSync(f, model));
        const at = next && queued ? ` at ${next}` : "";
        tail = ` before ${list(scopes)} ${agree}${at}`;
        shortTail = ` before ${firstAndMore(scopes)} ${agree}${at}`;
      }
    }
    const full = `${clause(lead)}${tail}`;
    if (seen.has(full)) continue;
    seen.add(full);
    causes.push({
      full: sentence(full),
      short: sentence(`${clause(lead, true)}${shortTail}`),
      base: sentence(clause(lead, true)),
    });
  }
  if (causes.length > 0) {
    const headline = (take: number, form: "full" | "short" | "base") => {
      const more = causes.length - take;
      const said = causes.slice(0, take).map((c) => c[form]);
      return [...said, ...(more > 0 ? [`${plural(more, "more cause")} below.`] : [])].join(" ");
    };
    const two = Math.min(causes.length, HEADLINE_CAUSES);
    return fitHeadline([
      headline(two, "full"),
      headline(two, "short"),
      headline(1, "short"),
      headline(two, "base"),
      headline(1, "base"),
    ]);
  }
  const p1 = model.queue.counts.p1;
  if (p1 > 0) return `${plural(p1, "decision")} ${p1 === 1 ? "waits" : "wait"} on you.`;
  if (ready > 0) {
    return `Nothing is broken. ${plural(ready, "PR")} ${ready === 1 ? "is" : "are"} ready for review.`;
  }
  return next ? `Nothing needs you. Next sync at ${next}.` : "Nothing needs you.";
}

function stoppedFor(model: Model, lines: readonly LineModel[], now: Date): string | undefined {
  const scopes = new Set(lines.map((l) => l.fork.id));
  const since = model.queue.items
    .filter((i) => i.incident && scopes.has(i.scope) && i.since)
    .map((i) => Date.parse(i.since as string))
    .filter(Number.isFinite);
  if (since.length === 0) return undefined;
  const oldest = new Date(Math.min(...since)).toISOString();
  const ms = now.getTime() - Date.parse(oldest);
  return ms >= DAY_MS ? plural(Math.floor(ms / DAY_MS), "day") : age(oldest, now);
}

function environmentSentence(model: Model, now: Date, context: CoreContext): string | undefined {
  const { deployable, inflight, recent } = model.stack;
  const app = context.words === "app";
  if (inflight) {
    const kind = inflight.run.kind;
    return `${/^[aeiou]/.test(kind) ? "An" : "A"} ${kind} is running on the environment.`;
  }
  if (deployable.state === "no") {
    return app
      ? "The environment is in maintenance."
      : sentence(`The environment is held: ${deployable.reason}`);
  }
  if (deployable.state !== "yes") return undefined;
  const failedToday = recent.some(
    (v) => v.failedAt && now.getTime() - Date.parse(v.run.createdAt) < DAY_MS,
  );
  return `The environment is ${app ? "ready" : "deployable"}${failedToday ? " again" : ""}.`;
}

function summaryOf(
  model: Model,
  focusable: readonly QueueItem[],
  ready: number,
  doctor: DoctorView,
  now: Date,
  context: CoreContext,
): string {
  const parts: string[] = [];
  if (doctor.state === "partial" && doctor.problems[0]) parts.push(sentence(problemText(doctor)));
  const stopped = stoppedLines(model);
  if (stopped.length > 0) {
    const span = stoppedFor(model, stopped, now);
    const who =
      stopped.length === 1
        ? `${stopped[0]?.fork.id} has`
        : `${plural(stopped.length, "fork")} have`;
    parts.push(`${cap(who)} been stopped${span ? ` for ${span}` : ""}.`);
  }
  if (!focusable.some((i) => ENVIRONMENT.has(i.kind))) {
    const env = environmentSentence(model, now, context);
    if (env) parts.push(env);
  }
  if (ready > 0 && focusable.length > 0) {
    parts.push(`${plural(ready, "PR")} ${ready === 1 ? "is" : "are"} ready for review.`);
  }
  return parts.join(" ");
}

function problemText(doctor: DoctorView): string {
  return (doctor.problems[0] ?? "").replace(/^⚠\s*/, "");
}

function envFact(model: Model, now: Date, context: CoreContext): BriefFact {
  const { stack } = model;
  const env: BriefFact = {
    label: "Environment",
    figure: stack.running?.version ?? stack.declared ?? "?",
    sub: "deployability unread",
    tone: "neutral",
  };
  if (stack.inflight) {
    env.sub = `${stack.inflight.run.kind} running${stack.inflight.current ? ` · at ${stack.inflight.current}` : ""}`;
    env.tone = "warn";
  } else if (stack.deployable.state === "yes") {
    const at = stamp(stack.running?.at, now, context);
    env.sub = `deployable${at ? ` · green at ${at}` : ""}`;
    env.tone = "ok";
  } else if (stack.deployable.state === "no") {
    env.sub = `held · ${stack.deployable.reason}`;
    env.tone = "bad";
  }
  if (stack.declared && stack.running && stack.declared !== stack.running.version) {
    env.sub += ` · declares ${stack.declared}`;
  }
  return env;
}

// Forks verified on osdu-spi main over every fork, the count the strip and the Template place
// show (PS-18); adoption of the latest release is the second line. A fork whose
// position was not read stays in the count and is named as not read yet.
function templateFact(model: Model): BriefFact {
  const { template, rollout } = model;
  const tag = template.latestTag;
  const verified = template.verified;
  const total = template.rows.length;
  const unread = total - template.read;
  const all = total > 0 && verified === total;
  const waiting = rollout && rollout.phase !== "done" ? rollout.reaching : 0;
  const release = tag ? `${template.onRelease} of ${total} on ${tag}` : undefined;
  return {
    label: template.head
      ? `Template · main ${short(template.head.sha)}`
      : `Template ${template.headLabel}`,
    figure: total > 0 && template.read === 0 ? "?" : `${verified} of ${total}`,
    sub: [
      "on main",
      unread > 0 ? `${unread} not read yet` : undefined,
      waiting > 0
        ? `${plural(waiting, "change")} ${waiting === 1 ? "reaches" : "reach"} the forks`
        : all
          ? "nothing waiting to roll out"
          : undefined,
      release,
    ]
      .filter(Boolean)
      .join(" · "),
    tone: all ? "ok" : waiting > 0 ? "warn" : "neutral",
  };
}

function rank(item: QueueItem): number {
  const within =
    item.incident || item.kind === "rollout"
      ? 0
      : item.kind === "radar"
        ? 1
        : item.cls === "PORT"
          ? 3
          : 2;
  return item.rung * 10 + within;
}

function evidenceOf(items: readonly QueueItem[]): Link[] {
  const out: Link[] = [];
  const urls = new Set<string>();
  const add = (label: string, url: string) => {
    if (urls.has(url)) return;
    urls.add(url);
    out.push({ label, url, kind: linkKind(url) });
  };
  for (const item of items) {
    if (item.kind === "port" || item.kind === "approvals") {
      for (const e of item.effects) if (e.url) add(e.text.split(" ")[0] ?? e.text, e.url);
      continue;
    }
    for (const f of item.cause) {
      if (!f.url || f.label === "match" || f.label === "filter" || f.label === "repository")
        continue;
      add(`${f.label} ${f.value.split(" · ")[0]}`, f.url);
    }
    for (const e of item.effects) if (e.url) add("run", e.url);
  }
  return out.slice(0, 4);
}

function exposure(model: Model, item: QueueItem): string[] {
  const entries = new Set(item.halt?.entries ?? []);
  const verdicts = model.radar.services[item.scope]?.certain ?? [];
  const out = new Set<string>();
  for (const v of verdicts) {
    if (v.bucket === "Halt" && v.entry && entries.has(v.entry)) {
      for (const f of v.elsewhere ?? []) out.add(f);
    }
  }
  return [...out];
}

function causeOf(item: QueueItem): string {
  if (item.kind === "halt") {
    const entries = list(item.halt?.entries ?? ["an entry"]);
    const code = item.halt?.code ?? fact(item, "halt") ?? "";
    return `Upstream adds ${entries}, ${HALT_PLACE[code] ?? "an entry"} the fork's filter has no rule for, so Sync Upstream stops with ${code || "a halt"}.`;
  }
  if (item.kind === "radar") {
    const values = item.effects.map((e) => e.text.replace(/ in the root pom\.xml$/, ""));
    return item.cls === "TOOLCHAIN"
      ? `Queued upstream commits move the root pom to ${list(values.length > 0 ? values : ["a new toolchain"])}.`
      : `Queued upstream commits add ${list(item.halt?.entries ?? ["an entry"])}, which the fork's filter has no rule for.`;
  }
  if (item.cls === "TOOLCHAIN") {
    const java = javaOf(item);
    const have = /JDK (\d+)/.exec(fact(item, "reason") ?? "")?.[1];
    if (java) return `Upstream requires Java ${java}${have ? `; the fork builds on ${have}` : ""}.`;
  }
  if (item.cls === "PORT") {
    return `Upstream changed ${fact(item, "tree") ?? "fork-owned code"} since the seed, and no fork PR cites the MR.`;
  }
  if (item.words) return item.words.cause;
  const reason = fact(item, "reason") ?? fact(item, "why") ?? fact(item, "status");
  return sentence(reason ?? item.text);
}

// How much of a radar item's queued lag its fork's open sync PR already holds: none when the PR is not
// proved to hold a toolchain move. A will-halt item's commits all meet the next sync, which rebuilds that
// PR and can halt again.
function splitOf(model: Model, item: QueueItem): SyncSplit | undefined {
  if (item.kind !== "radar") return undefined;
  const fork = model.upstream.forks.find((f) => f.service === item.scope);
  if (!fork) return undefined;
  const split = syncSplit(fork);
  if (item.cls === "TOOLCHAIN" ? item.heldBy !== undefined : split.next > 0) return split;
  return { held: 0, next: split.next || split.held };
}

function radarNext(
  model: Model,
  item: QueueItem,
  voice: Voice,
  words?: CoreContext["words"],
): string {
  const pr = splitOf(model, item)?.pr;
  if (pr === undefined || item.cls !== "TOOLCHAIN")
    return sentence(nextText(item, [], voice, words));
  const value = fact(item, "value") ?? "the toolchain move";
  const java = /^Java (\d+)$/.exec(value)?.[1];
  return java
    ? `Move the fork's Java pin to ${java} before merging sync PR #${pr}.`
    : `Absorb ${value} on the fork before merging sync PR #${pr}.`;
}

function waitingOn(item: QueueItem): string[] {
  const texts = item.effects.map((e) => e.text);
  const held = fact(item, "held");
  return texts.length === 0 && held ? [held] : texts;
}

// Only the stack names open work waiting on it now; past attempts and other effects prove no wait.
function blocksOf(item: QueueItem): FocusItem["blocks"] {
  const count = item.kind === "stack" ? item.blocks : 0;
  return count > 0 ? { count, text: `blocks ${count}` } : undefined;
}

function effectOf(
  item: QueueItem,
  stuck: readonly QueueItem[],
  next: string | undefined,
  split: SyncSplit | undefined,
): string {
  if (item.kind === "approvals") {
    const prs = item.effects.map((e) => e.text.split(" ")[0] ?? e.text);
    return `${list(prs)} cannot run their checks until a maintainer approves them.`;
  }
  if (item.kind === "radar") {
    const queued = Number(/(\d+) commits? queued/.exec(item.text)?.[1] ?? split?.next);
    const java = javaOf(item);
    const like =
      item.cls === "TOOLCHAIN"
        ? stuck.find((s) => s.cls === "TOOLCHAIN" && javaOf(s) === java)
        : undefined;
    const commits = queued > 0 ? plural(queued, "commit") : "Queued commits";
    const at = `at the ${next ?? "next"} sync`;
    return [
      split?.pr === undefined
        ? `${commits} reach the fork ${at}.`
        : split.next > 0
          ? `${plural(split.held, "commit")} wait in sync PR #${split.pr}; ${split.next} more reach the fork ${at}.`
          : `${plural(split.held, "commit")} wait in sync PR #${split.pr} and reach the fork when it merges.`,
      like ? `${cap(whose(like.scope))} sync PR failed on the same move.` : undefined,
    ]
      .filter(Boolean)
      .join(" ");
  }
  const texts = waitingOn(item);
  return texts.length > 0 ? texts.slice(0, 3).map(sentence).join(" ") : "Nothing else waits on it.";
}

function describe(
  model: Model,
  item: QueueItem,
  stuck: readonly QueueItem[],
  nextAt: string | undefined,
  now: Date,
): { title: string; sub: string } {
  const ago = age(item.since, now);
  if (item.kind === "halt") {
    const lacking = exposure(model, item).length;
    return {
      title: `Sync halted on ${list(item.halt?.entries ?? ["an entry"])}`,
      sub: [
        item.note?.replace(" behind", " held"),
        ago,
        lacking > 0 ? `the same entry is missing from ${lacking} other filters` : undefined,
      ]
        .filter(Boolean)
        .join(" · "),
    };
  }
  if (item.kind === "radar") {
    const java = javaOf(item);
    const like =
      item.cls === "TOOLCHAIN"
        ? stuck.find((s) => s.cls === "TOOLCHAIN" && javaOf(s) === java)
        : undefined;
    const split = splitOf(model, item);
    const queued = Number(/(\d+) commits? queued/.exec(item.text)?.[1] ?? split?.next);
    const held = split?.pr !== undefined ? split : undefined;
    const value = fact(item, "value") ?? "a toolchain move";
    const entries = item.halt?.entries ?? ["an entry"];
    const halts = fitHeadline([
      `Next sync halts on ${list(entries)}`,
      `Next sync halts on ${firstAndMore(entries)}`,
    ]);
    const carrier = !held
      ? "Next sync carries"
      : held.next > 0
        ? `Sync PR #${held.pr} and the next sync carry`
        : `Sync PR #${held.pr} carries`;
    return {
      title: item.cls === "TOOLCHAIN" ? `${carrier} ${value}` : halts,
      sub: [
        item.cls !== "TOOLCHAIN" && entries.length > 1 && !halts.endsWith(list(entries))
          ? `entries ${list(entries)}`
          : undefined,
        ...(held
          ? [
              `${plural(held.held, "commit")} in sync PR #${held.pr}`,
              held.next > 0
                ? `${held.next} more ${nextAt ? `at ${nextAt}` : "at the next sync"}`
                : undefined,
            ]
          : [
              queued > 0 ? `${plural(queued, "commit")} queued` : undefined,
              nextAt ? `syncs at ${nextAt}` : undefined,
            ]),
        like ? `expected to fail the way ${whose(like.scope)} did` : undefined,
      ]
        .filter(Boolean)
        .join(" · "),
    };
  }
  if (item.kind === "port") {
    return {
      title: `${plural(item.effects.length, "upstream MR")} not ported`,
      sub: [fact(item, "tree"), ago].filter(Boolean).join(" · "),
    };
  }
  if ((item.kind === "template-pr" || item.kind === "stack-release" || item.kind === "bump") && item.prClass && item.prTitle) {
    const row = programPrRow(item.prClass, item.prTitle);
    const rest = item.text.split(" · ").slice(1);
    return {
      title: row.what,
      sub: [...rest, item.note?.replace(" behind", " held"), ago].filter(Boolean).join(" · "),
    };
  }
  const [lead = item.text, ...rest] = item.text.split(" · ");
  // A PR title carries its own colons, so only a sentence of the rib's is cut at one.
  const cut = item.kind === "template-pr" || item.kind === "stack-release" || item.kind === "bump" ? null : /: |; /.exec(lead);
  const head = cut ? lead.slice(0, cut.index) : lead;
  const tail = cut ? lead.slice(cut.index + 2) : undefined;
  return {
    title: cap(clip(head, TITLE_MAX)),
    sub: [tail, ...rest, item.note?.replace(" behind", " held"), ago].filter(Boolean).join(" · "),
  };
}

// A rollout waits on the system while the environment holds it, or while it has nothing to review
// and no lane to start in.
function rolloutActor(r: NonNullable<Model["rollout"]>): Actor {
  const blocked =
    r.next === "wait" || (r.next === "start" && r.dispatchNext.slice(0, r.lanes.room).length === 0);
  return r.next === "env" || (blocked && r.reviews.length === 0) ? "system" : "operator";
}

function focusOf(
  model: Model,
  focusable: readonly QueueItem[],
  nextAt: string | undefined,
  now: Date,
  voice: Voice,
  context: CoreContext,
): FocusItem[] {
  const next = clock(nextAt, context);
  const ordered = [...focusable].sort((a, b) => rank(a) - rank(b));
  const stuck = ordered.filter((i) => i.incident);
  const ports = ordered.filter((i) => i.cls === "PORT");
  const out: FocusItem[] = [];
  for (const item of ordered) {
    if (item.cls === "PORT" && ports.length > 1) {
      if (item !== ports[0]) continue;
      const owed = ports.reduce((n, p) => n + p.effects.length, 0);
      out.push({
        origin: itemOrigin(item),
        id: item.id,
        ids: ports.map((p) => p.id),
        rung: item.rung,
        cls: "PORT",
        scope: plural(ports.length, "fork"),
        title: `${plural(owed, "upstream provider change")} not ported`,
        sub: ports.map((p) => `${p.scope} ${p.effects.length}`).join(" · "),
        cause:
          "Upstream merged changes to fork-owned provider and test trees since each fork's seed, and no fork PR cites them.",
        effect: `Until each MR is ported, ${list(ports.map((p) => p.scope))} drift from upstream.`,
        next: sentence(nextText(item, [], voice)),
        verb: verbOf(item),
        evidence: evidenceOf(ports),
        actor: nextActor(item),
      });
      continue;
    }
    if (item.kind === "rollout" && model.rollout) {
      const w = rolloutWords(model.rollout, now, context);
      out.push({
        origin: itemOrigin(item),
        id: item.id,
        ids: [item.id],
        rung: item.rung,
        cls: itemClass(item),
        scope: item.scope,
        title: w.title,
        sub: w.sub,
        cause: w.cause,
        effect: w.effect,
        next: w.next,
        verb: w.verb,
        evidence: evidenceOf([item]),
        actor: rolloutActor(model.rollout),
        more: [
          { label: "Plan", text: w.plan },
          ...(w.watch ? [{ label: "Watch", text: w.watch }] : []),
          ...(w.reaches ? [{ label: "Reaches", text: w.reaches }] : []),
        ],
      });
      continue;
    }
    const { title, sub } = describe(model, item, stuck, nextAt, now);
    const ago = age(item.since, now);
    const blocks = blocksOf(item);
    const split = splitOf(model, item);
    const subject = subjectOf(model, item, split?.pr);
    const blockedBy = blockerOf(model, item, focusable);
    out.push({
      origin: itemOrigin(item),
      id: item.id,
      ids: [item.id],
      rung: item.rung,
      cls: itemClass(item),
      scope: item.scope,
      title,
      sub,
      cause: causeOf(item),
      effect: effectOf(item, stuck, next, split),
      next: radarNext(model, item, voice, context.words),
      verb: verbOf(item),
      evidence: evidenceOf([item]),
      ...(ago ? { age: ago } : {}),
      ...(blocks ? { blocks } : {}),
      actor: nextActor(item),
      ...(subject ? { subject } : {}),
      ...(blockedBy ? { blockedBy } : {}),
    });
  }
  return out;
}

export interface Gap {
  have: string;
  need: string;
}

// A queue item or MR in the same cause on another fork, for the inspector to step to.
export interface Related {
  text: string;
  state: string;
  inspect?: string;
  url?: string;
}

// One item as the inspector says it: the console's words plus what only fits a drawer.
export interface Reading {
  title: string;
  sub: string;
  cause: string;
  effect: string;
  next: string;
  gap?: Gap;
  related: Related[];
}

// What the fork has against what upstream now needs, when the item names both.
function gapOf(item: QueueItem): Gap | undefined {
  if (item.cls !== "TOOLCHAIN") return undefined;
  const need = javaOf(item);
  const have = /JDK (\d+)/.exec(fact(item, "reason") ?? "")?.[1];
  return need && have ? { have: `Java ${have}`, need: `Java ${need}` } : undefined;
}

function themeHas(t: Theme, item: QueueItem): boolean {
  const forks = [...t.certain, ...t.possible].map((f) => f.fork);
  if (!forks.includes(item.scope)) return false;
  switch (t.kind) {
    case "halt":
      return (item.halt?.entries ?? []).includes(t.title);
    case "toolchain": {
      const java = javaOf(item);
      return item.cls === "TOOLCHAIN" && !!java && t.title === `Java ${java}`;
    }
    case "port":
      return item.cls === "PORT";
    default:
      return false;
  }
}

const THEME_ITEMS: Readonly<Partial<Record<ThemeKind, string[]>>> = Object.freeze({
  halt: ["halt", "radar"],
  toolchain: ["gate1", "radar"],
  port: ["port"],
});

function relatedOf(model: Model, item: QueueItem, themes: readonly Theme[]): Related[] {
  const ids = new Set(model.queue.items.map((i) => i.id));
  const out: Related[] = [];
  for (const t of themes) {
    if (!themeHas(t, item)) continue;
    for (const f of [...t.certain, ...t.possible]) {
      if (f.fork === item.scope || out.some((r) => r.text === f.fork)) continue;
      const own = THEME_ITEMS[t.kind]
        ?.map((k) => `${k}:${f.fork}`)
        .find((id) => ids.has(id) && id !== item.id);
      out.push({
        text: f.fork,
        state: f.state,
        ...(f.inspect ? { inspect: f.inspect } : own ? { inspect: own } : {}),
        ...(f.url ? { url: f.url } : {}),
      });
    }
  }
  return out;
}

export function readItem(model: Model, item: QueueItem, now: Date | undefined = undefined, context: CoreContext): Reading {
  now ??= context.clock.now();
  if (item.kind === "rollout" && model.rollout) {
    const w = rolloutWords(model.rollout, now, context);
    return {
      title: w.title,
      sub: w.sub,
      cause: w.cause,
      effect: w.effect,
      next: w.next,
      related: [],
    };
  }
  const nextAt = syncAt(now);
  const next = clock(nextAt, context);
  const stuck = model.queue.items.filter((i) => i.incident).sort((a, b) => rank(a) - rank(b));
  const { title, sub } = describe(model, item, stuck, nextAt, now);
  const themes = themesOf(model, now, next);
  const gap = gapOf(item);
  return {
    title,
    sub,
    cause: causeOf(item),
    effect: effectOf(item, stuck, next, splitOf(model, item)),
    next: radarNext(model, item, context.voice),
    ...(gap ? { gap } : {}),
    related: relatedOf(model, item, themes),
  };
}

// PRs ready for review: a release or template set counts each PR it holds.
function readyCount(model: Model): number {
  return model.queue.items
    .filter((item) => item.rung === 2)
    .reduce((n, item) =>
      n + (item.kind === "releases" || item.kind === "template-set" ? item.effects.length : 1), 0);
}

function addFork(list: ThemeFork[], fork: ThemeFork): void {
  if (!list.some((f) => f.fork === fork.fork)) list.push(fork);
}

function mrState(v: Verdict): ThemeFork["state"] {
  return v.mr ? `open MR !${v.mr.iid}${v.mr.draft ? " (draft)" : ""}` : "open MR";
}

function mrFork(fork: string, v: Verdict): ThemeFork {
  return {
    fork,
    state: mrState(v),
    ...(v.mr ? { url: v.mr.url, inspect: `mr:${fork}:${v.mr.iid}` } : {}),
  };
}

function haltThemes(model: Model, now: Date, next: string | undefined): Theme[] {
  const byKey = new Map<string, Theme & { haltedAt?: string }>();
  const theme = (map: string, entry: string) => {
    const key = `halt:${map}:${entry}`;
    let t = byKey.get(key);
    if (!t) {
      t = {
        id: key,
        kind: "halt",
        title: entry,
        sub: "",
        certain: [],
        possible: [],
        exposed: [],
        tone: "warn",
        next: "",
      };
      byKey.set(key, t);
    }
    return t;
  };
  for (const [fork, svc] of Object.entries(model.radar.services)) {
    const line = model.lines.find((l) => l.fork.id === fork);
    for (const v of svc.certain) {
      if (v.bucket !== "Halt" || !v.map || !v.entry) continue;
      const t = theme(v.map, v.entry);
      const halted = line?.halt;
      if (halted) {
        t.tone = "bad";
        if (!t.haltedAt || halted.issue.createdAt < t.haltedAt) t.haltedAt = halted.issue.createdAt;
      }
      addFork(t.certain, {
        fork,
        state: halted
          ? `halted ${age(halted.issue.createdAt, now) ?? ""}`.trim()
          : "next sync halts",
        url: halted?.issue.url ?? v.commit?.url,
      });
      for (const f of v.elsewhere ?? []) if (!t.exposed.includes(f)) t.exposed.push(f);
    }
    for (const v of svc.possible) {
      if (v.bucket !== "Halt" || !v.map || !v.entry) continue;
      addFork(theme(v.map, v.entry).possible, mrFork(fork, v));
    }
  }
  const out: Theme[] = [];
  for (const t of byKey.values()) {
    if (t.certain.length === 0 && t.possible.length < 2) continue;
    const named = new Set([...t.certain, ...t.possible].map((f) => f.fork));
    const lacking = t.exposed.length;
    t.exposed = t.exposed.filter((f) => !named.has(f));
    const halted = t.certain.filter((f) => f.state.startsWith("halted")).map((f) => f.fork);
    const queued = t.certain.filter((f) => !f.state.startsWith("halted")).map((f) => f.fork);
    t.sub = [
      halted.length > 0 ? `halted: ${list(halted)}` : undefined,
      queued.length > 0 ? `halts at the next sync: ${list(queued)}` : undefined,
      lacking > 0
        ? `${plural(lacking, "other filter")} ${lacking === 1 ? "lacks" : "lack"} it`
        : undefined,
      t.possible.length > 0
        ? `open MRs bring it to ${list(t.possible.map((f) => f.fork))}`
        : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    t.next = `Add a rule for ${t.title} to every fork's .github/upstream-filter.yml${halted.length > 0 ? `, starting with ${list(halted)}` : ""}.`;
    t.when = t.haltedAt
      ? age(t.haltedAt, now)
      : queued.length > 0 && next
        ? `at ${next}`
        : undefined;
    const { haltedAt: _, ...theme } = t;
    out.push(theme);
  }
  return out;
}

function toolchainThemes(model: Model, now: Date, next: string | undefined): Theme[] {
  const byValue = new Map<string, Theme & { blockedAt?: string; owed?: boolean }>();
  const theme = (value: string) => {
    let t = byValue.get(value);
    if (!t) {
      t = {
        id: `toolchain:${value}`,
        kind: "toolchain",
        title: value,
        sub: "",
        certain: [],
        possible: [],
        exposed: [],
        tone: "warn",
        next: "",
      };
      byValue.set(value, t);
    }
    return t;
  };
  for (const scope of toolchainScopes(model.radar)) {
    const t = theme(scope.value);
    for (const { fork, verdict: v } of scope.certain) {
      const holding = model.upstream.forks.find((f) => f.service === fork && f.syncPr?.folds?.includes(scope.value));
      const line = model.lines.find((l) => l.fork.id === fork);
      const red = line?.pill.kind === "blocked" ? line.syncPr : undefined;
      if (red) {
        t.tone = "bad";
        if (!t.blockedAt || red.pr.createdAt < t.blockedAt) t.blockedAt = red.pr.createdAt;
      }
      addFork(t.certain, {
        fork,
        state: red
          ? `blocked · PR #${red.pr.number}`
          : line?.halt || model.upstream.held.some((held) => held.service === fork) || model.stoppedForks.includes(fork)
            ? "held · sync cannot carry it"
            : holding?.syncPr
              ? `in sync PR #${holding.syncPr.number}`
              : `queued${next ? ` · syncs at ${next}` : ""}`,
        url: red?.pr.url ?? holding?.syncPr?.url ?? v.commit?.url,
      });
      if (!holding) t.owed = true;
    }
    for (const { fork, verdict } of scope.possible) addFork(t.possible, mrFork(fork, verdict));
  }
  const out: Theme[] = [];
  for (const t of byValue.values()) {
    t.possible = t.possible.filter((p) => !t.certain.some((c) => c.fork === p.fork));
    if (t.certain.length === 0 && t.possible.length < 2) continue;
    const blocked = t.certain.filter((f) => f.state.startsWith("blocked")).map((f) => f.fork);
    const queued = t.certain.filter((f) => f.state.startsWith("queued")).map((f) => f.fork);
    const held = t.certain.filter((f) => f.state.startsWith("held")).map((f) => f.fork);
    const inPrs = t.certain.filter((f) => f.state.startsWith("in sync PR")).map((f) => f.fork);
    const action = t.certain.length > 0 && !t.owed
      ? `Review the sync PRs that hold ${t.title}`
      : t.title.startsWith("Java ")
      ? `Move one fork's Java pin to ${t.title.replace(/^Java /, "")} and repeat it for the others`
      : `Absorb ${t.title} on the forks`;
    t.next = `${action}${queued.length > 0 ? " before the next sync carries it" : ""}.`;
    t.sub = [
      blocked.length > 0 ? `blocked: ${list(blocked)}` : undefined,
      held.length > 0 ? `held: ${list(held)}` : undefined,
      queued.length > 0 ? `queued: ${list(queued)}` : undefined,
      inPrs.length > 0 ? `in sync PRs: ${list(inPrs)}` : undefined,
      t.possible.length > 0 ? `open MRs: ${list(t.possible.map((f) => f.fork))}` : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    const when = queued.length > 0 && next ? `at ${next}` : t.blockedAt ? age(t.blockedAt, now) : undefined;
    if (when) t.when = when;
    const { blockedAt: _, owed: _owed, ...theme } = t;
    out.push(theme);
  }
  return out;
}

function portTheme(model: Model, now: Date): Theme | undefined {
  const certain: ThemeFork[] = [];
  let oldest: string | undefined;
  let owed = 0;
  for (const [fork, svc] of Object.entries(model.radar.services)) {
    const list = svc.ports?.owed ?? [];
    const head = list[0];
    if (!head) continue;
    owed += list.length;
    certain.push({ fork, state: `${list.length} owed`, url: head.url });
    for (const mr of list) if (!oldest || mr.mergedAt < oldest) oldest = mr.mergedAt;
  }
  if (certain.length === 0) return undefined;
  return {
    id: "port",
    kind: "port",
    title: "Provider changes to port",
    sub: `${plural(owed, "merged MR")} · ${certain.map((c) => `${c.fork} ${c.state.split(" ")[0]}`).join(", ")}`,
    certain,
    possible: [],
    exposed: [],
    when: age(oldest, now),
    tone: "neutral",
    next: "Port each MR into its fork-owned tree and cite the MR URL in the PR body.",
  };
}

function rolloutTheme(model: Model, now: Date): Theme | undefined {
  const { template } = model;
  const tag = template.latestTag;
  const rows = template.rows.filter((r) => r.pr && (!tag || r.target === tag));
  if (rows.length === 0) return undefined;
  const green = rows.filter((r) => r.verdict === "green").length;
  const approved = rows.filter((r) => r.ready).length;
  const set = model.queue.items.find((i) => i.kind === "template-set");
  const total = template.rows.length;
  const unread = total - template.read;
  return {
    id: "rollout",
    kind: "rollout",
    title: `Template ${tag ?? template.headLabel}`,
    sub: [
      `${plural(rows.length, "sync PR")}${green === rows.length ? " green" : ""}, ${approved > 0 ? `${approved} approved` : "review required"}`,
      `${template.onRelease} of ${total} adopted`,
      unread > 0 ? `${unread} not read yet` : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
    certain: rows.map((r) => ({
      fork: r.service,
      state: `PR #${r.pr?.number} ${r.verdict ?? ""}${r.ready ? " · approved" : ""}`.trim(),
      url: r.pr?.url,
    })),
    possible: [],
    exposed: [],
    when: age(set?.since, now),
    tone: "neutral",
    next: "Review the template-sync PRs; Roll out merges the reviewed ones together.",
  };
}

function deadlineTheme(model: Model, now: Date): Theme | undefined {
  const due = model.radar.removalDue ? `${model.radar.removalDue}T00:00:00Z` : AZURE_REMOVAL_DUE;
  const left = Math.ceil((Date.parse(due) - now.getTime()) / DAY_MS);
  if (!Number.isFinite(left) || left > DEADLINE_WINDOW_DAYS) return undefined;
  const stages = { pending: 0, established: 0, "fork-only": 0 };
  const certain: ThemeFork[] = [];
  for (const [fork, svc] of Object.entries(model.radar.services)) {
    if (!svc.removal) continue;
    stages[svc.removal] += 1;
    certain.push({ fork, state: svc.removal });
  }
  return {
    id: "deadline:azure-removal",
    kind: "deadline",
    title: "Azure removal upstream",
    sub: `${stages.pending} pending · ${stages.established} established · ${stages["fork-only"]} fork-only`,
    certain,
    possible: [],
    exposed: [],
    when: left >= 0 ? `${plural(left, "day")} left` : "due",
    tone: left <= 14 ? "warn" : "neutral",
    next: "Upstream removes the Azure provider code at the deadline; forks keep their own copy.",
  };
}

function inspectOf(model: Model, t: Theme): string | undefined {
  const items = model.queue.items;
  const forks = t.certain.map((f) => f.fork);
  const first = (ids: readonly string[]) => ids.find((id) => items.some((i) => i.id === id));
  switch (t.kind) {
    case "halt": {
      const halted = t.certain.filter((f) => f.state.startsWith("halted")).map((f) => f.fork);
      return (
        first(halted.map((f) => `halt:${f}`)) ??
        items.find((i) => i.kind === "radar" && i.halt?.entries.includes(t.title))?.id
      );
    }
    case "toolchain": {
      const toolchain = new Set(items.filter((i) => i.cls === "TOOLCHAIN").map((i) => i.id));
      const ids = [...forks.map((f) => `gate1:${f}`), ...forks.map((f) => `radar:${f}`)];
      return ids.find((id) => toolchain.has(id));
    }
    case "port":
      return items.find((i) => i.kind === "port")?.id;
    case "rollout":
      return items.find((i) => i.kind === "rollout" || i.kind === "template-set")?.id;
    default:
      return undefined;
  }
}

function themesOf(model: Model, now: Date, next: string | undefined): Theme[] {
  const halts = haltThemes(model, now, next);
  const javas = toolchainThemes(model, now, next);
  const landed = (t: Theme) => t.certain.length > 0;
  return [
    ...javas.filter(landed),
    ...halts.filter(landed),
    portTheme(model, now),
    ...javas.filter((t) => !landed(t)),
    ...halts.filter((t) => !landed(t)),
    rolloutTheme(model, now),
    deadlineTheme(model, now),
  ]
    .filter((t): t is Theme => !!t)
    .map((t) => {
      const inspect = inspectOf(model, t);
      return inspect ? { ...t, inspect } : t;
    });
}

type RunLane = [EnvLane["id"] & LifecycleKind, string];
const ENV_LANES: readonly RunLane[] = Object.freeze([
  ["upgrade", "Upgrade"],
  ["refresh", "Refresh"],
  ["smoke", "Smoke"],
]);
const APP_LANES: readonly RunLane[] = Object.freeze([
  ["refresh", "Refresh"],
  ["reset", "Reset"],
  ["upgrade", "Upgrade"],
  ["smoke", "Smoke"],
]);

function envState(run: LifecycleRun): EnvState {
  if (run.status !== "completed") return "running";
  if (run.conclusion === "success") return "ok";
  return run.conclusion === "cancelled" ? "cancelled" : "failed";
}

// "env-upgrade v0.28.5 failed at provision › spi up"
function attemptLine(view: RunView): string {
  const where = view.failedAt ?? runWhere(view);
  return `${runName(view.run)} ${runResult(view.run)}${where ? ` at ${where}` : ""}`;
}

function runEvent(view: RunView, inspect: string | undefined): EnvEvent {
  const run = view.run;
  const state = envState(run);
  const end = runEnd(view);
  const took = span(Date.parse(end ?? run.updatedAt) - Date.parse(run.createdAt));
  let detail: string;
  if (state === "ok") detail = `green in ${took ?? "?"}`;
  else if (state === "running") detail = `running${view.current ? ` · at ${view.current}` : ""}`;
  else if (state === "cancelled") {
    const where = runWhere(view);
    detail = `cancelled${took ? ` after ${took}` : ""}${where ? ` at ${where}` : ""}`;
  } else {
    const where = view.failedAt ?? runWhere(view);
    detail = `${runResult(run)}${where ? ` at ${where}` : took ? ` after ${took}` : ""}${view.reason ? `: ${view.reason}` : ""}`;
  }
  return {
    id: String(run.id),
    start: run.createdAt,
    ...(end ? { end } : {}),
    state,
    label: run.target ?? run.kind,
    detail,
    ...(inspect ? { inspect } : {}),
  };
}

function upgradeNextOf(
  { version, pr, kind }: NonNullable<Model["stack"]["next"]>,
  app: boolean,
): EnvLane["next"] {
  return {
    version,
    pr: { number: pr.number, url: pr.url },
    text: `v${version} waits on PR #${pr.number}`,
    ...(app ? { waits: kind === "bump" ? "merge to start Upgrade" : `Upgrade to v${version} waits on it` } : {}),
  };
}

function envLanes(model: Model, from: number, now: Date, context?: CoreContext): EnvLane[] {
  const { stack, queue } = model;
  const app = context?.words === "app";
  const to = now.getTime();
  const inside = (start: number, end: number) => end >= from && start <= to;
  // The stack incident covers every attempt since the last green run.
  const item = queue.items.find((i) => i.kind === "stack");
  const covered = new Set(item ? stack.attempts.map((a) => a.run.id) : []);
  const kinds = app
    ? APP_LANES.filter(([id]) => id !== "reset" || !stack.unread.includes("reset"))
    : ENV_LANES;
  const lanes: EnvLane[] = kinds.map(([id, label]) => ({
    id,
    label,
    events: stack.lifecycle[id].runs
      .map(viewRun)
      .filter((view) => {
        const end = runEnd(view);
        return inside(Date.parse(view.run.createdAt), end ? Date.parse(end) : to);
      })
      .map((view) => {
        const r = view.run;
        const event = runEvent(view, covered.has(r.id) ? item?.id : undefined);
        if (!app) return event;
        const byHand = id !== "reset" && id !== "upgrade" && r.event === "workflow_dispatch";
        const trigger = runTrigger(r.event);
        const took = id === "smoke" && event.end ? span(Date.parse(event.end) - Date.parse(event.start)) : undefined;
        return {
          ...event,
          ...(took ? { label: took } : {}),
          ...(byHand ? { byHand: true as const } : {}),
          ...(trigger ? { trigger } : {}),
          ...runMeaning(id, event.state, event.label, stack.deployable.state),
        };
      }),
    ...(app && context ? laneRhythm(model, id, from, now, context) : {}),
    ...(id === "upgrade" && stack.next ? { next: upgradeNextOf(stack.next, app) } : {}),
  }));
  const open = item?.id ?? queue.items.find((i) => i.kind === "maintenance")?.id;
  const runs = [
    ...stack.lifecycle.refresh.runs, ...stack.lifecycle.upgrade.runs, ...stack.lifecycle.reset.runs,
  ];
  const holds = runs.length > 0 ? replayHolds(runs).holds : [];
  lanes.push({
    id: "holds",
    label: "Held",
    events: holds
      .filter((h) => inside(h.from, h.to ?? to))
      .map((h) => {
        const held = span((h.to ?? to) - h.from) ?? "?";
        const likely = app ? holdAttribution(runs, h.from, h.to) : undefined;
        return {
          id: String(h.from),
          start: new Date(h.from).toISOString(),
          ...(h.to !== undefined ? { end: new Date(h.to).toISOString() } : {}),
          state: "held" as const,
          label: held,
          detail:
            h.to === undefined ? `in maintenance for ${held} so far` : `in maintenance for ${held}`,
          ...(h.to === undefined && open ? { inspect: open } : {}),
          ...(likely ? { likely } : {}),
        };
      }),
  });
  return lanes;
}

// Why the environment is held when no run is working on it.
function heldReason(model: Model, now: Date, context: CoreContext): string | undefined {
  const { stack } = model;
  if (stack.inflight || stack.maintenance.state !== "set") return undefined;
  const last = stoppedAttempts(stack).at(-1);
  if (last) return attemptLine(last);
  const run = stack.maintenance.run;
  const at = stamp(stack.maintenance.since, now, context);
  return run
    ? `maintenance set${at ? ` at ${at}` : ""} by ${runName(run)}${stack.resetsUnread ? "" : ", no run in flight"}`
    : "maintenance is set";
}

function envHeadline(
  model: Model,
  lanes: readonly EnvLane[],
  held: string | undefined,
  now: Date,
  context: CoreContext,
): string {
  const { stack } = model;
  const app = context.words === "app";
  const live = stack.inflight;
  if (live) {
    const { kind, target } = live.run;
    const what =
      kind === "upgrade"
        ? `An upgrade${target ? ` to ${target}` : ""}`
        : `A ${kind}${target ? ` of ${target}` : ""}`;
    return `${what} is running${live.current ? `, at ${live.current}` : ""}.`;
  }
  if (held) return sentence(`The environment is ${app ? "in maintenance" : "held"}: ${held}`);
  if (resetsHideReady(stack)) return `Readiness is unknown; ${RESETS_UNREAD}.`;
  if (stack.deployable.state !== "yes") {
    const last = stoppedAttempts(stack).at(-1);
    return last
      ? sentence(`The environment is ${app ? "not ready" : "not deployable"}: ${attemptLine(last)}`)
      : `${app ? "Readiness" : "Deployability"} is unknown; no lifecycle run in the window says.`;
  }
  const ready = app ? "Ready" : "Deployable";
  const version = stack.running?.version ?? "?";
  const runs = lanes.filter((l) => l.id !== "holds");
  const failed = runs
    .filter((l) => l.id !== "smoke")
    .flatMap((l) => l.events)
    .filter((e) => e.state === "failed").length;
  const a = stack.availability;
  const up = a && !a.heldNow && a.since !== undefined && Number.isFinite(a.since) ? new Date(a.since).toISOString() : undefined;
  const at = stamp(up ?? stack.running?.at, now, context);
  const head = `${ready} on ${version}${at ? ` since ${at}` : ""}`;
  if (failed > 0) return `${head}, after ${plural(failed, "failed attempt")} in the last day.`;
  const smoke = runs.find((l) => l.id === "smoke")?.events.filter((e) => e.state === "failed");
  const lastSmoke = smoke?.at(-1);
  if (lastSmoke) {
    return `${head}; smoke on a fresh cluster failed${timeClause(lastSmoke.start, now, context, " at ")}.`;
  }
  const events = runs.flatMap((l) => l.events);
  const cancelled = events.filter((e) => e.state === "cancelled").length;
  if (cancelled > 0) return `${head}; ${plural(cancelled, "run")} cancelled in the last day.`;
  if (events.length === 0) return `${ready} on ${version}; no lifecycle run in the last day.`;
  return `${ready} on ${version}; every run in the last day was green.`;
}

function proofFact(model: Model, now: Date): BriefFact {
  const { lifecycle } = model.stack;
  const label = "Last proof";
  const newest = (["smoke", "refresh"] as const)
    .flatMap((kind) => {
      const run = lifecycle[kind].runs
        .filter((r) => r.status === "completed" && r.conclusion === "success")
        .at(-1);
      return run ? [{ kind, run }] : [];
    })
    .sort((a, b) => Date.parse(b.run.updatedAt) - Date.parse(a.run.updatedAt))[0];
  if (!newest) {
    return {
      label,
      figure: "?",
      sub: `no green smoke or refresh in ${HISTORY_DAYS} days`,
      tone: "neutral",
    };
  }
  const { kind, run } = newest;
  const stat = lifecycle[kind];
  return {
    label,
    figure: span(Date.parse(run.updatedAt) - Date.parse(run.createdAt)) ?? "?",
    sub: [
      kind === "smoke" ? "smoke · fresh cluster" : "refresh · in place",
      agoText(run.updatedAt, now),
      stat.last?.id === run.id ? streakText(stat) : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
    tone: "ok",
  };
}

function envFacts(
  model: Model,
  env: BriefFact,
  held: string | undefined,
  now: Date,
  context: CoreContext,
): BriefFact[] {
  const { stack } = model;
  const running: BriefFact = { ...env, label: "Running" };
  const declares = running.sub.match(/ · declares \S+$/)?.[0] ?? "";
  const stopped = stoppedAttempts(stack).at(-1);
  const app = context.words === "app";
  if (app) running.sub = running.sub.replace(/^deployability\b/, "readiness").replace(/^deployable\b/, "ready");
  if (held) {
    running.sub = `${app ? "in maintenance" : "held"} · ${held}${declares}`;
    running.tone = "bad";
  } else if (
    !stack.inflight && stack.deployable.state !== "yes" && !resetsHideReady(stack) && stopped
  ) {
    running.sub = `${app ? "not ready" : "not deployable"} · ${attemptLine(stopped)}${declares}`;
    running.tone = "bad";
  }
  const d = deployableWords(model, now, context);
  const heldNow = stack.availability?.heldNow ?? false;
  const deployable: BriefFact = {
    label: d.label,
    figure: d.figure ?? "?",
    sub: d.sub,
    tone: heldNow ? (stack.inflight ? "warn" : "bad") : "neutral",
  };
  return [running, deployable, proofFact(model, now)];
}

function environmentOf(
  model: Model,
  env: BriefFact,
  now: Date,
  context: CoreContext,
  evidence?: { facts: Facts; reads: SweepReads },
): Environment {
  const day = now.getTime() - DAY_MS;
  const from = environmentFrom(now, context);
  const lanes = envLanes(model, from, now, context);
  const held = heldReason(model, now, context);
  const dayLanes = from === day ? lanes : envLanes(model, day, now, context);
  const ownOpen = evidence
    ? environmentOwnOpen(model, evidence.facts, evidence.reads, context.stackRepo)
    : undefined;
  return {
    headline: envHeadline(model, dayLanes, held, now, context),
    facts: envFacts(model, env, held, now, context),
    ...(ownOpen === 0 ? { ownEmpty: true as const } : {}),
    ...(ownOpen ? { ownIssues: ownOpen } : {}),
    deployable: model.stack.deployable.state,
    lanes,
    from: new Date(from).toISOString(),
    to: now.toISOString(),
    ...(context.words === "app" ? { days: environmentDays(from, now, context) } : {}),
    ...(context.words === "app" ? environmentUsage(model, lanes, from, now, context) : {}),
  };
}

// The briefing's themes without the rest of the briefing.
export function briefThemes(model: Model, now: Date, context?: Pick<CoreContext, "timeStyle">): Theme[] {
  return model.measured ? themesOf(model, now, clock(syncAt(now), context)) : [];
}

// Pure: the same model, doctor and clock always write the same briefing.
export function buildBriefing(
  model: Model,
  doctor: DoctorView,
  now: Date | undefined = undefined,
  context: CoreContext,
  evidence?: { facts: Facts; reads: SweepReads },
): Briefing {
  now ??= context.clock.now();
  const nextIso = syncAt(now);
  const next = clock(nextIso, context);
  const base = { sweptAt: model.sweptAt, nextSyncAt: nextIso, doctor };
  if (!model.measured) {
    const { activity: _activity, ...usage } =
      context.words === "app" ? environmentUsage(model, [], environmentFrom(now, context), now, context) : {};
    const headline =
      doctor.state === "dark"
        ? sentence(problemText(doctor) || "GitHub cannot be read")
        : "The first sweep has not finished.";
    return {
      ...base,
      headline,
      summary: "",
      focus: [],
      rest: [],
      themes: [],
      horizon: upstreamHorizon(model, headline),
      flow: upstreamView(model.upstream, now, context.voice, context),
      environment: {
        headline,
        facts: [],
        deployable: "unknown",
        lanes: [],
        from: new Date(environmentFrom(now, context)).toISOString(),
        to: now.toISOString(),
        ...usage,
      },
      repositories: { headline, facts: [], rows: [] },
    };
  }
  const focusable = model.queue.items.filter(
    (item) => item.rung <= 1,
  );
  const ready = readyCount(model);
  const focus = focusOf(model, focusable, nextIso, now, context.voice, context);
  const themes = themesOf(model, now, next);
  const headline =
    doctor.state === "dark"
      ? `${sentence(problemText(doctor) || "GitHub cannot be read")} Figures are from the last good read.`
      : headlineOf(model, focusable, ready, next, now, context);
  return {
    ...base,
    headline,
    summary: summaryOf(model, focusable, ready, doctor, now, context),
    focus: focus.slice(0, FOCUS_MAX),
    rest: focus.slice(FOCUS_MAX),
    themes,
    horizon: upstreamHorizon(model),
    flow: upstreamView(model.upstream, now, context.voice, context),
    environment: environmentOf(model, envFact(model, now, context), now, context, evidence),
    repositories: { ...repositoriesOf(model, now), template: templateFact(model) },
  };
}
