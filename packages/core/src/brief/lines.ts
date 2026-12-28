// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayMemberStation } from "@spi-code/contracts";
import { todayWording as plain } from "@spi-code/contracts";
import { dueOf } from "../attention.js";
import { shortRepo, TEMPLATE_REPO } from "../config.js";
import type { CoreContext } from "../context.js";
import type { Facts } from "../facts.js";
import { itemEvidence, type ItemEvidence } from "../inspect/item-evidence.js";
import { prVerdict } from "../model/checks.js";
import type { Model } from "../model/index.js";
import {
  type ItemKind,
  programPrRow,
  type ProgramPrGate,
  type QueueItem,
} from "../model/queue.js";
import { inFlightReadFresh } from "../model/read-freshness.js";
import type { SweepReads } from "../sweep/index.js";
import { age, plural, short } from "../util.js";
import type { FocusItem, Link } from "./index.js";
import { sentenceHeadline } from "./headline.js";
import type { LinkKind } from "./move.js";
import { pullsComplete } from "./repo-today.js";
import {
  type ClassifiedRolloutFork,
  classifyRolloutForks,
  moveStatus,
  type RolloutForkState,
  type RolloutMove,
  rolloutMove,
  rolloutTally,
} from "./rollout.js";

export interface TodayDeadline {
  at: string;
  reason: string;
}

export interface TodayMember {
  id: string;
  ids: string[];
  fork: string;
  station?: TodayMemberStation;
  home?: "line" | "environment" | "engineering" | "upstream" | "security";
  subject?: string;
  primary?: Link & { kind: LinkKind };
  since?: string;
  age?: string;
  cause: string;
  effect: string;
  steps: string[];
  blockedBy?: string;
  deadline?: TodayDeadline;
  evidence: ItemEvidence;
  /** The library bump its sync PR holds, as "brings os-core-common 10.1.0". */
  brings?: string;
  gate?: ProgramPrGate;
}

export interface TodayLine {
  id: string;
  section: "blocked" | "waiting";
  subject: string;
  headline: string;
  what?: string;
  detail?: string;
  icon?: "tag" | "bot" | "pr";
  status?: { n: number; word: string; atLeast?: boolean }[];
  forks?: string[];
  proved?: string;
  cause: string;
  effect: string;
  steps: string[];
  deadline?: TodayDeadline;
  age?: string;
  rollout?: { withoutPr: string[]; tally?: { state: RolloutForkState; forks: string[] }[] };
  members: TodayMember[];
}

export function todaySources(
  model: Model,
  items: readonly FocusItem[],
  lines: readonly TodayLine[],
) {
  const sections = new Map<string, TodayLine["section"]>();
  for (const section of ["waiting", "blocked"] as const) {
    const members = lines.filter((line) => line.section === section).flatMap((line) => line.members);
    const ids = new Set(members.flatMap((m) => [m.id, ...m.ids, ...(m.blockedBy ? [m.blockedBy] : [])]));
    const urls = [
      ...members.flatMap((m) => [m.subject, m.primary?.url]),
      ...items.filter((i) => ids.has(i.id) || i.ids.some((id) => ids.has(id)))
        .flatMap((i) => [i.subject, ...i.evidence.map((e) => e.url)]),
      ...model.queue.items.filter((q) => ids.has(q.id)).flatMap((q) =>
        [q.url, ...q.cause.map((f) => f.url), ...q.effects.map((e) => e.url)]),
    ];
    for (const url of urls) if (url) sections.set(url, section);
  }
  return sections;
}

type Item = FocusItem & { attention?: string };
type PullReads = { facts: Pick<Facts, "github" | "runs">; reads?: SweepReads };
type NonEmpty<T> = [T, ...T[]];
type ObjectMove = {
  item: Item;
  blocker?: Item;
  queued?: QueueItem;
  dependency?: string;
  member: TodayMember;
  section: TodayLine["section"];
};

