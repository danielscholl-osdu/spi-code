// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { githubUrl, TEMPLATE_REPO } from "../config.js";
import type { ReadRecord } from "../evidence/index.js";
import type {
  PrFact,
  RepoFact,
  RunFact,
  SyncedPaths,
  TemplateChange,
  TemplateFacts,
} from "../facts.js";
import { classifyPr, type Failure, type PrClass, prFailures } from "./attribution.js";
import {
  failedChecks,
  latestChecks,
  pendingChecks,
  type PrVerdict,
  prVerdict,
} from "./checks.js";
import type { LineModel } from "./lines.js";
import { short } from "../util.js";
import type { NextSyncProjection } from "./next-sync.js";
import { nextFire, toCrons } from "./schedule.js";
import { semverCmp } from "./stack.js";
import {
  assessTemplateProofs,
  type TemplateProofAssessment,
  type TemplateReviewPosition,
} from "./template-proof.js";
import { verifiedForks } from "./verified.js";

export interface TemplateRow {
  service: string;
  repo: string;
  forkHead?: string;
  marker?: string;
  label?: string;
  target?: string;
  behind?: number;
  prsIncomplete?: true;
  pr?: PrFact;
  verdict?: PrVerdict;
  failures: Failure[];
  awaitingRun?: boolean;
  delivery: { run?: RunFact; state: "ok" | "failed" | "stale" | "unknown" };
  syncing?: RunFact;
  dispatched?: string;
  // Approved, green and not a draft: what Roll out would merge.
  ready: boolean;
  proof?: TemplateProofAssessment;
  dependabot: PrFact[];
}

// An open PR on osdu-spi itself: a change waiting to enter the engineering system.
export interface TemplatePr {
  pr: PrFact;
  cls: PrClass;
  verdict: PrVerdict;
  failures: Failure[];
}

// Merged PRs since the newest release, or, when none, the ones that release took.
export interface TemplateMerged {
  tag: string;
  after: boolean;
  n: number;
  dependabot: number;
}

// What a template change does to a fork, read from the synced paths it touches.
export type Consequence = "images" | "actions" | "workflows" | "settings" | "fork resources";
const CONSEQUENCE_ORDER: ReadonlyArray<Consequence> = Object.freeze([
  "images",
  "actions",
  "workflows",
  "settings",
  "fork resources",
]);

// One step of the template's history: the changes from the next older fork
// position up to this one, and how far across the fleet they have spread.
export interface TemplateStep {
  label: string;
  marker: string;
  head: boolean;
  url?: string;
  changes: TemplateChange[];
  consequences: Consequence[];
  templateOnly: number;
  unread: number;
  // Per change sha: what it reaches and the synced paths it touches; null while its files are unread.
  reach: Record<string, { consequences: Consequence[]; paths: string[] } | null>;
  adopted: string[];
  waiting: string[];
  failing: string[];
  noPr: string[];
  unmeasured: string[];
}

export interface TemplateModel {
  head?: { sha: string; at: string };
  target?: { sha: string; at: string; label: string };
  // First-parent template history from main back to the oldest proved commit.
  history: string[];
  ahead: Record<string, number>;
  latestTag?: string;
  release?: { tag: string; at: string; url: string };
  mainAhead?: number;
  releasePr?: PrFact;
  next?: string;
  // Template main as git names it: the latest tag, or "v1.3.0 +6" past it.
  headLabel: string;
  rows: TemplateRow[];
  reviewPosition?: TemplateReviewPosition;
  // Forks on the template head, verified or not; no surface counts this as adoption.
  current: number;
  // Forks verified on the target template revision (PS-18): the count every surface shows.
  verified: number;
  waiting: number;
  behindNoPr: number;
  unmeasured: number;
  changes: (TemplateChange & { forks: number; label?: string; missing: string[] })[];
  commits: number;
  steps: TemplateStep[];
  // Forks on the newest release or past it, of the forks whose position was read.
  onRelease: number;
  read: number;
  prs: TemplatePr[];
  merged?: TemplateMerged;
  nextSync?: string;
  nextSyncProjection?: NextSyncProjection;
}

export interface EffectiveTemplateTarget {
  target?: { sha: string; at: string; label: string };
  history: string[];
  ahead?: Record<string, number>;
}

