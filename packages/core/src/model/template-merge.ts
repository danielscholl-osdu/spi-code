// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { ROLLOUT_PATH, resolveRollout } from "../collect/fleet.js";
import { AUTOMATION_APP, GITLAB_EVERY_MS, SWEEP_MS, TEMPLATE_REPO } from "../config.js";
import type { CoreContext } from "../context.js";
import type { ReadRecord } from "../evidence/index.js";
import type { Facts, PrFact, TemplateProofFact, TemplateRequiredCheck } from "../facts.js";
import type { SweepReads } from "../sweep/index.js";
import { clip } from "../util.js";
import { latestChecks } from "./checks.js";
import { buildModel, type Model } from "./index.js";
import type { RolloutFork } from "./rollout.js";
import { heldGates, type TemplateRow } from "./template.js";
import {
  assessTemplateProofs,
  isTemplateProofCandidate,
  type TemplateProofAssessment,
  templateProofKey,
  templateProofObject,
  templateReadCurrent,
} from "./template-proof.js";

const NOT_READ = "not read";
const unreadCoreGate = (gate: string) =>
  gate === NOT_READ || gate === "rules not read" || gate === "checks not read" ||
  gate === "review not read" || gate === "mergeability not read";
const ACTIONS_APP_ID = 15368;
const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);
const RED_CONCLUSIONS: ReadonlySet<string> = new Set([
  "FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "CANCELLED", "STALE",
]);
const IN_FLIGHT_CHECKS: ReadonlySet<string> = new Set([
  "QUEUED", "IN_PROGRESS", "REQUESTED", "WAITING", "PENDING",
]);

function freshRead(record: ReadRecord | undefined, now: number, interval = SWEEP_MS): boolean {
  return !!record &&
    record.failure === undefined &&
    record.retainedFrom === undefined &&
    !record.inferred &&
    record.completeness.kind === "complete" &&
    now - Date.parse(record.observedAt) <= 2 * interval;
}

function freshObject(
  reads: readonly ReadRecord[],
  source: string,
  object: string,
  now: number,
): boolean {
  const matching = reads.filter((record) => record.source === source && record.object === object);
  const latest = Math.max(...matching.map((record) => Date.parse(record.observedAt)));
  return Number.isFinite(latest) &&
    matching.filter((record) => Date.parse(record.observedAt) === latest)
      .every((record) => freshRead(record, now));
}

function freshProofRead(reads: readonly ReadRecord[], object: string, now: number): boolean {
  return freshObject(reads, TEMPLATE_REPO, object, now);
}

export interface TemplateMergeRolloutReads {
  model: boolean;
  order: boolean;
}

export function templateMergeRolloutHolds(
  fork: RolloutFork | undefined,
  reads: TemplateMergeRolloutReads,
): RolloutFork["mergeHolds"] {
  const holds = [...(fork?.mergeHolds ?? [])];
  if (!reads.model || !fork || fork.unread || fork.stage === "Not read")
    holds.push({ reason: "rollout not read", unread: true });
  if (!reads.order) holds.push({ reason: "merge ordering not read", unread: true });
  return holds;
}

function isAutomationAuthor(author: string | undefined, bot: boolean | undefined): boolean {
  return bot === true &&
    [AUTOMATION_APP, `app/${AUTOMATION_APP}`, `${AUTOMATION_APP}[bot]`].includes(author ?? "");
}

function pullRefsMatch(pr: PrFact, refs: TemplateProofFact["pullRefs"]): boolean {
  return !!refs &&
    refs.head === pr.head && refs.base === pr.base &&
    refs.headRepo.toLowerCase() === pr.headRepo?.toLowerCase() &&
    refs.baseRepo.toLowerCase() === pr.baseRepo?.toLowerCase();
}

type Checks = NonNullable<TemplateProofFact["checks"]>;
type CheckRun = Checks["runs"][number];

function checkSource(run: CheckRun) {
  return run.appSlug ?? run.appId ?? "unknown app";
}

function matchesRule(run: CheckRun, rule: TemplateRequiredCheck) {
  return run.context === rule.context &&
    (rule.integrationId === undefined || run.appId === rule.integrationId);
}