function clock(at: string, context: CoreContext): string {
  if (context.timeStyle === "instant") return at;
  const date = new Date(at);
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getDay()];
  return `${day} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export const beforeSync = (at: string, context: CoreContext): TodayDeadline => ({
  at,
  reason: `Before the next upstream sync, ${clock(at, context)}`,
});

function deadlineOf(
  model: Model,
  ids: string[],
  now: Date,
  context: CoreContext,
): TodayDeadline | undefined {
  const queued = model.queue.items.filter((q) => ids.includes(q.id));
  const due = dueOf(queued, model, now);
  if (due) return beforeSync(due.at, context);
  const rollout = model.rollout;
  const at = rollout?.schedule.template;
  if (queued.some((q) => q.kind === "rollout") && at && rollout.schedule.templateOpens > 0) {
    return {
      at,
      reason: `Dispatch before ${clock(at, context)}, when the scheduled sync opens all ${rollout.schedule.templateOpens} PRs at once`,
    };
  }
  return undefined;
}

/** The object's home, independent of the other items and sources its move carries. */
function homeOf(model: Model, item: Item, context: CoreContext): TodayMember["home"] {
  if (item.cls === "SECURITY") return "security";
  if (item.id === "stack:lanes" || item.id.startsWith("lane-deploy:")) return "line";
  const kind = model.queue.items.find((queued) => queued.id === item.id)?.kind;
  if (kind === "radar" || kind === "port") return "upstream";
  if (item.scope === "osdu-spi" || item.scope === TEMPLATE_REPO ||
    item.id.startsWith("template-pr:") || item.id === "rollout" || item.id === "template-set")
    return "engineering";
  if (item.scope === "Environment" || item.scope === shortRepo(context.stackRepo)) return "environment";
  if (model.lines.some((line) => line.fork.id === item.scope)) return "line";
  return undefined;
}

const MEMBER_STATION: Partial<Record<ItemKind, TodayMemberStation>> = Object.freeze({
  halt: "upstream", radar: "upstream", "sync-run": "upstream",
  gate1: "sync",
  conflict: "integration", cascade: "integration", "cascade-missed": "integration",
  labels: "integration", gate2: "integration", "lane-deploy": "integration", lanes: "integration",
  rollout: "template", "template-pr": "template", "template-red": "template",
  "template-set": "template", "template-run": "template", "template-main": "template",
});

function objectMove(
  model: Model,
  moves: NonEmpty<Item>,
  blocker: Item | undefined,
  now: Date,
  context: CoreContext,
): ObjectMove {
  // The source-bearing object, rather than the older upstream fact carried by that object.
  const item =
    moves.find((i) => i.subject && i.evidence.some((link) => link.url === i.subject)) ?? moves[0];
  const queued = model.queue.items.find((q) => q.id === item.id);
  const first = moves.find((i) => i.cls === "TOOLCHAIN");
  const ordered = first ? [first, ...moves.filter((i) => i !== first)] : moves;
  const ids = [...new Set([...ordered.flatMap((i) => i.ids), ...(blocker?.ids ?? [])])];
  const dependency =
    first &&
    model.queue.items
      .find((q) => q.id === first.id)
      ?.cause.find((fact) => fact.label === "value")
      ?.value.split(" ")[0];
  const primary =
    item.evidence.find((link) => link.url === item.subject) ??
    item.evidence.find((link) => link.kind !== undefined && link.kind !== "other");
  const since =
    queued?.since && Number.isFinite(Date.parse(queued.since)) ? queued.since : undefined;
  const securityForks =
    item.cls === "SECURITY"
      ? item.scope.split(", ").filter((name) => model.lines.some(({ fork }) => fork.id === name))
      : [];
  const fork =
    queued?.cause.find((fact) => fact.label === "fork")?.value ??
    (securityForks.length > 1 ? plural(securityForks.length, "fork") : item.scope);
  const deadline = deadlineOf(model, ids, now, context);
  const steps = [...(blocker ? [blocker.next] : []), ...ordered.map((i) => i.next)].map(plain);
  const home = homeOf(model, item, context);
  const station = queued && MEMBER_STATION[queued.kind];
  const behind = !blocker && queued?.kind === "gate2" &&
    model.lines.find((line) => line.fork.id === fork)?.cascadePr?.pr.mergeState === "BEHIND" &&
    item.cls === "GATE";
  const brings = queued?.kind === "gate1"
    ? model.upstream.forks.find(({ service }) => service === item.scope)?.syncPr?.brings
    : undefined;
  const member: TodayMember = {
    id: item.id,
    ids,
    fork,
    ...(station ? { station } : {}),
    ...(home ? { home } : {}),
    ...(item.subject ? { subject: item.subject } : {}),
    ...(primary?.kind ? { primary: { ...primary, kind: primary.kind } } : {}),
    ...(since ? { since, age: age(since, now) } : {}),
    cause: behind ? "The integration PR needs its branch updated, then approval."
      : plain(first?.cause ?? blocker?.cause ?? item.cause),
    effect: plain(item.effect),
    steps,
    ...(blocker ? { blockedBy: blocker.id } : {}),
    ...(deadline ? { deadline } : {}),
    evidence: itemEvidence(model, ids),
    ...(brings ? { brings: `brings ${brings}` } : {}),
    ...(queued?.gate ? { gate: queued.gate } : {}),
  };
  return {
    item,
    blocker,
    queued,
    dependency,
    member,
    section: (blocker?.rung ?? Math.min(...moves.map((i) => i.rung))) === 0 ? "blocked" : "waiting",
  };
}

/** The short cause a read proved: the step a sync run failed at, or the check a sync PR fails. */
function provedOf(model: Model, move: ObjectMove): string | undefined {
  const { queued, item, blocker, dependency } = move;
  if (blocker || dependency) return undefined;
  if (queued?.kind === "sync-run") {
    const reason = queued.cause.find(({ label }) => label === "reason")?.value;
    const step = reason && / › (.+)$/.exec(reason)?.[1];
    return step ? `at ${step}` : undefined;
  }
  if (queued?.kind === "gate1" && item.cls !== "GATE") {
    const pr = model.lines.find(({ fork }) => fork.id === item.scope)?.syncPr;
    const check = pr?.failures.find(({ hidden }) => !hidden)?.check;
    return check ? `fails ${check}` : undefined;
  }
  return undefined;
}

function runsRead(model: Model, member: TodayMember, pulls?: PullReads): boolean {
  const line = model.lines.find(({ fork }) => fork.id === member.fork);
  const facts = pulls?.facts ?? { runs: {}, github: {} };
  return inFlightReadFresh("runs", line?.fork.repo, facts, pulls?.reads);
}

function groupKey(model: Model, move: ObjectMove, pulls?: PullReads): string {
  if (move.blocker) return `blocker:${move.blocker.id}:${move.queued?.kind ?? move.item.id}`;
  if (move.queued?.kind === "main")
    return runsRead(model, move.member, pulls) ? "main" : move.item.id;
  if (move.dependency)
    return `${move.queued?.kind === "radar" ? "toolchain" : "upgrade"}:${move.dependency}`;
  if (move.queued?.kind === "gate1" && move.item.cls === "GATE") return "sync-review";
  if (move.queued?.kind === "gate2") {
    const pr = model.lines.find((l) => l.fork.id === move.item.scope)?.cascadePr?.pr;
    if (pr && prVerdict(pr) !== "red" && move.item.cls === "GATE") return "release-approval";
  }
  return move.item.id;
}

type RowWords = Pick<TodayLine, "what" | "detail" | "icon" | "status" | "forks">;
type Described = Pick<TodayLine, "subject" | "headline" | "cause" | "effect" | "steps"> &
  Partial<RowWords>;

function namesOf(moves: readonly ObjectMove[]): string[] {
  const one = moves[0];
  if (one?.queued?.kind === "security") {
    const scope = one.item.scope.split(", ").filter((name) => name);
    if (scope.length) return [...new Set(scope)];
  }
  if (one?.queued?.kind === "port") {
    const ports = moves
      .flatMap(({ member }) => member.ids)
      .flatMap((id) => {
        const [, fork] = /^port:(.+)$/.exec(id) ?? [];
        return fork ? [fork] : [];
      });
    if (ports.length) return [...new Set(ports)];
  }
  return [...new Set(moves.map(({ member }) => member.fork))];
}

function describe(
  model: Model,
  moves: NonEmpty<ObjectMove>,
): Described {
  const move = moves[0];
  const { item, queued, blocker, dependency, member } = move;
  const n = moves.length;
  const subject =
    queued?.kind === "security" && /^\d+ forks$/.test(member.fork)
      ? "Security"
      : n > 1
        ? plural(n, "fork")
        : member.fork;
  const steps = n > 1 && member.steps.length < 2 ? [] : member.steps;
  const base = { subject, cause: member.cause, effect: member.effect, steps };
  const forks = namesOf(moves);
  const words = (
    what: string,
    word: string,
    detail?: string,
    count = n,
  ): RowWords => ({
    what,
    status: [{ n: count, word }],
    forks,
    ...(detail ? { detail } : {}),
  });
  const sync = (word: string, detail?: string) => words("Upstream sync", word, detail);
  const syncPr = (word: string, detail?: string) =>
    words(n === 1 ? "Sync PR" : "Sync PRs", word, detail);
  const integration = (word: string, detail?: string) =>
    words(n === 1 ? "Integration PR" : "Integration PRs", word, detail);
  if (blocker) {
    const lanes = model.queue.items.find((q) => q.id === blocker.id);
    const rerun = lanes?.kind === "lanes" && lanes.judgement?.response !== "stop";
    return {
      ...base,
      ...(queued?.kind === "gate2"
        ? integration("failing", "deploy lane")
        : syncPr("waiting", "deploy lane")),
      headline:
        queued?.kind === "gate2"
          ? "Integration PR red: its deploy lane failed"
          : "sync PR waits for its deploy lane",
      cause: plain(blocker.cause),
      effect: `${plural(n, "PR")} cannot move until the failed lanes recover.`,
      steps: rerun
        ? [
            "Re-run the failed lanes once the others drain.",
            "Approve and merge each PR once it is green.",
          ]
        : member.steps,
    };
  }
  if (dependency && queued?.kind !== "radar")
    return {
      ...base,
      ...syncPr("to upgrade", dependency),
      headline: `sync PR needs ${dependency} upgraded on the fork first`,
      cause: `The sync PRs carry upstream changes that require ${dependency} on the fork.`,
      effect: "The sync PRs wait for the fork's dependency upgrade.",
      steps: [`Upgrade ${dependency} in the fork's pom.xml.`, "Review and merge the sync PR."],
    };
  switch (queued?.kind) {
    case "halt":
      return {
        ...base,
        ...sync("halted", `no filter rule for ${queued.halt?.entries.join(", ") || "an upstream entry"}`),
        headline: `sync halted: no filter rule for ${queued.halt?.entries.join(", ") || "an upstream entry"}`,
      };
    case "sync-run": {
      const issue = queued.cause.find(({ label }) => label === "issue")?.value.match(/#\d+/)?.[0];
      return {
        ...base,
        ...sync(
          "failed",
          queued.text === "Sync failed"
            ? undefined
            : issue
              ? `halt issue ${issue}`
              : "no halt issue open",
        ),
        headline: queued.text === "Sync failed" || member.primary?.kind === "issue" ? queued.text : "sync failed",
      };
    }
    case "cascade-missed":
      return { ...base, ...words("Cascade", "didn't start"), headline: queued.text };
    case "gate1": {
      const pr = model.lines.find(({ fork }) => fork.id === item.scope)?.syncPr;
      const check = pr?.failures.find(({ hidden }) => !hidden)?.check;
      const posted = pr?.pr.checks.some(({ name, posted }) => posted && name === check);
      return {
        ...base,
        ...(item.cls === "GATE"
          ? syncPr("to review")
          : syncPr("failing", posted ? `fails ${check}` : check)),
        headline: item.cls === "GATE" ? "sync PR to review" : "sync PR has a failed check",
      };
    }
    case "gate2": {
      if (
        moves.every((m) => {
          const pr = model.lines.find((l) => l.fork.id === m.item.scope)?.cascadePr?.pr;
          return m.item.cls === "GATE" && pr && prVerdict(pr) !== "red";
        })
      ) {
        const behind = moves.every((m) =>
          model.lines.find((l) => l.fork.id === m.item.scope)?.cascadePr?.pr.mergeState === "BEHIND",
        );
        const green = moves.every((m) => {
          const pr = model.lines.find((l) => l.fork.id === m.item.scope)?.cascadePr?.pr;
          return pr && prVerdict(pr) === "green";
        });
        return {
          ...base,
          ...(integration(
            "to approve",
            behind ? "branch to update first" : undefined,
          )),
          cause: n > 1 ? "The Integration PRs need your approval." : base.cause,
          effect: n > 1 ? "Each PR merges upstream changes into the fork main." : base.effect,
          headline: behind
            ? "Integration PR needs its branch updated, then approval"
            : green
              ? "Integration PR green, ready to approve"
              : "Integration PR waits for approval",
        };
      }
      const pr = model.lines.find((l) => l.fork.id === item.scope)?.cascadePr;
      const check = pr?.failures[0]?.check;
      return {
        ...base,
        ...integration("failing", check),
        headline: check
          ? `Integration PR fails ${check}`
          : pr && prVerdict(pr.pr) === "green"
            ? "Integration PR green, ready to approve"
            : "Integration PR has a failed check",
      };
    }
    case "maintenance":
      if (queued.words && member.steps[0])
        return { ...base, headline: plain(item.title), detail: member.steps[0] };
      return {
        ...base,
        ...words("Maintenance", "blocked", "nothing is running to clear it"),
        headline: "maintenance: nothing is running to clear it",
      };
    case "lane-deploy":
      return {
        ...base,
        ...words("Environment lane", "failed"),
        headline: "lane deploy failed",
      };
    case "rollout": {
      const move = model.rollout ? rolloutMove(model.rollout) : undefined;
      return {
        ...base,
        what: "Template sync",
        status: move?.status ? [move.status] : [],
        forks: move?.forks ?? [],
        subject: plural(move?.count ?? 0, "fork"),
        headline: `template ${short(model.rollout?.target.sha ?? "")} not synced yet`,
      };
    }
    case "template-set": {
      const unread = model.template.rows.some(({ behind }) => behind === undefined);
      return {
        ...base,
        what: "Template sync",
        ...(unread ? { status: [{ n: 0, word: "not read", atLeast: true }] } : {}),
        forks: model.template.rows
          .filter(({ behind }) => behind === undefined)
          .map(({ service }) => service),
        headline: unread ? "Template rollout not read" : plain(item.title),
      };
    }
    case "port":
      return {
        ...base,
        ...words(
          "Provider changes",
          "to port",
          undefined,
          item.ids.reduce(
            (count, id) =>
              count + (model.queue.items.find((q) => q.id === id)?.effects.length ?? 0),
            0,
          ),
        ),
        subject: "Upstream",
        headline: `${plural(
          item.ids.reduce(
            (count, id) =>
              count + (model.queue.items.find((q) => q.id === id)?.effects.length ?? 0),
            0,
          ),
          "upstream provider change",
        )} to port`,
      };
    case "main":
      return { ...base, ...words("Main", "failing"), headline: "main build failed" };
    case "template-main":
      return { ...base, ...words("Main", "failing", queued.text.replace(/^main red: /, "")), headline: plain(item.title) };
    case "cascade":
      return { ...base, ...words("Cascade", "stopped"), headline: "cascade stopped" };
    case "conflict":
      return {
        ...base,
        ...sync("failed", "merge conflict"),
        headline: "sync has a merge conflict",
      };
    case "template-run":
      return {
        ...base,
        ...words("Template sync", "failed"),
        headline: "template sync failed",
      };
    case "access":
      return {
        ...base,
        ...words("Fork image", "failed", "cannot be pulled"),
        headline: "fork image cannot be pulled",
      };
    case "radar":
      return {
        ...base,
        ...(item.cls === "TOOLCHAIN"
          ? sync("to upgrade", dependency)
          : sync("to rule", `no filter rule for ${queued.halt?.entries.join(", ") || "an entry"}`)),
        headline:
          item.cls === "TOOLCHAIN"
            ? "upstream changes need a toolchain upgrade"
            : "next sync has an entry without a filter rule",
      };
    case "security": {
      const security = queued.cause.find(({ label }) => label === "package" || label === "rule")?.value;
      const detail = security?.split(":").at(-1);
      return {
        ...base,
        ...words("Alert", "critical", detail, 1),
        headline: plain(item.title),
      };
    }
    case "release-red":
      return model.repositories.rows.some(({ name, group }) => group === "program" && name === item.scope) &&
        item.cls === "UNREAD"
        ? { ...base, headline: plain(item.title), detail: "cause not read" }
        : { ...base, headline: plain(item.title) };
    case "stack":
      return queued.words && member.steps[0]
        ? { ...base, headline: plain(item.title), detail: member.steps[0] }
        : { ...base, headline: plain(item.title) };
    case "template-pr":
    case "stack-release":
    case "bump": {
      if (!queued.prClass || !queued.prTitle)
        return { ...base, headline: plain(item.title) };
      const { what, detail, icon } = programPrRow(queued.prClass, queued.prTitle);
      return {
        ...base,
        what,
        detail,
        icon,
        headline: what,
      };
    }
    default:
      return { ...base, headline: plain(item.title) };
  }
}

