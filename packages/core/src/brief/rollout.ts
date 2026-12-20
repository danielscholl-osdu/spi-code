// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CoreContext } from "../context.js";
import { githubUrl, TEMPLATE_REPO } from "../config.js";
import type { RolloutFork, RolloutModel } from "../model/rollout.js";
import { campaignFrom } from "../model/rollout-stop.js";
import { PATH_FILTER_GRACE_MS, settledDone } from "../model/settled.js";
import { SINGLETON_REASON } from "../model/template-proof.js";
import { RESETS_UNREAD } from "../model/stack.js";
import { names, plural, short, stamp, whose } from "../util.js";

export type RolloutForkState =
  | "merged"
  | "to-review"
  | "checking"
  | "to-dispatch"
  | "not-started"
  | "not-read";

export interface ClassifiedRolloutFork {
  fork: RolloutFork;
  state: RolloutForkState;
  stage: RolloutFork["stage"];
  gates: string[];
  note?: string;
}

/** Classify each fork once from the rollout's proven state. */
export function classifyRolloutForks(
  rollout: RolloutModel,
): ClassifiedRolloutFork[] {
  const dispatch = new Set(
    [...rollout.dispatchNext, ...rollout.dispatchWaits].map(({ service }) => service),
  );
  return rollout.forks.map((fork) => {
    const state: RolloutForkState =
      fork.pr && !fork.onTarget
        ? fork.carries && fork.validation.tone === "run"
          ? "checking"
          : "to-review"
        : fork.unread
        ? "not-read"
        : fork.onTarget
          ? "merged"
          : dispatch.has(fork.service)
            ? "to-dispatch"
            : "not-started";
    return {
      fork,
      state,
      stage: fork.stage,
      gates: fork.gates,
      ...(fork.note ? { note: fork.note } : {}),
    };
  });
}

const TALLY: readonly RolloutForkState[] = Object.freeze([
  "to-dispatch",
  "not-started",
  "to-review",
  "checking",
  "merged",
  "not-read",
]);

/** Every fork once, by stage in rollout order; a stage no fork is at is left out. */
export function rolloutTally(
  classified: readonly ClassifiedRolloutFork[],
): { state: RolloutForkState; forks: string[] }[] {
  return TALLY.flatMap((state) => {
    const forks = classified.filter((c) => c.state === state).map(({ fork }) => fork.service);
    return forks.length ? [{ state, forks }] : [];
  });
}

export interface RolloutWords {
  title: string;
  sub: string;
  cause: string;
  effect: string;
  next: string;
  // The console's verb: what Open in inspector leads to.
  verb: string;
  plan: string;
  watch: string;
  reaches: string;
}