function currentRead(
  records: readonly ReadRecord[] | undefined,
  area: string,
  object: string,
): boolean {
  if (!records) return false;
  const own = records.filter(
    (record) => record.source === area && record.object === object,
  );
  const selected = own.length > 0
    ? own
    : records.filter(
        (record) =>
          record.source === area && record.object === area ||
          area === TEMPLATE_REPO &&
          (
            record.source === "template" && record.object === "template" ||
            record.source === TEMPLATE_REPO && record.object === "compare"
          ),
      );
  if (selected.length === 0) return false;
  const latest = Math.max(...selected.map((record) => Date.parse(record.observedAt)));
  return selected
    .filter((record) => Date.parse(record.observedAt) === latest)
    .every((record) =>
      record.failure === undefined &&
      record.retainedFrom === undefined &&
      record.completeness.kind === "complete",
    );
}

function legacyOrRead(
  records: readonly ReadRecord[] | undefined,
  area: string,
  object: string,
  held: boolean,
): boolean {
  return held && (records === undefined || currentRead(records, area, object));
}

export function templateMarkerRead(
  records: readonly ReadRecord[] | undefined,
  repo: string,
  marker: string | undefined,
  strict = true,
  whole = true,
): boolean {
  if (!marker) return false;
  if (!strict) return true;
  if (!records) return true;
  const own = records.filter(
    (record) => record.source === "github" && record.object === repo,
  );
  const aggregate = records.filter(
    (record) => record.source === "github" && record.object === "github",
  );
  const selected = own.length > 0 ? own : aggregate;
  return selected.length === 0 || selected.every((record) =>
    record.failure === undefined &&
    record.retainedFrom === undefined &&
    (!whole || record.completeness.kind === "complete"),
  );
}

export function targetLabel(
  facts: TemplateFacts,
  sha: string,
  newer: number | undefined,
  fallback: string,
): string {
  const collected = facts.targets?.[sha] ?? facts.compares[sha]?.label;
  if (collected) return collected;
  if (newer === undefined || newer < 0 || !facts.latestTag || facts.mainAhead === undefined)
    return fallback;
  const ahead = facts.mainAhead - newer;
  if (ahead < 0) return fallback;
  return ahead > 0 ? `${facts.latestTag} +${ahead}` : facts.latestTag;
}

/** Resolve the newest proved reaching commit and the first-parent chain that proves its ancestry. */
export function effectiveTemplateTarget(
  templateRepo: RepoFact | undefined,
  facts: TemplateFacts | undefined,
  githubReads?: readonly ReadRecord[],
  templateReads?: readonly ReadRecord[],
): EffectiveTemplateTarget {
  const head = templateRepo?.head;
  if (!head || !facts?.synced || !legacyOrRead(githubReads, "github", TEMPLATE_REPO, true)) {
    return { history: [] };
  }
  if (!legacyOrRead(
    templateReads,
    TEMPLATE_REPO,
    `repos/${TEMPLATE_REPO}/contents/.github/sync-config.json?ref=${head.sha}`,
    true,
  )) {
    return { history: [] };
  }
  const changes = new Map<string, TemplateChange>();
  const histories: string[][] = [];
  const ahead: Record<string, number> = {};
  for (const compare of Object.values(facts.compares)) {
    if (compare.head !== head.sha) continue;
    if (!legacyOrRead(
      templateReads,
      TEMPLATE_REPO,
      `repos/${TEMPLATE_REPO}/compare/${compare.marker}...${head.sha}`,
      true,
    )) continue;
    for (const change of compare.changes) changes.set(change.sha, change);
    if (compare.changes[0]?.sha === head.sha) {
      histories.push([...compare.changes.map((change) => change.sha), compare.marker]);
      ahead[compare.marker] = compare.aheadBy;
    } else if (compare.marker === head.sha) ahead[compare.marker] = 0;
  }
  const history = histories.sort((a, b) => b.length - a.length)[0] ?? [];
  const cursor = (sha: string): TemplateChange | undefined =>
    changes.get(sha) ?? facts.markers?.[sha];
  let oldest: TemplateChange | undefined;
  for (let at = 0; at < history.length; at++) {
    const change = cursor(history[at] as string);
    if (!change) return { history };
    const files = facts.files?.[change.sha];
    const fileRead =
      change.parent
        ? `files:repos/${TEMPLATE_REPO}/compare/${change.parent}...${change.sha}`
        : "template";
    if (!files || !legacyOrRead(
      templateReads,
      TEMPLATE_REPO,
      fileRead,
      true,
    )) return { history };
    oldest = change;
    if (files.some((path) => consequenceOf(path, facts.synced as SyncedPaths) !== null)) {
      return {
        target: {
          sha: change.sha,
          at: change.at,
          label: targetLabel(facts, change.sha, at, short(change.sha)),
        },
        history,
        ahead,
      };
    }
  }
  if (!oldest) return { history, ahead };
  return {
    target: {
      sha: oldest.sha,
      at: oldest.at,
      label: targetLabel(facts, oldest.sha, history.length - 1, short(oldest.sha)),
    },
    history,
    ahead,
  };
}