/** What a rollout's open pull requests wait for while its next move is for other forks. */
function pullsStatus(rollout: NonNullable<Model["rollout"]>, pulls: readonly ClassifiedRolloutFork[]): RolloutMove["status"] {
  const read = pulls.filter(({ gates }) => !gates.includes("review not read"));
  const review = read.filter(({ state }) => state === "to-review").length;
  return review || read.length < pulls.length
    ? moveStatus(rollout, review, "to review")
    : { n: pulls.length, word: "waiting" };
}

function rolloutMembers(
  model: Model, items: readonly Item[], lines: TodayLine[], now: Date,
  classified: readonly ClassifiedRolloutFork[], pulls?: PullReads,
) {
  const rollout = model.rollout;
  const line = lines.find(({ members }) => members.some(({ id }) => id === "rollout"));
  if (!rollout || line?.section !== "waiting") return;
  const move = rolloutMove(rollout);
  const operation = line.members.find(({ id }) => id === "rollout");
  const others = lines.filter((other) => other !== line);
  const held = todaySources(model, items, others);
  const listed = new Set(others.flatMap(({ members }) => members.map(({ primary }) => primary?.url)));
  const withPr = classified.filter(({ state }) => state === "to-review" || state === "checking");
  const members = withPr.flatMap(({ fork: { service, pr }, gates }): TodayMember[] => {
    const unreadReview = gates.includes("review not read");
    if (!pr || listed.has(pr.url) || (held.has(pr.url) && !unreadReview)) return [];
    held.set(pr.url, "waiting");
    const id = `rollout:${service}`;
    const opened = model.lines.find(({ fork }) => fork.id === service)?.templatePr?.pr;
    const since = opened?.url === pr.url && Number.isFinite(Date.parse(opened.createdAt))
      ? opened.createdAt : undefined;
    return [{
      id, ids: [id], fork: service, station: "template", home: "engineering",
      subject: pr.url, primary: { kind: "pr", label: `PR #${pr.number}`, url: pr.url },
      ...(since ? { since, age: age(since, now) } : {}),
      cause: "Review the template sync PR.", effect: "", steps: [],
      evidence: itemEvidence(model, ["rollout"]),
    }];
  });
  const withoutPr = classified
    .filter(({ fork, state }) =>
      (state === "to-dispatch" || state === "not-started") &&
      pulls && pullsComplete(fork.repo, pulls.facts, pulls.reads),
    )
    .map(({ fork }) => fork.service);
  const dispatch = classified.some(({ state }) => state === "to-dispatch");
  const tally = rolloutTally(classified);
  const dispatchForks = classified
    .filter(({ state }) => state === "to-dispatch")
    .map(({ fork }) => fork.service);
  const unreadReviewForks = classified
    .filter(({ gates }) => gates.includes("review not read"))
    .map(({ fork }) => fork.service);
  if (members.length) {
    const neutral = move.status?.word === "waiting" || move.status?.word === "held";
    const memberForks = members.map(({ fork }) => fork);
    const elsewhere = move.status?.word === "to dispatch" && !memberForks.some((fork) => move.forks.includes(fork));
    const status = elsewhere
      ? pullsStatus(rollout, withPr.filter(({ fork }) => memberForks.includes(fork.service)))
      : neutral && move.status
        ? { ...move.status, n: members.length }
        : move.status;
    line.subject = plural(move.count, "fork");
    line.rollout = { withoutPr, tally };
    line.members = members;
    line.what = "Template sync";
    if (status) line.status = [status];
    else delete line.status;
    const taken = withPr.map(({ fork }) => fork.service).filter((fork) => !memberForks.includes(fork));
    line.forks = neutral || elsewhere
      ? memberForks
      : (move.forks.length > 0 ? move.forks : unreadReviewForks).filter((fork) => !taken.includes(fork));
    if (dispatch) {
      lines.push({
        ...line,
        id: `${line.id}:template`,
        subject: "Template",
        rollout: { withoutPr, tally },
        what: "Template sync",
        status: move.status
          ? [
              neutral && move.status
                ? { ...move.status, n: dispatchForks.length }
                : move.status,
            ]
          : [{ n: dispatchForks.length, word: "to dispatch" }],
        forks: move.forks.length > 0 ? move.forks : dispatchForks,
        members: operation ? [operation] : [],
      });
    }
    return;
  }
  if (dispatch) {
    line.subject = "Template";
    line.rollout = { withoutPr, tally };
    line.what = "Template sync";
    const neutral = move.status?.word === "waiting" || move.status?.word === "held";
    if (move.status) line.status = [{ ...move.status, n: neutral ? 1 : move.status.n }];
    else delete line.status;
    line.forks = move.forks;
    return;
  }
  lines.splice(lines.indexOf(line), 1);
}