function checkResult(required: TemplateRequiredCheck, checks: Checks) {
  const named = checks.runs.filter(({ context }) => context === required.context);
  const legacy = checks.statuses.some(({ context }) => context === required.context);
  const pinned = required.integrationId !== undefined;
  const results = named.filter((run) => matchesRule(run, required));
  const sources = new Map<number | undefined, string | number>();
  for (const run of results) {
    if (run.appSlug || !sources.has(run.appId)) sources.set(run.appId, checkSource(run));
  }
  const completed = results.filter(({ status }) => status === "COMPLETED");
  const neutral = completed.find(({ conclusion, title }) => conclusion === "NEUTRAL" && title?.trim());
  const state = (() => {
    if (!pinned) {
      if (legacy && named.length > 0) return "conflicting sources";
      // The combined status endpoint returns only the latest status per context.
      if (legacy || sources.has(undefined)) return "source not proved";
    }
    if (results.length === 0) return named.length > 0 || legacy ? "wrong source" : "missing";
    if (completed.some(({ conclusion }) => !PASSING_CONCLUSIONS.has(conclusion ?? "")))
      return "failing";
    if (!pinned && completed.length < results.length) return "pending";
    if (completed.some(({ conclusion }) => conclusion === "SKIPPED")) return "skipped";
    return completed.length === results.length ? "green" : "pending";
  })();
  const source = neutral && checkSource(neutral);
  return {
    ...required,
    sources: [...sources.values(), ...(legacy && !pinned ? ["commit status"] : [])],
    state,
    ...(state === "green" && neutral?.title
      ? {
          detail: clip(
            `${source === "github-advanced-security" ? "code scanning" : source} neutral: ${neutral.title}`,
            100,
          ),
        }
      : {}),
  };
}

function unstableChecks(rules: readonly TemplateRequiredCheck[], checks: Checks) {
  const holds: { reason: string; unread?: boolean }[] = [];
  const unrequired: { context: string; source: string | number; status: string }[] = [];
  for (const run of checks.runs) {
    if (rules.some((rule) => matchesRule(run, rule))) continue;
    if (run.status === "COMPLETED") {
      if (!PASSING_CONCLUSIONS.has(run.conclusion ?? "")) holds.push({ reason: `fails ${run.context}` });
    } else if (run.appId === ACTIONS_APP_ID || run.appSlug === "github-actions") {
      holds.push({ reason: `checks running: ${run.context}` });
    } else if (run.appId === undefined || !IN_FLIGHT_CHECKS.has(run.status)) {
      holds.push({ reason: "checks not read", unread: true });
    } else {
      unrequired.push({ context: run.context, source: checkSource(run), status: run.status });
    }
  }
  for (const status of checks.statuses) {
    if (status.state !== "SUCCESS" && !rules.some((rule) => rule.integrationId === undefined && rule.context === status.context))
      holds.push({ reason: `commit status ${status.context}: ${status.state.toLowerCase()}` });
  }
  return { holds, unrequired };
}

const REVIEW_STANDING: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

function approvalAtHead(reviews: NonNullable<TemplateProofFact["reviews"]>, head: string, before?: number) {
  const decisive = reviews.filter(({ state }) =>
    state === "APPROVED" || state === "CHANGES_REQUESTED" || state === "DISMISSED",
  );
  if (decisive.some(({ reviewer }) => reviewer === undefined)) return NOT_READ;
  // GitHub returns reviews in chronological order. Only a reviewer's latest opinion counts.
  const latest = new Map(decisive.map((review) => [review.reviewer, review]));
  const atHead = [...latest.values()].filter(({ headSha }) => headSha === head);
  const standing = atHead.filter(({ authorAssociation }) =>
    authorAssociation !== undefined && REVIEW_STANDING.has(authorAssociation),
  );
  if (standing.some(({ state }) => state === "CHANGES_REQUESTED")) return "changes requested";
  if (atHead.some(({ authorAssociation }) => authorAssociation === undefined)) return NOT_READ;
  const approvals = standing.filter(({ state }) => state === "APPROVED");
  if (before === undefined) return approvals.length > 0;
  const active = new Map<number | undefined, typeof decisive>();
  for (const review of decisive) {
    const { reviewer, headSha, state } = review;
    if (headSha !== head || state !== "APPROVED") active.delete(reviewer);
    else active.set(reviewer, [...(active.get(reviewer) ?? []), review]);
  }
  const earlier = approvals.flatMap(({ reviewer }) => active.get(reviewer) ?? []);
  const times = earlier
    .filter(({ authorAssociation }) => authorAssociation !== undefined &&
      REVIEW_STANDING.has(authorAssociation))
    .map(({ submittedAt }) => Date.parse(submittedAt ?? ""));
  return times.some((at) => at < Math.floor(before / 1000) * 1000)
    ? true : times.some((at) => !Number.isFinite(at)) ||
      earlier.some(({ authorAssociation }) => authorAssociation === undefined) ? NOT_READ : false;
}