const NUMBER = Object.freeze(["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]);

function count(n: number): string {
  return NUMBER[n] ?? String(n);
}

// A synced path as a reader names it: the workflow file, the action, or the build path.
export function pathName(path: string): string {
  const action = /^\.github\/actions\/([^/]+)\//.exec(path);
  if (action) return `${action[1]} action`;
  if (path.startsWith(".github/template-workflows/")) return path.split("/").pop() ?? path;
  return path;
}

export function reachedPaths(r: RolloutModel): string[] {
  return [...new Set(r.changes.flatMap((c) => c.paths.map(pathName)))];
}

function orderText(r: RolloutModel): string[] {
  return r.ordering.map((o) => `${o.service} merges after ${names(o.after)}`);
}

export function planText(r: RolloutModel): string {
  const parts: string[] = [];
  if (r.lanes.waves !== null) parts.push(plural(r.lanes.waves, "wave"));
  parts.push(
    !r.borrows
      ? "no lanes"
      : r.lanes.cap === null
        ? "unpaced: no lane cap is set"
        : `lanes ${r.lanes.cap} from rollout.json`,
  );
  parts.push(...orderText(r));
  return parts.join(" · ");
}

// Whether the next upstream sync does anything a rollout should know about.
export function upstreamSays(r: RolloutModel): boolean {
  return r.schedule.upstreamForks > 0 || r.schedule.upstreamHalts.length > 0;
}

// "12 PRs", "up to 12 PRs" or "no PR", and the forks that halt instead.
export function upstreamPrs(r: RolloutModel): string {
  const s = r.schedule;
  const prs =
    s.upstreamForks === 0
      ? "no PR"
      : `${s.upstreamMaybe > 0 ? "up to " : ""}${plural(s.upstreamForks, "PR")}`;
  return s.upstreamHalts.length > 0
    ? `${prs} (${names(s.upstreamHalts)} ${s.upstreamHalts.length === 1 ? "halts" : "halt"} instead)`
    : prs;
}

export function watchText(r: RolloutModel, now: Date, context?: Pick<CoreContext, "timeStyle">): string {
  const out: string[] = [];
  const up = stamp(r.schedule.upstream, now, context);
  if (up && upstreamSays(r)) {
    out.push(
      `Upstream sync at ${up} opens ${upstreamPrs(r)}${r.borrows && r.schedule.upstreamForks > 0 ? " that share these lanes" : ""}.`,
    );
  }
  const tmpl = stamp(r.schedule.template, now, context);
  if (tmpl) {
    out.push(
      r.schedule.templateOpens > 0
        ? `The ${tmpl} template sync opens every fork still without a PR at once${r.schedule.templateOpens < r.total ? ` (${r.schedule.templateOpens} now)` : ""}.`
        : `The ${tmpl} template sync opens nothing: every fork already has a PR or the change.`,
    );
  }
  return out.join(" ");
}

function forkList(list: readonly RolloutFork[]): string {
  return names(list.map((f) => f.service));
}

export interface RolloutMove {
  next: RolloutModel["next"];
  headline: string;
  line: string;
  count: number;
  forks: string[];
  atLeast: boolean;
  status?: {
    n: number;
    word:
      | "blocked"
      | "to do"
      | "to review"
      | "to merge"
      | "to dispatch"
      | "not read"
      | "waiting"
      | "held";
    atLeast?: boolean;
  };
  clock?: { word: "at" | "until"; at: string };
}

const HELD_WORDS: Readonly<Record<string, string>> = Object.freeze({
  "merge SHA not read": "The merge commit was not read",
  "main runs not read": "Main's runs were not read",
  "main run history capped": "Main's run history ends before the merge",
  "expected main run absent": "No main run started after the merge",
  "merge history not read": "The fork's merge history was not read",
});

/** What a merged fork's main run did, in Next move's words. */
export const VERIFY_WORDS = Object.freeze({
  running: "CI running",
  filtered: "no CI run",
  awaiting: "CI not started",
  held: "can't read CI",
  failed: "CI failed on main",
} as const);

export interface VerifyWait {
  state: "running" | "filtered" | "awaiting" | "held" | "failed";
  reason?: string;
  until?: string;
  folders?: string[];
  run?: string;
}

/** What a Verify fork's merge waits on, from its settlement; undefined for any other fork. */
export function verifyWait(fork: RolloutFork): VerifyWait | undefined {
  const settle = fork.settle;
  if (fork.stage !== "Verify" || !settle) return undefined;
  if (settle.state === "held")
    return { state: "held", reason: HELD_WORDS[settle.reason] ?? settle.reason };
  if (settle.state === "red")
    return { state: "failed", ...(settle.run.url ? { run: settle.run.url } : {}) };
  if (settle.state !== "pending") return undefined;
  const run = settle.run?.url ?? fork.mainRun?.url;
  if (settle.why === "running") return { state: "running", ...(run ? { run } : {}) };
  const at = fork.merged ? Date.parse(fork.merged.at) + PATH_FILTER_GRACE_MS : Number.NaN;
  const until = Number.isFinite(at) ? { until: new Date(at).toISOString() } : {};
  const folders = fork.borrow.push?.folders;
  return settle.why === "filtered"
    ? { state: "filtered", ...until, ...(folders?.length ? { folders } : {}) }
    : { state: "awaiting", ...until };
}

const latest = (waits: readonly VerifyWait[]) =>
  waits.flatMap(({ until }) => (until ? [until] : [])).sort().at(-1);

// The wait card's title while merges verify on main, and the time it ends on.
function verifyHeadline(waits: readonly VerifyWait[]): Pick<RolloutMove, "headline" | "clock"> {
  if (waits.some(({ state }) => state === "failed")) return { headline: "CI failed on main" };
  if (waits.some(({ state }) => state === "held")) return { headline: "Can't check CI" };
  if (waits.length === 0 || waits.some(({ state }) => state === "running"))
    return { headline: "Waiting on CI" };
  const at = latest(waits);
  if (waits.every(({ state }) => state === "filtered")) {
    const n = waits.length;
    const headline = `${n} ${n === 1 ? "fork counts" : "forks count"} as current`;
    return at ? { headline, clock: { word: "at", at } } : { headline };
  }
  return at
    ? { headline: "Waiting on CI", clock: { word: "until", at } }
    : { headline: "Waiting on CI" };
}

function distinctForks(lists: readonly (readonly RolloutFork[])[]): RolloutFork[] {
  const forks = new Map<string, RolloutFork>();
  for (const list of lists) for (const fork of list) forks.set(fork.service, fork);
  return [...forks.values()];
}

function moveStatus(
  r: RolloutModel,
  count: number,
  word: Exclude<NonNullable<RolloutMove["status"]>["word"], "not read">,
): RolloutMove["status"] {
  const unread = lowerBound(r);
  if (count === 0 && unread) return { n: 0, word: "not read", atLeast: true };
  if (word === "waiting" || word === "held") {
    return { n: 0, word, ...(unread ? { atLeast: true } : {}) };
  }
  return count > 0
    ? {
        n: count,
        word,
        ...(unread ? { atLeast: true } : {}),
      }
    : undefined;
}

function rolloutUnread(r: RolloutModel): boolean {
  return r.forks.some(
    (fork) => fork.stage === "Not read" || fork.gates.includes("review not read"),
  );
}

// A count that may be short: a fork's stage is not read, or the wave's hold rests on a read that was not made.
function lowerBound(r: RolloutModel): boolean {
  return rolloutUnread(r) || (r.hold ?? []).some(({ atLeast }) => atLeast);
}

function withStatus(
  r: RolloutModel,
  count: number,
  word: Exclude<NonNullable<RolloutMove["status"]>["word"], "not read">,
): Pick<RolloutMove, "status"> {
  const status = moveStatus(r, count, word);
  return status ? { status } : {};
}

// A stopped fork's fix PR alone at the shared marker: it can only be reviewed on its own on GitHub.
function loneRecovery(r: RolloutModel): (RolloutFork & { pr: NonNullable<RolloutFork["pr"]> }) | undefined {
  const lone = r.forks.filter(
    (fork) => fork.stop?.state === "recovering" && fork.gateReasons?.["not read"] === SINGLETON_REASON,
  );
  const [fork] = lone;
  return lone.length === 1 && fork?.pr ? { ...fork, pr: fork.pr } : undefined;
}

const loneHeadline = ({ service, pr }: { service: string; pr: { number: number } }) =>
  `Review ${service} #${pr.number} on its own on GitHub`;

export function rolloutMove(r: RolloutModel): RolloutMove {
  const atLeast = lowerBound(r);
  const of = (forks: readonly RolloutFork[]) => ({
    count: forks.length,
    forks: forks.map(({ service }) => service),
    atLeast,
  });
  if (r.next === "review") {
    const forks = distinctForks([r.reviewNext, r.mergeNext]);
    const merge = r.mergeNext.length;
    const review = r.reviewNext.length;
    const reviewWords = `${review} template ${review === 1 ? "PR" : "PRs"}`;
    const approval =
      r.reviewNext.length > 0 &&
      r.reviewNext.some(
        ({ reviewProof, operatorCodeOwner }) =>
          reviewProof && operatorCodeOwner !== true,
      )
        ? `A code owner approves ${review === 1 ? "this" : "these"} ${reviewWords} on GitHub`
        : `Approve ${reviewWords} on GitHub`;
    const headline =
      merge > 0
        ? review > 0
          ? `${approval} and merge ${merge} approved`
          : `Merge ${merge} approved template ${merge === 1 ? "PR" : "PRs"}`
        : approval;
    return {
      next: r.next,
      headline,
      line:
        merge > 0
          ? `${merge} approved · ${review} ${review === 1 ? "needs" : "need"} review`
          : `${merge} of ${review} approved`,
      ...of(forks),
      ...withStatus(r, forks.length, "to review"),
    };
  }
  if (r.next === "merge") {
    return {
      next: r.next,
      headline: `Merge ${r.mergeNext.length} approved template ${r.mergeNext.length === 1 ? "PR" : "PRs"}`,
      line:
        r.lanes.cap === null
          ? "All checks green"
          : `${r.lanes.room} ${r.lanes.room === 1 ? "lane" : "lanes"} free`,
      ...of(r.mergeNext),
      ...withStatus(r, r.mergeNext.length, "to merge"),
    };
  }
  if (r.next === "start" || r.next === "dispatch") {
    return {
      next: r.next,
      headline: `Sync ${r.dispatchNext.length} ${r.dispatchNext.length === 1 ? "fork" : "forks"} to ${r.target.label}`,
      line:
        r.lanes.cap === null
          ? "Unpaced rollout"
          : `${r.lanes.room} ${r.lanes.room === 1 ? "lane" : "lanes"} free`,
      ...of(r.dispatchNext),
      ...withStatus(r, r.dispatchNext.length, "to dispatch"),
    };
  }
  if (r.next === "retarget") {
    const n = r.dispatchNext.length;
    return {
      next: r.next,
      headline: `Sync ${n} stopped ${n === 1 ? "fork" : "forks"} to ${r.target.label}`,
      line: "Every other fork holds",
      ...of(r.dispatchNext),
      ...withStatus(r, n, "to dispatch"),
    };
  }
  if (r.next === "stopped") {
    const first = r.stops[0];
    return {
      next: r.next,
      headline: first ? `Fix ${first.service} forward in osdu-spi` : "Fix the rollout forward",
      line: "Merges and dispatches are paused",
      ...of(r.stops),
      ...withStatus(r, r.stops.length, "blocked"),
    };
  }
  const rerunning = r.forks.filter((fork) => fork.rerunning);
  const verifying = r.forks.filter((fork) => fork.stage === "Verify");
  const checking = r.forks.filter((fork) =>
    fork.gates.some((gate) => gate.startsWith("checks running:")),
  );
  const waitingForLane =
    (r.mergeWaits.length > 0 || r.dispatchWaits.length > 0) &&
    r.lanes.cap !== null &&
    r.lanes.room === 0;
  const unprovedHolds = (r.hold ?? []).filter(
    ({ atLeast, reason }) => atLeast || reason === "expected main run absent",
  );
  const verifyingServices = new Set(verifying.map(({ service }) => service));
  const unproved = unprovedHolds.find(({ service }) => !verifyingServices.has(service));
  const unprovedVerify = unprovedHolds.some(({ service }) => verifyingServices.has(service));
  const waits = verifying.flatMap((fork) => verifyWait(fork) ?? []);
  const verify = verifying.length > 0 ? verifyHeadline(waits) : undefined;
  const headline =
    rerunning.length > 0
      ? `Re-run in flight on ${forkList(rerunning)}`
      : waitingForLane
      ? `Waiting for a lane (${r.lanes.busy} of ${r.lanes.cap} busy)`
      : unproved
        ? `Held: ${unproved.service}, ${unproved.reason}`
      : unprovedVerify && verify
        ? verify.headline
      : checking.length > 0
        ? `Checks running on ${checking.length} ${checking.length === 1 ? "PR" : "PRs"}`
        : verify
          ? verify.headline
          : r.next === "env"
            ? `Held: ${r.held ?? "the environment is not ready"}`
            : r.next === "release"
              ? "Rollout done"
              : "Nothing ready yet";
  const lone = r.next === "wait" && headline === "Nothing ready yet" ? loneRecovery(r) : undefined;
  return {
    next: r.next,
    headline: lone ? loneHeadline(lone) : headline,
    line:
      r.next === "env"
        ? "The move returns when the environment is ready"
        : r.next === "release"
          ? `${releasedText(r)} of ${r.total} released`
          : lone
            ? "Its fix PR is the only one from its marker, so no group proves its diff: review it on its own"
            : "",
    count: 0,
    forks: [],
    atLeast,
    ...(verify?.clock && headline === verify.headline ? { clock: verify.clock } : {}),
    ...withStatus(r, 0, r.next === "env" ? "held" : "waiting"),
  };
}

export function releasedText(r: RolloutModel): string {
  return `${r.released}${r.releasedAtLeast ? "+" : ""}`;
}

function labelPosition(label: string): { tag: string; ahead: number } | undefined {
  const found = /^(v?\d+\.\d+\.\d+)(?: \+(\d+))?$/.exec(label);
  return found
    ? { tag: found[1] as string, ahead: Number(found[2] ?? 0) }
    : undefined;
}

function rolloutStatus(r: RolloutModel) {
  const status = rolloutState(r);
  const moving = status.state !== "not-read" && status.state !== "current";
  // One clock for the whole rollout: when its target landed, or the earlier start a stop or a retarget kept.
  const started = moving
    ? campaignFrom(
        r.target.at,
        r.stopRecords,
        r.campaignFrom ? { from: r.campaignFrom } : undefined,
      )
    : undefined;
  return { ...status, ...(started && Number.isFinite(Date.parse(started)) ? { started } : {}) };
}

function rolloutState(r: RolloutModel) {
  if (rolloutUnread(r)) return { state: "not-read" as const };
  if (r.phase === "stopped") {
    const first = r.forks
      .filter((fork) => fork.stop)
      .sort((a, b) => Date.parse(a.stop?.at ?? "") - Date.parse(b.stop?.at ?? ""))[0];
    const stop = first?.stop;
    return {
      state: "stopped" as const,
      ...(stop && Number.isFinite(Date.parse(stop.at))
        ? {
            since: stop.at,
            last: `${whose(first.service)} ${stop.where === "PR" ? "Validation" : "main run"} failed`,
          }
        : {}),
    };
  }
  if (r.next === "env")
    return {
      state: "held" as const,
      ...(r.heldSince ? { since: r.heldSince } : {}),
      ...(r.held ? { last: r.held } : {}),
    };
  if (r.phase === "ready") {
    const target = r.changes.find(({ change }) => change.sha === r.target.sha)?.change;
    return {
      state: "ready" as const,
      ...(target ? { since: target.at, last: target.title } : {}),
    };
  }
  if (r.phase === "done") {
    return {
      state: "current" as const,
      ...(r.finished
        ? { since: r.finished, last: "The last fork became Current" }
        : {}),
    };
  }
  return {
    state: "rolling" as const,
    ...(r.started ? { since: r.started, last: "The rollout started" } : {}),
  };
}

/** osdu-spi's version as the name line reads it: its newest release, and main's commit once past it. */
export function headVersion<T extends { sha: string; tag?: string; ahead?: number }>(head: T) {
  const sha = head.sha.slice(0, 7);
  return { ...head, label: head.tag ? (head.ahead ? `${head.tag}+${sha}` : head.tag) : sha };
}

function rolloutHead(r: RolloutModel) {
  const head = r.head;
  return headVersion({
    sha: head?.sha ?? r.target.sha,
    ...(head?.tag && head.ahead !== undefined
      ? { tag: head.tag, ahead: head.ahead }
      : {}),
  });
}

function rolloutChanges(r: RolloutModel) {
  const tag = r.head?.tag;
  if (!tag) return undefined;
  if (r.changes.length === 0) return [];
  if (
    !r.changes.some(({ change }) => change.sha === r.target.sha) ||
    r.changes.some(({ consequences }) => consequences === null)
  )
    return undefined;
  const ordered = r.changes.map(({ change, consequences }, today) => {
    const prefix = `${tag} +`;
    const raw = change.label?.startsWith(prefix) ? change.label.slice(prefix.length) : "";
    const step = /^\d+$/.test(raw) ? Number(raw) : undefined;
    const reaches: { text: string; tone: "quiet" | "hot" | "deploys" }[] = (
      consequences ?? []
    ).map((text) => ({
      text,
      tone: text === "images" || text === "actions" || text === "workflows"
        ? "hot"
        : "quiet",
    }));
    if (consequences?.includes("images"))
      reaches.push({ text: "deploys", tone: "deploys" });
    if (reaches.length === 0) reaches.push({ text: "template only", tone: "quiet" });
    return {
      today,
      step,
      row: {
        sha: change.sha,
        ...(step !== undefined ? { step: `+${step}` } : {}),
        title: change.title,
        ...(change.pr !== undefined
          ? { pr: { number: change.pr, url: change.url } }
          : {}),
        ...(change.sha === r.target.sha ? { target: true } : {}),
        reaches,
        templateOnly: consequences?.length === 0,
      },
    };
  });
  ordered.sort((a, b) => {
    if (a.step === undefined && b.step === undefined) return a.today - b.today;
    if (a.step === undefined) return 1;
    if (b.step === undefined) return -1;
    return b.step - a.step || a.today - b.today;
  });
  const rows = ordered.map(({ row }) => row);
  const targetAt = rows.findIndex(({ target }) => target);
  // Below the target, a run of template-only changes folds into the change before it, as "+n template only".
  const shown: (Omit<(typeof rows)[number], "templateOnly"> & { folded?: number; more?: string })[] = [];
  for (const [at, { templateOnly, ...row }] of rows.entries()) {
    const anchor = shown.at(-1);
    if (at > targetAt && templateOnly && anchor) anchor.folded = (anchor.folded ?? 0) + 1;
    else shown.push(row);
  }
  return shown.map(({ folded, ...row }) =>
    folded ? { ...row, more: `+${folded} template only` } : row,
  );
}

function rolloutSections(r: RolloutModel) {
  const review = r.reviewPosition;
  const target = labelPosition(r.target.label);
  return r.forks.flatMap((fork) => {
    const members = r.forks.filter(({ stage }) => stage === fork.stage);
    if (
      members[0]?.service !== fork.service ||
      fork.stage === "Current" ||
      fork.stage === "Verify" ||
      fork.stage === "Not read"
    )
      return [];
    if (r.phase === "stopped" && fork.stage !== "Stopped" && members.every(({ stop }) => !stop))
      return [{ stage: fork.stage, note: "held by the stop", held: true }];
    if (fork.stage === "Review" && review?.label && target)
      return [{
        stage: fork.stage,
        note: `from ${review.label} → +${target.ahead}`,
      }];
    if (!fork.note || !members.every(({ note }) => note === fork.note)) return [];
    return [{ stage: fork.stage, note: fork.note }];
  });
}

function markerTag(r: RolloutModel, fork: RolloutFork) {
  const review = r.reviewPosition;
  if (fork.stage === "Review" && fork.position && review) {
    if (
      fork.position.marker !== review.marker ||
      fork.position.label !== review.label
    ) {
      const position = labelPosition(fork.position.label);
      if (!position) return undefined;
      const reviewed = labelPosition(review.label);
      const marker =
        reviewed && reviewed.tag !== position.tag ? fork.position.label : `+${position.ahead}`;
      return {
        text: `from ${marker}`,
        reason: `Moves from ${fork.position.label}: reviewed on its own`,
        off: false,
      };
    }
  }
  const carried = /^PR carries (.+)$/.exec(fork.note ?? "")?.[1];
  if (carried)
    return {
      text: `PR carries ${carried}`,
      reason: `The PR carries ${carried}, not the rollout target`,
      off: true,
    };
  return undefined;
}

const DRAWN_GATES =
  /^(fails |checks |environment failure$|changes requested$|needs review$|review not read$)/;
const AMBER_GATES: readonly string[] = Object.freeze([
  "draft",
  "conflicts",
  "behind main",
  "changes requested",
  "own diff",
  "auto-merge on",
  "not the sync branch",
]);
const PROOF_GATES: readonly string[] = Object.freeze([
  "not read",
  "stale",
  "own diff",
  "rules not read",
  "not strict",
  "rules not safe",
  "checks not read",
  "checks not green",
  "auto-merge on",
  "not the sync branch",
]);

function gateTag(fork: RolloutFork) {
  const text =
    fork.gates.find((gate) => AMBER_GATES.includes(gate)) ??
    fork.gates.find((gate) => PROOF_GATES.includes(gate) || !DRAWN_GATES.test(gate));
  return text
    ? {
        text,
        reason: fork.gateReasons?.[text] ?? fork.gates.join(", "),
        off: !text.endsWith("not read"),
      }
    : undefined;
}

function mainRun(fork: RolloutFork): "running" | "green" | "red" | "not-read" | undefined {
  const settle = fork.settle;
  if (!settle) return undefined;
  if (settle.state === "settled") return settle.how === "green" ? "green" : undefined;
  if (settle.state === "red") return "red";
  if (settle.state === "pending") return settle.why === "running" ? "running" : undefined;
  return fork.onTarget ? "not-read" : undefined;
}

function rolloutRows(r: RolloutModel) {
  const sections = rolloutSections(r);
  return r.forks.flatMap((fork) => {
    const gate = gateTag(fork);
    const found =
      gate && AMBER_GATES.includes(gate.text) ? gate : markerTag(r, fork) ?? gate;
    const section = sections.find(({ stage }) => stage === fork.stage);
    const tag = found && found.text !== section?.note ? found : undefined;
    const run = mainRun(fork);
    const verifying = fork.stage === "Verify";
    const merged = verifying ? fork.merged : undefined;
    const verify = verifyWait(fork);
    return tag || run || fork.wave || merged || verify
      ? [
          {
            service: fork.service,
            ...(tag ? { tag } : {}),
            ...(fork.wave ? { wave: fork.wave } : {}),
            ...(run ? { mainRun: run } : {}),
            ...(merged ? { merged } : {}),
            ...(verify ? { verify } : {}),
          },
        ]
      : [];
  });
}

function prGroup(fork: RolloutFork): string {
  return fork.position
    ? `${fork.position.marker}\0${fork.position.label}`
    : `unknown:${fork.service}`;
}

function rolloutMoveLinks(r: RolloutModel, move: RolloutMove) {
  if (move.next === "review" || move.next === "merge") {
    const groups = new Map<string, RolloutFork>();
    for (const service of move.forks) {
      const fork = r.forks.find((candidate) => candidate.service === service);
      if (fork?.pr && !groups.has(prGroup(fork))) groups.set(prGroup(fork), fork);
    }
    return [...groups.values()].map((fork) => ({
      label: `${fork.service} #${fork.pr?.number} files`,
      url: `${fork.pr?.url}/files`,
      kind: "pr" as const,
    }));
  }
  if ((move.next === "start" || move.next === "dispatch" || move.next === "retarget") && r.from) {
    const from = labelPosition(r.from.label);
    const to = labelPosition(r.target.label);
    const differentTags = from && to && from.tag !== to.tag;
    const comparison = differentTags
      ? `${r.from.label}…${r.target.label}`
      : `${from === undefined ? short(r.from.sha) : `+${from.ahead}`}…${
          to === undefined ? short(r.target.sha) : `+${to.ahead}`
        }`;
    return [
      {
        label: `Compare ${comparison}`,
        url: githubUrl(TEMPLATE_REPO, `/compare/${r.from.sha}...${r.target.sha}`),
        kind: "compare" as const,
      },
    ];
  }
  if (move.next === "stopped") {
    const stop = r.stops[0];
    const failed = stop?.stop?.url ?? stop?.red?.job?.url ?? stop?.red?.run.url;
    return [
      ...(failed
        ? [
            {
              label: "Failed run",
              url: failed,
              kind: stop?.stop?.url?.includes("/job/") || stop?.red?.job?.url
                ? ("job" as const)
                : ("run" as const),
            },
          ]
        : []),
      ...(stop?.lastGood
        ? [
            {
              label: "Last good main",
              url: stop.lastGood.url,
              kind: "commit" as const,
            },
          ]
        : []),
    ];
  }
  const lone = move.next === "wait" ? loneRecovery(r) : undefined;
  if (lone && move.headline === loneHeadline(lone))
    return [{ label: `${lone.service} #${lone.pr.number} files`, url: `${lone.pr.url}/files`, kind: "pr" as const }];
  if (move.next === "rerun") {
    const failed = r.envReruns[0]?.url;
    return failed
      ? [{ label: "Failed run", url: failed, kind: "run" as const }]
      : [];
  }
  return [];
}

const LANES_MAX = 50;

// Whether a fork's lane facts were not read: a PR still to merge needs its PR and merge read, a merge
// still to settle needs the merge read.
function laneFactsUnread({ onTarget, skip, settle, borrow }: RolloutFork): boolean {
  if (skip) return false;
  if (!onTarget) return !(borrow.proved.pr && borrow.proved.merge);
  return !settledDone(settle) && !borrow.proved.merge;
}

// The lanes fact, left out while the lanes cannot be counted, a fork's lane facts were not read, or
// the count sits past what the contract draws.
function rolloutLanes(r: RolloutModel) {
  const { cap, busy, unread } = r.lanes;
  if (unread || r.forks.some(laneFactsUnread)) return undefined;
  if (busy > LANES_MAX || (cap !== null && (cap < 1 || cap > LANES_MAX))) return undefined;
  return { borrows: r.borrows, busy, cap };
}

export function rolloutProjection(r: RolloutModel) {
  const move = rolloutMove(r);
  const lanes = rolloutLanes(r);
  const links = rolloutMoveLinks(r, move);
  const changes = rolloutChanges(r);
  const sections = rolloutSections(r);
  const rows = rolloutRows(r);
  const status = rolloutStatus(r);
  return {
    status,
    progress: {
      total: r.total,
      merged: r.merged,
      ...(lowerBound(r) ? { atLeast: true as const } : {}),
      review: r.reviews.length,
      merge: r.mergeNext.length + r.mergeWaits.length,
      stopped: r.stops.length,
      done: status.state === "current",
    },
    head: rolloutHead(r),
    target: { sha: r.target.sha, label: r.target.label, at: r.target.at },
    stages: r.forks.map((fork) => ({
      service: fork.service,
      stage: fork.stage,
      ...(fork.note ? { note: fork.note } : {}),
    })),
    gates: r.forks.map((fork) => ({ service: fork.service, gates: fork.gates })),
    ...(lanes ? { lanes } : {}),
    move: {
      ...move,
      ...(links.length > 0 ? { links } : {}),
    },
    ...(changes ? { changes } : {}),
    sections,
    rows,
  };
}

// The one sentence the Next step card leads with, matching what the primary button does.
export function nextSentence(r: RolloutModel): string {
  switch (r.next) {
    case "review":
      return rolloutMove(r).headline;
    case "start":
      return rolloutMove(r).headline;
    case "merge": {
      return rolloutMove(r).headline;
    }
    case "dispatch":
      return rolloutMove(r).headline;
    case "rerun":
      return `Re-run ${names(r.envReruns.map((e) => e.service))} once: an environment failure, and the other lanes have drained.`;
    case "retarget":
      return "Retarget the rollout to main: dispatch Sync Template so each stopped fork's PR carries the fix.";
    case "env":
      return `Wait for the environment: ${r.held ?? "it is held"}. Nothing that deploys starts until it reads deployable.`;
    case "stopped":
      return "Fix it forward in the template. Merges and dispatches are paused.";
    case "release":
      return "Mark a fleet release once the forks have released.";
    default:
      return rolloutMove(r).headline;
  }
}

// Why the primary press is the one it is, in a sentence or two under it.
export function nextWhy(r: RolloutModel): string {
  if (r.next === "review" || r.next === "wait") {
    return rolloutMove(r).line;
  }
  if (r.phase === "stopped") {
    const stop = r.stops[0];
    if (!stop) return "";
    return `${whose(stop.service)} ${stop.stop?.where === "PR" ? "Validation failed on its template PR" : "main run failed after its merge"}${stop.stop?.why === "environment" ? ", on the environment again after its one re-run" : ". The failure is the change's own"}. Fix it forward in osdu-spi; don't patch the fork by hand.`;
  }
  if (r.phase === "done") {
    const without = r.total - r.released;
    return `Fleet Release records each fork's latest release in bom.json. Run now, ${r.releasedAtLeast ? "forks whose release was not read are listed as excluded with the reason" : without === 0 ? "every fork has released on this template" : `the ${plural(without, "fork")} without a release on this template are listed as excluded with the reason`}. The first run never publishes.`;
  }
  const parts: string[] = [];
  if (r.next === "env") {
    parts.push(
      `Every merge, dispatch and re-run deploys to the shared environment, so each waits until it reads deployable${r.envReruns.length > 0 && r.held !== RESETS_UNREAD ? "; a re-run now would spend its one attempt on the hold" : ""}.`,
    );
  }
  if (r.next === "merge") {
    const ok = r.mergeNext.concat(r.mergeWaits).map((f) => f.service);
    parts.push(`${names(ok)} ${ok.length === 1 ? "is" : "are"} approved and green.`);
    if (r.mergeWaits.length > 0) {
      parts.push(
        `Only ${count(r.lanes.room)} ${r.lanes.room === 1 ? "lane is" : "lanes are"} free, so ${forkList(r.mergeNext)} ${r.mergeNext.length === 1 ? "merges" : "merge"} on this press and ${forkList(r.mergeWaits)} on the next.`,
      );
    }
  }
  for (const f of r.forks) {
    if (r.next !== "merge") break;
    if (f.heldBy.length > 0 && f.carries) {
      parts.push(
        `${f.service} stays held until ${names(f.heldBy)} ${f.heldBy.length === 1 ? "is" : "are"} merged and their main runs are green.`,
      );
    }
  }
  if (r.phase === "ready" && r.borrows) {
    parts.push(
      `Each fork borrows a lane to validate its PR and another to merge; a press only tops up to ${r.lanes.cap ?? "every fork"}.`,
    );
  }
  return parts.join(" ");
}

export function verbText(r: RolloutModel): string {
  switch (r.next) {
    case "review":
      return "Review on GitHub";
    case "start":
      return "Start rollout";
    case "merge":
      return "Merge";
    case "dispatch":
      return "Dispatch";
    case "rerun":
      return "Re-run once";
    case "retarget":
      return "Retarget";
    case "env":
      return "Wait for the environment";
    case "stopped":
      return "Fix forward";
    case "release":
      return "Fleet Release";
    default:
      return r.reviews.length > 0 ? "Review on GitHub" : "Watch";
  }
}

export function rolloutWords(r: RolloutModel, now: Date, context?: Pick<CoreContext, "timeStyle">): RolloutWords {
  const target = short(r.target.sha);
  const reaches = reachedPaths(r);
  const base = {
    next: nextSentence(r),
    verb: verbText(r),
    plan: planText(r),
    watch: watchText(r, now, context),
    reaches: reaches.length > 0 ? reaches.join(" · ") : r.consequences.join(", "),
  };
  const lanesText = r.borrows
    ? `every PR and every merge takes a deploy lane: ${plural(r.lanes.needed, "lane")}${r.lanes.cap ? `, ${r.lanes.cap} at a time` : ""}`
    : "no PR borrows a deploy lane";
  const reach = r.consequences.length > 0 ? names(r.consequences) : "files the forks sync";
  if (r.phase === "ready") {
    const one = r.from && r.forks.every((f) => !f.unread);
    return {
      ...base,
      title: `${plural(r.reaching, "change")} on main ${r.reaching === 1 ? "reaches" : "reach"} all ${r.total} forks`,
      sub: [plural(r.changes.length, "merge"), r.consequences.join(", "), "no PR carries it yet"]
        .filter(Boolean)
        .join(" · "),
      cause: `osdu-spi main ${target} is ${plural(r.changes.length, "merge")} past what ${one ? "every fork runs" : "the oldest fork runs"}${r.from ? ` (${short(r.from.sha)})` : ""}${r.reaching < r.changes.length ? `; ${r.reaching} of them change files the forks sync` : ""}.`,
      effect: `The change reaches ${reach}, so ${lanesText}.`,
    };
  }
  if (r.phase === "stopped") {
    const stop = r.stops[0];
    const held = r.forks.filter((f) => !f.onTarget && !f.stop).length;
    return {
      ...base,
      title: `Rollout to template ${target} stopped at ${names(r.forks.filter((f) => f.stop).map((f) => f.service))}`,
      sub: `${r.merged} of ${r.total} merged · ${plural(r.mainGreen, "main run")} green · ${r.stops.length} red · ${plural(held, "fork")} held`,
      cause: `${stop ? whose(stop.service) : "A fork's"} ${stop?.stop?.where === "PR" ? "Validation failed on its template PR" : "main run failed after its merge"}${stop?.stop?.why === "environment" ? ", on the environment again after its one re-run" : ", a failure of the change"}.`,
      effect: `Merges and dispatches pause; ${plural(held, "fork")} wait on the fix.`,
    };
  }
  if (r.phase === "done") {
    return {
      ...base,
      title: `Every fork runs template ${target}`,
      sub: `${r.total} of ${r.total} merged · every main run green`,
      cause: `Every fork merged its template-sync PR to ${target}.`,
      effect: `${releasedText(r)} of ${r.total} forks have released on it.`,
    };
  }
  return {
    ...base,
    title: `Rollout to template ${target}`,
    sub: `${r.merged} of ${r.total} merged · ${r.lanes.cap === null ? "unpaced" : `${r.lanes.busy} of ${r.lanes.cap} lanes busy`}`,
    cause: `osdu-spi main ${target} is on its way to the fleet: ${r.merged} of ${r.total} forks merged.`,
    effect: `The change reaches ${reach}, so ${lanesText}${r.lanes.needed > 0 ? " still to go" : ""}.`,
  };
}