function memberInFlight(
  model: Model,
  member: TodayMember,
  checking: ReadonlySet<string>,
  pulls?: PullReads,
): boolean {
  const line = model.lines.find(({ fork }) => fork.id === member.fork);
  const facts = pulls?.facts ?? { runs: {}, github: {} };
  const runsFresh = inFlightReadFresh("runs", line?.fork.repo, facts, pulls?.reads);
  const checksFresh = inFlightReadFresh("github", line?.fork.repo, facts, pulls?.reads);
  if (member.id.startsWith("rollout:")) {
    if (!model.rollout || !checksFresh) return false;
    return checking.has(member.id.slice("rollout:".length));
  }
  const queued = model.queue.items.find((item) => item.id === member.id);
  if (queued?.rerun?.state === "in-flight") return runsFresh;
  if (!line) return false;
  if (!checksFresh) return false;
  switch (queued?.kind) {
    case "gate1":
      return !!line.syncPr && prVerdict(line.syncPr.pr) === "pending";
    case "gate2":
      return !!line.cascadePr && prVerdict(line.cascadePr.pr) === "pending";
    case "template-pr":
    case "template-red":
      return !!line.templatePr && prVerdict(line.templatePr.pr) === "pending";
    default:
      return false;
  }
}

export interface TodayFlight {
  line: TodayLine;
  member: TodayMember;
}