function freshDelta(proof: TemplateProofFact | undefined, reads: readonly ReadRecord[], pr: PrFact) {
  if (!proof?.mergeBaseSha || !proof.delta || proof.headSha !== pr.headSha ||
    (pr.baseSha !== undefined && proof.baseSha !== pr.baseSha)) return false;

  const { repo, number, baseSha, headSha, mergeBaseSha } = proof;
  const expected = [
    templateProofObject(repo, number, "delta", baseSha, headSha),
    templateProofObject(repo, number, "tree", mergeBaseSha),
    templateProofObject(repo, number, "tree", headSha),
  ].sort();
  const recorded = [...proof.reads.delta].sort();
  return recorded.length === expected.length &&
    expected.every((object, index) => object === recorded[index] &&
      templateReadCurrent(reads, object, TEMPLATE_REPO, (record) => !record.inferred));
}

export interface TemplateMergeBinding {
  headSha: string;
  baseSha: string;
}

export interface TemplateMergeInput {
  repo: string;
  pr: PrFact;
  prRead?: ReadRecord;
  forkHead?: string;
  proof?: TemplateProofFact;
  proofReads: readonly ReadRecord[];
  syncVariables?: { syncMode?: string } | null;
  syncVariablesRead?: ReadRecord;
  held?: TemplateMergeBinding & { assessment: TemplateProofAssessment };
  rolloutHolds?: readonly RolloutFork["mergeHolds"][number][];
  binding?: TemplateMergeBinding;
  approvedBefore?: number;
  now: number;
}