export function templatePosition(
  target: EffectiveTemplateTarget,
  marker: string | undefined,
  markerRead = true,
): number | undefined {
  if (!markerRead || !marker || !target.target) return undefined;
  const at = target.history.indexOf(marker);
  const goal = target.history.indexOf(target.target.sha);
  if (goal < 0) return undefined;
  if (at < 0) {
    const distance = target.ahead?.[marker];
    return distance === undefined ? undefined : Math.max(0, distance - goal);
  }
  if (at <= goal) return 0;
  return Math.max(0, (target.ahead?.[marker] ?? at) - goal);
}

export function carriesTemplateTarget(
  target: EffectiveTemplateTarget,
  marker: string | undefined,
): boolean {
  const position = templatePosition(target, marker);
  return position === 0 &&
    marker !== undefined &&
    (target.history.includes(marker) || target.ahead?.[marker] !== undefined);
}

function under(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

export function consequenceOf(path: string, synced: SyncedPaths): Consequence | null {
  if (!synced.files.includes(path) && !synced.dirs.some((d) => under(path, d))) return null;
  if (under(path, "build")) return "images";
  if (under(path, ".github/actions")) return "actions";
  if (under(path, ".github/template-workflows")) return "workflows";
  if (under(path, ".github/fork-resources")) return "fork resources";
  return "settings";
}

// "v1.2.0 +14" as a release and the commits past it; "main" or a sha is not a position.
function position(label: string | undefined): { version: string; ahead: number } | undefined {
  const m = label ? /^(v?\d+\.\d+\.\d+)(?: \+(\d+))?$/.exec(label) : null;
  return m ? { version: m[1] as string, ahead: Number(m[2] ?? 0) } : undefined;
}

export function positionCmp(a: string | undefined, b: string | undefined): number | undefined {
  const pa = position(a);
  const pb = position(b);
  if (!pa || !pb) return undefined;
  return semverCmp(pa.version, pb.version) || pa.ahead - pb.ahead;
}

// The failure that is the PR's own; ENV belongs to the stack and POLICY is expected.
export function ownFailure(row: TemplateRow): Failure | undefined {
  return row.failures.find((f) => !f.hidden && f.cls !== "ENV" && f.cls !== "POLICY");
}

function realFailure(row: TemplateRow): boolean {
  return !!ownFailure(row);
}

export function templateSteps(
  facts: TemplateFacts | undefined,
  rows: readonly TemplateRow[],
  head: { sha: string } | undefined,
  headLabel: string,
): TemplateStep[] {
  const compares = facts?.compares ?? {};
  const positions = new Map<string, { marker: string; behind: number; label: string }>();
  if (head) positions.set(head.sha, { marker: head.sha, behind: 0, label: headLabel });
  for (const row of rows) {
    const compare = row.marker ? compares[row.marker] : undefined;
    if (!compare || positions.has(compare.marker)) continue;
    const label = compare.aheadBy === 0 ? headLabel : compare.label;
    positions.set(compare.marker, { marker: compare.marker, behind: compare.aheadBy, label });
  }
  const ordered = [...positions.values()].sort((a, b) => a.behind - b.behind);
  // Whether a fork's PR takes it to this position; unknown counts as carrying it.
  const carries = (row: TemplateRow, pos: { marker: string; behind: number; label: string }) => {
    const at = row.pr?.headMarker ? positions.get(row.pr.headMarker) : undefined;
    if (at) return at.behind <= pos.behind;
    const cmp = positionCmp(row.target, pos.label);
    return cmp === undefined || cmp >= 0;
  };
  return ordered.map((pos, i) => {
    const older = ordered[i + 1];
    const newerShas = new Set(compares[pos.marker]?.shas ?? []);
    const changes = older
      ? (compares[older.marker]?.changes ?? []).filter((c) => !newerShas.has(c.sha))
      : [];
    const found = new Set<Consequence>();
    let templateOnly = 0;
    let unread = 0;
    const reach: TemplateStep["reach"] = {};
    const synced = facts?.synced;
    for (const change of changes) {
      const files = facts?.files?.[change.sha];
      if (!files || !synced) {
        unread++;
        reach[change.sha] = null;
        continue;
      }
      const paths = files.filter((f) => consequenceOf(f, synced) !== null);
      const hits = new Set(paths.map((f) => consequenceOf(f, synced) as Consequence));
      if (hits.size === 0) templateOnly++;
      for (const hit of hits) found.add(hit);
      reach[change.sha] = { consequences: CONSEQUENCE_ORDER.filter((c) => hits.has(c)), paths };
    }
    const step: TemplateStep = {
      label: pos.label,
      marker: pos.marker,
      head: pos.behind === 0,
      url: older ? githubUrl(TEMPLATE_REPO, `/compare/${older.marker}...${pos.marker}`) : undefined,
      changes,
      consequences: CONSEQUENCE_ORDER.filter((c) => found.has(c)),
      templateOnly,
      unread,
      reach,
      adopted: [],
      waiting: [],
      failing: [],
      noPr: [],
      unmeasured: [],
    };
    for (const row of rows) {
      if (row.behind === undefined) step.unmeasured.push(row.service);
      else if (row.behind <= pos.behind) step.adopted.push(row.service);
      else if (row.pr && !carries(row, pos)) step.noPr.push(row.service);
      else if (row.pr && realFailure(row)) step.failing.push(row.service);
      else if (row.pr || (row.awaitingRun && pos.behind > 0)) step.waiting.push(row.service);
      else step.noPr.push(row.service);
    }
    return step;
  });
}

export function templateReleasePr(templateRepo: RepoFact | undefined): PrFact | undefined {
  return templateRepo?.prs.find(
    (p) => p.head.startsWith("release-please--") || p.labels.includes("autorelease: pending"),
  );
}

// Whether a position like "v1.2.0 +14" sits before release `tag`; a bare sha is not known to.
export function predates(position: string | undefined, tag: string | undefined): boolean {
  const version = position ? /^v?\d+\.\d+\.\d+/.exec(position)?.[0] : undefined;
  return !!version && !!tag && semverCmp(version, tag) < 0;
}

// "chore: release 1.2.1" with tags like v1.2.0 names the next tag v1.2.1.
export function nextTag(templateRepo: RepoFact | undefined, latestTag: string | undefined) {
  const pr = templateReleasePr(templateRepo);
  const version = pr ? /release\s+v?(\S+)/i.exec(pr.title)?.[1] : undefined;
  if (!version) return undefined;
  return `${latestTag?.startsWith("v") ? "v" : ""}${version}`;
}

function isDependabot(p: { head: string; author?: string }): boolean {
  return classifyPr(p) === "dependabot";
}

export function mergedSince(templateRepo: RepoFact | undefined): TemplateMerged | undefined {
  const past = templateRepo?.pastPrs;
  const releases = [...(templateRepo?.releases ?? [])].sort(
    (a, b) => Date.parse(b.at) - Date.parse(a.at),
  );
  const latest = releases[0];
  if (!past || !latest) return undefined;
  const merged = past.filter((p) => p.mergedAt && classifyPr(p) !== "release");
  const count = (list: typeof merged, tag: string, after: boolean): TemplateMerged => ({
    tag,
    after,
    n: list.length,
    dependabot: list.filter(isDependabot).length,
  });
  const at = (p: (typeof merged)[number]) => Date.parse(p.mergedAt as string);
  const after = merged.filter((p) => at(p) > Date.parse(latest.at));
  if (after.length > 0 || !releases[1]) return count(after, latest.tag, true);
  const prev = Date.parse(releases[1].at);
  return count(
    merged.filter((p) => at(p) > prev && at(p) <= Date.parse(latest.at)),
    latest.tag,
    false,
  );
}

export function buildTemplate(
  templateRepo: RepoFact | undefined,
  facts: TemplateFacts | undefined,
  lines: readonly LineModel[],
  opts: {
    syncCrons?: readonly string[];
    now?: Date;
    details?: Parameters<typeof prFailures>[1];
    target?: EffectiveTemplateTarget;
    reads?: {
      github?: readonly ReadRecord[];
      template?: readonly ReadRecord[];
    };
  } = {},
): TemplateModel {
  const compares = facts?.compares ?? {};
  const resolved =
    opts.target ??
    effectiveTemplateTarget(templateRepo, facts, opts.reads?.github, opts.reads?.template);
  const latestTag = facts?.latestTag ?? templateRepo?.release?.tag;
  const exactHead =
    templateRepo?.head &&
    lines.length > 0 &&
    lines.every(
      (line) =>
        line.template.marker === templateRepo.head?.sha &&
        templateMarkerRead(
          opts.reads?.github,
          line.fork.repo,
          line.template.marker,
          facts?.syncs !== undefined,
        ),
    )
      ? templateRepo.head
      : undefined;
  const target: EffectiveTemplateTarget = resolved.target || !exactHead
    ? resolved
    : {
        target: {
          ...exactHead,
          label: targetLabel(
            facts ?? { compares: {} },
            exactHead.sha,
            0,
            exactHead.sha,
          ),
        },
        history: [exactHead.sha],
        ahead: { [exactHead.sha]: 0 },
      };
  const rows: TemplateRow[] = lines.map((line) => {
    const marker = line.template.marker;
    const markerRead = templateMarkerRead(
      opts.reads?.github,
      line.fork.repo,
      marker,
      facts?.syncs !== undefined,
    );
    const row: TemplateRow = {
      service: line.fork.id,
      repo: line.fork.repo,
      forkHead: line.forkHead,
      marker,
      label: line.template.label,
      target: line.template.target,
      behind: target.target
        ? templatePosition(target, marker, markerRead)
        : undefined,
      ...(line.prsIncomplete ? { prsIncomplete: true as const } : {}),
      pr: line.templatePr?.pr,
      verdict: line.templatePr ? prVerdict(line.templatePr.pr) : undefined,
      failures: line.templatePr?.failures ?? [],
      awaitingRun: line.template.awaitingRun,
      delivery: line.templateDelivery,
      ...(line.templateSyncing ? { syncing: line.templateSyncing } : {}),
      ...(line.templateDispatched ? { dispatched: line.templateDispatched } : {}),
      ready: false,
      dependabot: line.prs.filter((p) => p.prClass === "dependabot").map((p) => p.pr),
    };
    return row;
  });
  const { assessments: proofs, reviewPosition } = assessTemplateProofs(
    rows,
    facts?.proofs,
    opts.reads ?? {},
    (row, proof) => heldGates({ ...row, proof }).length > 0,
  );
  for (const row of rows) {
    const proof = proofs[row.service];
    if (proof) row.proof = proof;
    row.ready = !!row.pr && !heldBecause(row);
  }

  // A change is unadopted by every fork whose marker compare still lists it.
  const allChanges = new Map<string, TemplateChange>();
  const missing = new Map<string, string[]>();
  let commits = 0;
  for (const row of rows) {
    const compare = row.marker ? compares[row.marker] : undefined;
    if (!compare) continue;
    commits = Math.max(commits, compare.aheadBy);
    const shas = new Set(compare.shas);
    for (const change of compare.changes) {
      allChanges.set(change.sha, change);
      if (shas.has(change.sha))
        missing.set(change.sha, [...(missing.get(change.sha) ?? []), row.service]);
    }
  }
  const changes = [...allChanges.values()]
    .filter((change) =>
      !target.target ||
      target.history.indexOf(change.sha) >= target.history.indexOf(target.target.sha),
    )
    .map((c) => {
      const lacking = missing.get(c.sha) ?? [];
      const at = target.history.indexOf(c.sha);
      const label = targetLabel(
        facts ?? { compares: {} },
        c.sha,
        at >= 0 ? at : undefined,
        "",
      );
      return {
        ...c,
        forks: lacking.length,
        ...(label ? { label } : {}),
        missing: lacking,
      };
    })
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  const next = nextTag(templateRepo, latestTag);
  const headLabel = !latestTag
    ? "main"
    : facts?.mainAhead === 0
      ? latestTag
      : facts?.mainAhead
        ? `${latestTag} +${facts.mainAhead}`
        : "main";
  const read = rows.filter((r) => r.label !== undefined);
  const fire = opts.now && opts.syncCrons ? nextFire(toCrons(opts.syncCrons), opts.now) : undefined;
  const merged = mergedSince(templateRepo);
  return {
    head: templateRepo?.head,
    ...(target.target ? { target: target.target } : {}),
    history: target.history,
    ahead: target.ahead ?? {},
    latestTag,
    release: templateRepo?.release,
    mainAhead: facts?.mainAhead,
    releasePr: templateReleasePr(templateRepo),
    next,
    headLabel,
    rows,
    ...(reviewPosition ? { reviewPosition } : {}),
    current: rows.filter((r) => r.behind === 0).length,
    // buildModel counts again against the rollout once it is built.
    verified: verifiedForks(lines),
    waiting: rows.filter((r) => (r.behind ?? 0) > 0 && r.pr).length,
    behindNoPr: rows.filter((r) => (r.behind ?? 0) > 0 && !r.pr).length,
    unmeasured: rows.filter((r) => r.behind === undefined).length,
    changes,
    commits,
    steps: templateSteps(facts, rows, templateRepo?.head, headLabel),
    onRelease: read.filter((r) => r.behind === 0 || (positionCmp(r.label, latestTag) ?? -1) >= 0)
      .length,
    read: read.length,
    prs: (templateRepo?.prs ?? []).map((pr) => {
      const { prClass, failures } = prFailures(pr, opts.details ?? {});
      return { pr, cls: prClass, verdict: prVerdict(pr), failures };
    }),
    ...(merged ? { merged } : {}),
    ...(fire !== undefined ? { nextSync: new Date(fire).toISOString() } : {}),
  };
}

export function heldGates(row: Pick<TemplateRow, "pr" | "failures" | "verdict" | "proof">): string[] {
  const pr = row.pr;
  if (!pr) return [];
  const gates: string[] = [];
  if (pr.draft) gates.push("draft");
  const own = row.failures.filter(
    (f) => !f.hidden && f.cls !== "ENV" && f.cls !== "POLICY",
  );
  for (const failure of own) gates.push(`fails ${failure.check}`);
  if (row.failures.some((f) => !f.hidden && f.cls === "ENV")) gates.push("environment failure");

  const checks = latestChecks(pr.checks);
  const failed = failedChecks(pr);
  const pending = pendingChecks(pr);
  const attributedChecks = new Set(
    row.failures.filter((failure) => !failure.hidden).map((failure) => failure.check),
  );
  for (const check of failed) {
    if (!attributedChecks.has(check.name)) gates.push(`fails ${check.name}`);
  }
  for (const check of pending) gates.push(`checks running: ${check.name}`);
  if (row.verdict === "pending" && pending.length === 0) gates.push("checks running");
  if (row.verdict === "red" && failed.length === 0 && own.length === 0) gates.push("checks red");
  if (pr.checksCut || checks.filter((check) => check.workflow).length === 0) {
    gates.push("checks not read");
  }

  if (pr.reviewDecision === "CHANGES_REQUESTED") gates.push("changes requested");
  else if (pr.reviewDecision === "REVIEW_REQUIRED") gates.push("needs review");
  else if (
    pr.reviewDecision !== "APPROVED" &&
    pr.mergeState !== "CLEAN"
  ) {
    gates.push("review not read");
  }

  if (pr.mergeState === "DIRTY") gates.push("conflicts");
  else if (pr.mergeState === "BEHIND") gates.push("behind main");
  else if (
    pr.mergeState === undefined ||
    pr.mergeState === "UNKNOWN" ||
    pr.mergeState === "UNSTABLE"
  ) {
    gates.push("mergeability not read");
  } else if (
    pr.mergeState !== "CLEAN" &&
    pr.reviewDecision === "APPROVED"
  ) {
    gates.push("merge blocked");
  }
  if (row.proof) gates.push(...row.proof.gates);
  return [...new Set(gates)];
}

function gateReason(gate: string): string {
  switch (gate) {
    case "draft":
      return "is a draft";
    case "environment failure":
      return "is red on the stack";
    case "checks not read":
      return "has checks not read";
    case "review not read":
      return "has review not read";
    case "changes requested":
      return "has changes requested";
    case "needs review":
      return "needs review";
    case "conflicts":
      return "has conflicts";
    case "behind main":
      return "is behind main";
    case "merge blocked":
      return "is merge blocked";
    case "mergeability not read":
      return "has mergeability not read";
    default:
      if (gate.startsWith("checks running")) return "has checks running";
      return gate === "checks red" ? "is red" : gate;
  }
}

// Why Roll out leaves a fork's PR alone, or undefined when it is ready to merge.
export function heldBecause(row: TemplateRow): string | undefined {
  const gates = heldGates(row);
  return gates.length > 0
    ? gates.map((gate) => row.proof?.reasons[gate] ?? gateReason(gate)).join("; ")
    : undefined;
}