export function todayLineFailing(model: Model, line: TodayLine): boolean {
  return line.members.some((member) => {
    const ids = new Set([member.id, ...member.ids]);
    return model.queue.items.some((item) => {
      if (!ids.has(item.id)) return false;
      switch (item.kind) {
        case "lanes":
        case "lane-deploy":
        case "main":
        case "sync-run":
        case "template-run":
        case "template-red":
        case "template-main":
        case "release-red":
          return true;
        case "gate1": {
          const pr = model.lines.find(({ fork }) => fork.id === member.fork)?.syncPr;
          return !!pr && prVerdict(pr.pr) === "red";
        }
        case "gate2": {
          const pr = model.lines.find(({ fork }) => fork.id === member.fork)?.cascadePr;
          return !!pr && prVerdict(pr.pr) === "red";
        }
        default:
          return false;
      }
    });
  });
}

function lineAge(line: TodayLine): number {
  const times = line.members.flatMap((member) =>
    member.since && Number.isFinite(Date.parse(member.since)) ? [Date.parse(member.since)] : [],
  );
  return times.length ? Math.min(...times) : Infinity;
}

export function orderTodayLines(model: Model, lines: readonly TodayLine[]): TodayLine[] {
  return [...lines].sort((a, b) => {
    const section = Number(a.section === "waiting") - Number(b.section === "waiting");
    if (section) return section;
    const aAt = a.deadline ? Date.parse(a.deadline.at) : NaN;
    const bAt = b.deadline ? Date.parse(b.deadline.at) : NaN;
    if (Number.isFinite(aAt) || Number.isFinite(bAt)) {
      if (!Number.isFinite(aAt)) return 1;
      if (!Number.isFinite(bAt)) return -1;
      return aAt - bAt || a.id.localeCompare(b.id);
    }
    const failed = Number(todayLineFailing(model, b)) - Number(todayLineFailing(model, a));
    if (failed) return failed;
    if (!todayLineFailing(model, a)) {
      const age = lineAge(a) - lineAge(b);
      if (age) return age;
    }
    return a.id.localeCompare(b.id);
  });
}