/** The same evidence and binding requirements apply to a sweep and to an approval-time read. */
export function evaluateTemplateMerge({
  repo, pr, prRead, forkHead, proof, proofReads, syncVariables, syncVariablesRead,
  held, rolloutHolds, binding, approvedBefore, now,
}: TemplateMergeInput) {
  const read = freshRead(prRead, now);
  const headSha = (read && pr.headSha) || NOT_READ;
  const baseSha = (read && pr.baseSha) || NOT_READ;
  const pullRead = proof?.repo === repo && proof.number === pr.number &&
    freshProofRead(proofReads, proof.reads.pull, now);
  const bound = !!proof && pullRead && proof.headSha === headSha && proof.baseSha === baseSha &&
    pullRefsMatch(pr, proof.pullRefs);
  const rules = bound && proof && freshProofRead(proofReads, proof.reads.rules, now)
    ? proof.rules
    : undefined;
  const reviews = bound && proof && freshProofRead(proofReads, proof.reads.reviews, now)
    ? proof.reviews
    : undefined;
  const checks = bound && proof && !pr.checksCut && proof.reads.checks.length === 2 &&
    proof.reads.checks.every((object) => freshProofRead(proofReads, object, now))
    ? proof.checks
    : undefined;

  const author = (read && pr.author) || NOT_READ;
  const automation = read ? (pr.authorApp ?? NOT_READ) : NOT_READ;
  const branch = (read && pr.head) || NOT_READ;
  const headRepo = (read && pr.headRepo) || NOT_READ;
  const baseRepo = (read && pr.baseRepo) || NOT_READ;
  const base = (read && pr.base) || NOT_READ;
  const draft = read && !pr.draftUnread ? pr.draft : NOT_READ;
  const reviewDecision = (read && pr.reviewDecision) || NOT_READ;
  const approval = reviews ? approvalAtHead(reviews, headSha, approvedBefore) : NOT_READ;
  const requiredChecks = rules
    ? rules.requiredChecks.map((required) =>
        checks ? checkResult(required, checks) : { ...required, state: NOT_READ },
      )
    : NOT_READ;
  const mergeState = (read && pr.mergeState) || NOT_READ;
  const unstable = (mergeState === "UNSTABLE" || approvedBefore !== undefined) && rules && checks
    ? unstableChecks(rules.requiredChecks, checks)
    : undefined;
  const autoMerge = bound ? (proof?.autoMerge ?? NOT_READ) : NOT_READ;
  const queueRequired = rules?.mergeQueueRequired === true
    ? true
    : read ? (pr.queueRequired ?? NOT_READ) : NOT_READ;
  const queueEntry = read && pr.queueEntry !== undefined ? pr.queueEntry : NOT_READ;
  const modeRead = !!syncVariables && freshRead(syncVariablesRead, now, GITLAB_EVERY_MS);
  const syncMode = modeRead ? (syncVariables?.syncMode ?? "unset") : NOT_READ;
  const groupProof = held && bound && held.headSha === headSha && held.baseSha === baseSha
    ? held.assessment
    : undefined;
  const pinnedGreen = new Set(requiredChecks === NOT_READ ? [] : requiredChecks
    .filter((check) => check.integrationId !== undefined && check.state === "green")
    .map(({ context }) => context));
  const corePr = {
    ...pr,
    // The exact-head app read resolves same-name rollup checks for a pinned rule.
    checks: pr.checks.map((check) => pinnedGreen.has(check.name)
      ? { ...check, status: "COMPLETED", conclusion: "SUCCESS" }
      : check),
  };
  const coreHeldGates = read && groupProof
    ? heldGates({
        pr: corePr,
        failures: [],
        proof: groupProof,
      }).filter((gate) => mergeState !== "UNSTABLE" || gate !== "mergeability not read")
    : NOT_READ;

  const bindingHolds: { reason: string; unread: boolean }[] = [];
  const hold = (reason: string, unread = false) => bindingHolds.push({ reason, unread });
  if (!read) hold("pull request not read", true);
  if (!isAutomationAuthor(pr.author, pr.authorApp) || !read)
    hold("template automation author not proved", author === NOT_READ || automation === NOT_READ);
  if (!branch.startsWith("template-sync/") || branch === "template-sync/")
    hold("template-sync branch not proved", branch === NOT_READ);
  if (headRepo.toLowerCase() !== repo.toLowerCase()) hold(
    headRepo === NOT_READ ? "head repository not read" : "head is in another repository",
    headRepo === NOT_READ,
  );
  if (baseRepo.toLowerCase() !== repo.toLowerCase() || base !== "main") hold(
    baseRepo === NOT_READ || base === NOT_READ ? "base branch not read" : "base is not the fork's main",
    baseRepo === NOT_READ || base === NOT_READ,
  );
  if (pr.repo !== repo || headSha === NOT_READ || baseSha === NOT_READ ||
    !forkHead || !pullRead || !proof?.pullRefs)
    hold("head and base binding not read", true);
  else {
    const moved = forkHead !== baseSha || proof.headSha !== headSha || proof.baseSha !== baseSha ||
      (binding && (binding.headSha !== headSha || binding.baseSha !== baseSha));
    if (!bound || moved) hold("head or base moved", !moved &&
      [branch, base, headRepo, baseRepo].includes(NOT_READ));
  }
  const deltaRead = freshDelta(proof, proofReads, pr);
  if (!deltaRead) hold("template delta not read", true);
  else if (baseSha === NOT_READ) hold("merge base not read", true);
  else if (proof?.mergeBaseSha !== baseSha) hold("merge base is not at the bound base");
  if (pr.state !== "OPEN" || proof?.pullState !== "OPEN")
    hold("open pull request not proved", !((read && pr.state && pr.state !== "OPEN") ||
      (pullRead && proof?.pullState && proof.pullState !== "OPEN")));
  if (draft !== false) hold(draft === true ? "draft pull request" : "draft state not read", draft === NOT_READ);

  if (!rules) hold("branch rules not read", true);
  else {
    if (!rules.strict) hold("required checks are not strict");
    if (!rules.codeOwnerReview || !rules.dismissStaleReviews || !rules.lastPushApproval)
      hold("branch rules do not require the bound review");
  }
  if (reviewDecision === "REVIEW_REQUIRED") hold("needs review");
  else if (reviewDecision === "CHANGES_REQUESTED") hold("changes requested");
  else if (reviewDecision !== "APPROVED") hold("review decision not read", true);
  else if (approval === "changes requested") hold(approval);
  else if (approval !== true) hold(
    approval === NOT_READ ? "bound approval not read" : "no approval at the bound head",
    approval === NOT_READ,
  );

  if (requiredChecks !== NOT_READ) {
    if (requiredChecks.length === 0) hold("no required checks proved");
    for (const check of requiredChecks) {
      if (check.state !== "green") {
        const detail = "detail" in check && check.detail;
        hold(`${check.context}: ${check.state}${detail ? ` (${detail})` : ""}`,
          check.state === NOT_READ || check.state === "source not proved");
      }
    }
  }
  if (mergeState === "UNSTABLE") {
    if (!checks) hold("checks not read", true);
  } else if (mergeState !== "CLEAN") hold(
    mergeState === NOT_READ ? "merge state not read" : `merge state ${mergeState}`,
    mergeState === NOT_READ || mergeState === "UNKNOWN",
  );
  for (const { reason, unread } of unstable?.holds ?? []) hold(reason, unread);
  if (autoMerge !== false) hold(autoMerge === true ? "auto-merge is on" : "auto-merge not read", autoMerge === NOT_READ);
  if (queueRequired !== false) hold(
    queueRequired === true ? "base requires a merge queue" : "merge queue requirement not read",
    queueRequired === NOT_READ,
  );
  if (queueEntry !== null) hold(
    queueEntry === NOT_READ ? "merge queue entry not read" : "pull request is in the merge queue",
    queueEntry === NOT_READ,
  );
  if (!modeRead || syncMode === "mirror")
    hold(modeRead ? "mirror fork" : "sync mode not read", !modeRead);
  if (coreHeldGates === NOT_READ) hold("core held gates not read", true);
  else for (const gate of coreHeldGates) {
    const reason = groupProof?.reasons[gate] ?? gate;
    if ((!deltaRead && reason === "the PR delta is not read") ||
      (gate === "review not read" && reviewDecision === NOT_READ) ||
      (gate === "mergeability not read" && mergeState === NOT_READ)) continue;
    hold(reason, unreadCoreGate(gate));
  }
  if (!rolloutHolds) hold("rollout not read", true);
  else bindingHolds.push(...rolloutHolds);

  const phaseRefusals: string[] = [];
  let reviewRefusal: string | undefined;
  if (approvedBefore !== undefined) {
    if (read && binding && headSha !== NOT_READ && headSha !== binding.headSha)
      phaseRefusals.push("pull request head changed");
    if (read && pr.state === "MERGED") phaseRefusals.push("already merged on GitHub");
    else if (read && pr.state === "CLOSED")
      phaseRefusals.push("pull request closed without merging");
    if (draft === true) phaseRefusals.push("draft pull request");
    const earlier = reviews?.filter(({ state, headSha: at, authorAssociation: by }) => state === "APPROVED" &&
      at === (binding?.headSha ?? headSha) && (!by || REVIEW_STANDING.has(by)))
      .map(({ authorAssociation, submittedAt }) => authorAssociation ? Date.parse(submittedAt ?? "") : NaN);
    if (reviewDecision === "CHANGES_REQUESTED" || approval === "changes requested")
      reviewRefusal = "changes requested";
    else if (reviewDecision === "REVIEW_REQUIRED" || (reviewDecision === "APPROVED" && approval === false))
      reviewRefusal = earlier?.some((at) => at < Math.floor(approvedBefore / 1000) * 1000)
        ? "approval no longer holds"
        : earlier?.every(Number.isFinite) ? "not approved yet" : "review required · earlier approval not read";
    if (reviewRefusal) phaseRefusals.push(reviewRefusal);
    if (checks?.runs.some(({ status, conclusion }) =>
      status === "COMPLETED" && RED_CONCLUSIONS.has(conclusion ?? "")) ||
      checks?.statuses.some(({ state }) => state === "FAILURE" || state === "ERROR") ||
      (read && !pr.checksCut && latestChecks(corePr.checks).some(({ status, conclusion }) =>
        status === "COMPLETED" && RED_CONCLUSIONS.has(conclusion ?? ""))))
      phaseRefusals.push("checks failed");
    if (mergeState === "DIRTY") phaseRefusals.push("conflicts with main");
    if (autoMerge === true) phaseRefusals.push("auto-merge is on");
    if (queueRequired === true) phaseRefusals.push("base requires a merge queue");
    if (queueEntry !== null && queueEntry !== NOT_READ)
      phaseRefusals.push("pull request is in the merge queue");
  }

  const reasons = bindingHolds.map(({ reason }) => reason);
  return {
    eligible: reasons.length === 0 && phaseRefusals.length === 0,
    bindingHolds,
    ...(approvedBefore !== undefined ? { phaseRefusals, reviewRefusal } : {}),
    ...(!read ? { heldReason: "pull request not read" }
      : reasons.length ? { heldReason: [...new Set(reasons)].join(". ") } : {}),
    evidence: {
      author, automation, branch, headRepo, baseRepo, base, headSha, baseSha, draft,
      reviewDecision, approvalAtHead: approval === "changes requested" ? false : approval,
      requiresLastPushApproval: rules?.lastPushApproval ?? NOT_READ,
      requiredChecks, mergeState, autoMerge, queueRequired, queueEntry, syncMode,
      coreHeldGates,
      unrequiredChecks: unstable?.unrequired ?? [],
    },
  };
}

function orderingRead(facts: Facts, context: CoreContext, reads: SweepReads, now: number) {
  if (facts.fleet.error !== undefined) return false;
  const fleetReads = reads.fleet ?? [];
  const path = context.paths.rolloutFile;
  if (path && fleetReads.some(({ source, object }) => source === "file" && object === path))
    return freshObject(fleetReads, "file", path, now) &&
      !!context.rollout && !context.rollout.orderingUnread;
  if (!freshObject(fleetReads, TEMPLATE_REPO, ROLLOUT_PATH, now)) return false;
  const config = resolveRollout(facts.fleet.data, context.voice).rollout;
  if (config?.orderingUnread || (!config && facts.fleet.data?.rollout !== null)) return false;
  const observed = config?.ordering ?? [];
  const applied = context.rollout?.ordering ?? [];
  return observed.length === applied.length && observed.every(({ service, after }, i) =>
    applied[i]?.service === service && applied[i]?.after.length === after.length &&
    after.every((predecessor, j) => applied[i]?.after[j] === predecessor),
  );
}

export function templateMergeRolloutReads(
  facts: Facts,
  context: CoreContext,
  reads: SweepReads,
  now = context.clock.now().getTime(),
): TemplateMergeRolloutReads {
  return {
    model: facts.github.error === undefined && facts.template.error === undefined &&
      freshObject(reads.github ?? [], "github", TEMPLATE_REPO, now),
    order: orderingRead(facts, context, reads, now),
  };
}