/** Today's operator-owned objects, grouped by shared situation, with no change to the rib briefing. */
export function todayProjection(
  model: Model,
  items: readonly Item[],
  now: Date | undefined,
  context: CoreContext,
  pulls?: PullReads,
): { lines: TodayLine[]; flights: TodayFlight[] } {
  now ??= context.clock.now();
  const byId = new Map(items.map((item) => [item.id, item]));
  const eligible = (item: Item) =>
    item.attention !== "background" &&
    (item.actor === "operator" ||
      (item.id === "rollout" &&
        !!model.rollout &&
        rolloutMove(model.rollout).status?.word === "not read"));
  const governing = (item: Item): Item | undefined => {
    const seen = new Set([item.id]);
    let blocker = item.blockedBy ? byId.get(item.blockedBy) : undefined;
    if (item.blockedBy && !blocker) return undefined;
    while (blocker?.blockedBy) {
      if (seen.has(blocker.id) || !eligible(blocker)) return undefined;
      seen.add(blocker.id);
      blocker = byId.get(blocker.blockedBy);
      if (!blocker) return undefined;
    }
    return blocker && eligible(blocker) && !seen.has(blocker.id)
      ? blocker
      : !item.blockedBy && eligible(item)
        ? item
        : undefined;
  };
  const candidates = items.filter((item) =>
    (item.id !== "rollout" || model.rollout) && item.attention !== "background" && governing(item),
  );
  const blockers = new Set(candidates.flatMap((item) => (item.blockedBy ? [item.blockedBy] : [])));
  const objects = new Map<string, NonEmpty<Item>>();
  for (const item of candidates) {
    if (blockers.has(item.id)) continue;
    const key = item.subject ?? item.id;
    const object = objects.get(key);
    if (object) object.push(item);
    else objects.set(key, [item]);
  }
  const groups = new Map<string, NonEmpty<ObjectMove>>();
  for (const moves of objects.values()) {
    const blocked = moves.find((item) => item.blockedBy);
    const blocker = blocked ? governing(blocked) : undefined;
    const move = objectMove(model, moves, blocker, now, context);
    const key = `${move.section}:${groupKey(model, move, pulls)}`;
    const group = groups.get(key);
    if (group) group.push(move);
    else groups.set(key, [move]);
  }
  const lines = [...groups].map(([id, moves]): TodayLine => {
    moves.sort(
      (a, b) =>
        (a.member.since ? Date.parse(a.member.since) : Infinity) -
        (b.member.since ? Date.parse(b.member.since) : Infinity),
    );
    const members = moves.map((move) => move.member);
    const deadlines = members
      .flatMap((m) => (m.deadline ? [m.deadline] : []))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const words = describe(model, moves);
    const proved = [...new Set(moves.map((move) => provedOf(model, move)))];
    const headline = sentenceHeadline(plain(words.headline));
    return {
      id,
      section: moves[0].section,
      ...words,
      headline,
      what: words.what ?? headline,
      ...(() => {
        const base =
          words.status === undefined
            ? [
                {
                  n: members.length,
                  word: moves[0].section === "blocked" ? "blocked" : "to do",
                },
              ]
            : words.status;
        const atLeast = moves.some(
          ({ queued, item }) => (queued?.atLeast || (!queued &&
            model.queue.items.find(({ id }) => id === item.id)?.atLeast)) === true,
        );
        const status = atLeast
          ? base.map((entry) => ({ ...entry, atLeast: true }))
          : base;
        return status.length > 0 ? { status } : {};
      })(),
      forks: words.forks ?? namesOf(moves),
      ...(proved.length === 1 && proved[0] ? { proved: plain(proved[0]) } : {}),
      ...(!words.detail && proved.length === 1 && proved[0]
        ? { detail: plain(proved[0]) }
        : {}),
      ...(members[0]?.age ? { age: members[0].age } : {}),
      ...(deadlines[0] ? { deadline: deadlines[0] } : {}),
      members,
    };
  });
  const classified = model.rollout ? classifyRolloutForks(model.rollout) : [];
  rolloutMembers(model, items, lines, now, classified, pulls);
  const checking = new Set(
    classified
      .flatMap(({ fork, state }) => (state === "checking" ? [fork.service] : [])),
  );
  const inFlight = (member: TodayMember) => memberInFlight(model, member, checking, pulls);
  const flights = lines.flatMap((line) =>
    line.members.filter(inFlight).map((member) => ({ line, member })),
  );
  const active = lines.flatMap((line) => {
    const members = line.members.filter(
      (member) => !inFlight(member) || (line.id === "blocked:main" && member.id.startsWith("main:")),
    );
    if (!members.length) return [];
    const membersOwnForks =
      line.forks?.length === line.members.length &&
      line.forks.every((fork) => line.members.some((member) => member.fork === fork));
    const forks =
      membersOwnForks && line.forks
        ? line.forks.filter((fork) => members.some((member) => member.fork === fork))
        : line.forks;
    const status =
      line.status?.length === 1 &&
      line.status[0]?.n === line.members.length &&
      membersOwnForks
        ? line.status.map((pair) => ({ ...pair, n: members.length }))
        : line.status;
    const what =
      members.length === 1 && (line.what === "Sync PRs" || line.what === "Integration PRs")
        ? line.what.slice(0, -1)
        : line.what;
    if (line.subject.match(/^\d+ forks$/) && members.every(({ id }) => id !== "rollout"))
      line.subject = plural(members.length, "fork");
    return [
      {
        ...line,
        members,
        ...(what ? { what } : {}),
        ...(forks ? { forks } : {}),
        ...(status ? { status } : {}),
      },
    ];
  });
  return { lines: orderTodayLines(model, active), flights };
}

export function todayLines(
  model: Model,
  items: readonly Item[],
  now: Date | undefined,
  context: CoreContext,
  pulls?: PullReads,
): TodayLine[] {
  return todayProjection(model, items, now, context, pulls).lines;
}

export function todayInFlight(
  model: Model,
  items: readonly Item[],
  now: Date | undefined,
  context: CoreContext,
  pulls?: PullReads,
): TodayFlight[] {
  return todayProjection(model, items, now, context, pulls).flights;
}