export function projectTemplateMerges(
  facts: Facts,
  context: CoreContext,
  reads: SweepReads,
  now = context.clock.now().getTime(),
  model: Model = buildModel(facts, new Date(now), { reads }, context),
) {
  const github = facts.github.data;
  const proofs = facts.template.error === undefined ? facts.template.data?.proofs : undefined;
  const proofReads = reads.template ?? [];
  const rolloutReads = templateMergeRolloutReads(facts, context, reads, now);
  const rolloutForks = new Map(model.rollout?.forks.map((fork) => [fork.repo, fork]));
  const forks = context.fleet.forks.map(({ repo, id: service }) => {
    const repository = github?.repos[repo];
    const list = github?.lists?.[repo]?.pullRequests;
    const rows = list?.data?.rows ?? repository?.prs ?? [];
    const prRead = facts.github.error === undefined ? list?.read : undefined;
    const listRead = freshRead(prRead, now) && list?.data?.total === rows.length;
    const repoRead = (reads.github ?? []).find((record) =>
      record.source === "github" && record.object === repo,
    );
    const cut = prRead?.completeness.kind === "cut" ? prRead.completeness
      : repoRead?.completeness.kind === "cut" ? repoRead.completeness : undefined;
    const forkHead = listRead && freshRead(repoRead, now) ? repository?.head?.sha : undefined;
    const syncVariablesRead = facts.fleet.error === undefined
      ? reads.fleet?.find((record) => record.source === repo && record.object === "actions/variables")
      : undefined;
    return { repo, service, listRead, prRead, forkHead, syncVariablesRead, rows, cut, marker: repository?.marker };
  });
  const candidates = forks.flatMap((fork) => fork.rows.filter(isTemplateProofCandidate).map((pr) => ({
    fork, pr, proof: proofs?.[templateProofKey(fork.repo, pr.number)],
  })));
  const sharedProofs: Record<string, TemplateProofFact> = {};
  const shared = candidates.map(({ fork, pr, proof }): TemplateRow => {
    if (fork.forkHead && fork.marker && pr.headMarker &&
      isAutomationAuthor(pr.author, pr.authorApp) &&
      pr.head.startsWith("template-sync/") && pr.head !== "template-sync/" &&
      pr.repo === fork.repo && pr.base === "main" &&
      pr.headRepo?.toLowerCase() === fork.repo.toLowerCase() &&
      pr.baseRepo?.toLowerCase() === fork.repo.toLowerCase() &&
      proof && proof.repo === fork.repo && proof.number === pr.number &&
      proof.headSha === pr.headSha && proof.baseSha === pr.baseSha &&
      pullRefsMatch(pr, proof.pullRefs) &&
      pr.state === "OPEN" && proof.pullState === "OPEN" &&
      freshProofRead(proofReads, proof.reads.pull, now)) {
      sharedProofs[templateProofKey(fork.repo, pr.number)] = freshDelta(proof, proofReads, pr)
        ? proof : { ...proof, delta: undefined };
    }
    return {
      service: fork.service, repo: fork.repo, forkHead: fork.forkHead, marker: fork.marker,
      pr, ready: false, failures: [], dependabot: [], delivery: { state: "unknown" },
    };
  });
  const { assessments } = assessTemplateProofs(shared, sharedProofs, { template: proofReads }, () => false, true);
  return {
    forksNotRead: forks.filter((fork) => !fork.listRead || fork.cut || fork.rows.some(({ labelsCut }) => labelsCut))
      .map(({ repo }) => repo),
    pullRequests: candidates.map(({ fork, pr, proof }) => {
      const key = templateProofKey(fork.repo, pr.number);
      const assessment = assessments[key];
      const held = sharedProofs[key] && proof && assessment
        ? { headSha: proof.headSha, baseSha: proof.baseSha, assessment }
        : undefined;
      const rollout = rolloutForks.get(fork.repo);
      const rolloutHolds = templateMergeRolloutHolds(rollout, rolloutReads);
      const evaluated = evaluateTemplateMerge({
        repo: fork.repo, pr, proof, proofReads, now,
        prRead: fork.listRead ? fork.prRead : undefined,
        forkHead: fork.forkHead,
        syncVariables: facts.fleet.data?.vars[fork.repo],
        syncVariablesRead: fork.syncVariablesRead,
        held,
        rolloutHolds,
      });
      const cut = fork.cut && `GitHub ${fork.cut.reason === "pullRequests"
        ? "pull requests" : fork.cut.reason} list cut (${fork.cut.read} of ${fork.cut.total})`;
      return {
        service: fork.service,
        repo: fork.repo,
        number: pr.number,
        url: pr.url,
        templateCommit: pr.headMarker,
        held,
        rolloutHolds,
        read: fork.listRead ? "read" as const : NOT_READ,
        ...evaluated,
        ...(cut ? {
          eligible: false,
          heldReason: [evaluated.heldReason, cut].filter(Boolean).join(". "),
        } : {}),
      };
    }),
  };
}
