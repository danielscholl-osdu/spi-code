// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { AUTOMATION_APP, GITLAB_EVERY_MS, SWEEP_MS, TEMPLATE_REPO } from "../config.js";
import type { CoreContext } from "../context.js";
import type { ReadRecord } from "../evidence/index.js";
import type { Facts, PrFact, TemplateProofFact, TemplateRequiredCheck } from "../facts.js";
import type { SweepReads } from "../sweep/index.js";
import { heldGates, type TemplateRow } from "./template.js";
import {
  assessTemplateProofs,
  isTemplateProofCandidate,
  type TemplateProofAssessment,
  templateProofKey,
  templateReadCurrent,
} from "./template-proof.js";

const NOT_READ = "not read";

function freshRead(record: ReadRecord | undefined, now: number, interval = SWEEP_MS): boolean {
  return !!record &&
    record.failure === undefined &&
    record.retainedFrom === undefined &&
    !record.inferred &&
    record.completeness.kind === "complete" &&
    now - Date.parse(record.observedAt) <= 2 * interval;
}

function freshProofRead(reads: readonly ReadRecord[], object: string, now: number): boolean {
  const matching = reads.filter((record) => record.source === TEMPLATE_REPO && record.object === object);
  const latest = Math.max(...matching.map((record) => Date.parse(record.observedAt)));
  return Number.isFinite(latest) &&
    matching.filter((record) => Date.parse(record.observedAt) === latest)
      .every((record) => freshRead(record, now));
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

function checkResult(required: TemplateRequiredCheck, checks: NonNullable<TemplateProofFact["checks"]>) {
  const named = checks.runs.filter(({ context }) => context === required.context);
  const legacy = checks.statuses.some(({ context }) => context === required.context);
  const sources = [...new Set(named.map(({ appId }) => appId ?? "unknown app"))];
  const results = required.integrationId === undefined
    ? named
    : named.filter(({ appId }) => appId === required.integrationId);
  const state = (() => {
    if (required.integrationId === undefined) {
      if (sources.length > 1 || (legacy && named.length > 0)) return "conflicting sources";
      // The combined status endpoint returns only the latest status per context.
      if (legacy || sources.includes("unknown app")) return "source not proved";
    }
    if (results.length === 0) return named.length > 0 || legacy ? "wrong source" : "missing";
    if (results.some(({ status, conclusion }) => status === "COMPLETED" && conclusion !== "SUCCESS"))
      return "failing";
    return results.every(({ status }) => status === "COMPLETED") ? "green" : "pending";
  })();
  return {
    ...required,
    sources: [...sources, ...(legacy ? ["commit status"] : [])],
    state,
  };
}

function approvalAtHead(reviews: NonNullable<TemplateProofFact["reviews"]>, head: string) {
  const decisive = reviews.filter(({ state }) =>
    state === "APPROVED" || state === "CHANGES_REQUESTED" || state === "DISMISSED",
  );
  if (decisive.some(({ reviewer }) => reviewer === undefined)) return NOT_READ;
  // GitHub returns reviews in chronological order. Only a reviewer's latest opinion counts.
  const latest = new Map(decisive.map((review) => [review.reviewer, review]));
  return [...latest.values()].some(({ state, headSha }) => state === "APPROVED" && headSha === head);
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
  binding?: TemplateMergeBinding;
  now: number;
}

/** The same evidence and binding requirements apply to a sweep and to an approval-time read. */
export function evaluateTemplateMerge({
  repo, pr, prRead, forkHead, proof, proofReads, syncVariables, syncVariablesRead,
  held, binding, now,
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
  const checks = bound && proof && proof.reads.checks.length === 2 &&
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
  const approval = reviews ? approvalAtHead(reviews, headSha) : NOT_READ;
  const requiredChecks = rules
    ? rules.requiredChecks.map((required) =>
        checks ? checkResult(required, checks) : { ...required, state: NOT_READ },
      )
    : NOT_READ;
  const mergeState = (read && pr.mergeState) || NOT_READ;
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
  const coreHeldGates = read && groupProof
    ? heldGates({
        pr: {
          ...pr,
          // The exact-head app read resolves same-name rollup checks for a pinned rule.
          checks: pr.checks.map((check) => pinnedGreen.has(check.name)
            ? { ...check, status: "COMPLETED", conclusion: "SUCCESS" }
            : check),
        },
        failures: [],
        proof: groupProof,
      })
    : NOT_READ;

  const reasons: string[] = [];
  if (!read) reasons.push("pull request not read");
  if (!isAutomationAuthor(pr.author, pr.authorApp) || !read)
    reasons.push("template automation author not proved");
  if (!branch.startsWith("template-sync/") || branch === "template-sync/")
    reasons.push("template-sync branch not proved");
  if (headRepo.toLowerCase() !== repo.toLowerCase()) reasons.push(
    headRepo === NOT_READ ? "head repository not read" : "head is in another repository",
  );
  if (baseRepo.toLowerCase() !== repo.toLowerCase() || base !== "main") reasons.push(
    baseRepo === NOT_READ || base === NOT_READ ? "base branch not read" : "base is not the fork's main",
  );
  if (pr.repo !== repo || headSha === NOT_READ || baseSha === NOT_READ ||
    !forkHead || !pullRead || !proof?.pullRefs)
    reasons.push("head and base binding not read");
  else if (!bound || forkHead !== baseSha ||
    (binding && (binding.headSha !== headSha || binding.baseSha !== baseSha)))
    reasons.push("head or base moved");
  if (!proof?.mergeBaseSha || !proof.delta || !proof.reads.delta.length ||
    !proof.reads.delta.every((object) => templateReadCurrent(proofReads, object))) reasons.push("template delta not read");
  else if (proof.mergeBaseSha !== baseSha) reasons.push("merge base is not at the bound base");
  if (pr.state !== "OPEN" || proof?.pullState !== "OPEN")
    reasons.push("open pull request not proved");
  if (draft !== false) reasons.push(draft === true ? "draft pull request" : "draft state not read");

  if (!rules) reasons.push("branch rules not read");
  else {
    if (!rules.strict) reasons.push("required checks are not strict");
    if (!rules.codeOwnerReview || !rules.dismissStaleReviews || !rules.lastPushApproval)
      reasons.push("branch rules do not require the bound review");
  }
  if (reviewDecision === "REVIEW_REQUIRED") reasons.push("needs review");
  else if (reviewDecision === "CHANGES_REQUESTED") reasons.push("changes requested");
  else if (reviewDecision !== "APPROVED") reasons.push("review decision not read");
  else if (approval !== true) reasons.push(
    approval === NOT_READ ? "bound approval not read" : "no approval at the bound head",
  );

  if (requiredChecks !== NOT_READ) {
    if (requiredChecks.length === 0) reasons.push("no required checks proved");
    for (const check of requiredChecks) {
      if (check.state !== "green") reasons.push(`${check.context}: ${check.state}`);
    }
  }
  if (mergeState !== "CLEAN") reasons.push(
    mergeState === NOT_READ ? "merge state not read" : `merge state ${mergeState}`,
  );
  if (autoMerge !== false) reasons.push(autoMerge === true ? "auto-merge is on" : "auto-merge not read");
  if (queueRequired !== false) reasons.push(
    queueRequired === true ? "base requires a merge queue" : "merge queue requirement not read",
  );
  if (queueEntry !== null) reasons.push(
    queueEntry === NOT_READ ? "merge queue entry not read" : "pull request is in the merge queue",
  );
  if (!modeRead || syncMode === "mirror")
    reasons.push(modeRead ? "mirror fork" : "sync mode not read");
  if (coreHeldGates === NOT_READ) reasons.push("core held gates not read");
  else for (const gate of coreHeldGates) reasons.push(groupProof?.reasons[gate] ?? gate);

  return {
    eligible: reasons.length === 0,
    ...(!read ? { heldReason: "pull request not read" }
      : reasons.length ? { heldReason: [...new Set(reasons)].join(". ") } : {}),
    evidence: {
      author, automation, branch, headRepo, baseRepo, base, headSha, baseSha, draft,
      reviewDecision, approvalAtHead: approval, requiresLastPushApproval: rules?.lastPushApproval ?? NOT_READ,
      requiredChecks, mergeState, autoMerge, queueRequired, queueEntry, syncMode,
      coreHeldGates,
    },
  };
}

export function projectTemplateMerges(
  facts: Facts,
  context: CoreContext,
  reads: SweepReads,
  now = context.clock.now().getTime(),
) {
  const github = facts.github.data;
  const proofs = facts.template.error === undefined ? facts.template.data?.proofs : undefined;
  const proofReads = reads.template ?? [];
  const forks = context.fleet.forks.map(({ repo, id: service }) => {
    const repository = github?.repos[repo];
    const list = github?.lists?.[repo]?.pullRequests;
    const rows = list?.data?.rows ?? repository?.prs ?? [];
    const prRead = facts.github.error === undefined ? list?.read : undefined;
    const listRead = freshRead(prRead, now) && list?.data?.total === rows.length;
    const repoRead = (reads.github ?? []).find((record) =>
      record.source === "github" && record.object === repo,
    );
    const forkHead = listRead && freshRead(repoRead, now) ? repository?.head?.sha : undefined;
    const syncVariablesRead = facts.fleet.error === undefined
      ? reads.fleet?.find((record) => record.source === repo && record.object === "actions/variables")
      : undefined;
    return { repo, service, listRead, prRead, forkHead, syncVariablesRead, rows, marker: repository?.marker };
  });
  const candidates = forks.flatMap((fork) => fork.rows.filter(isTemplateProofCandidate).map((pr) => ({
    fork, pr, proof: proofs?.[templateProofKey(fork.repo, pr.number)],
  })));
  const shared = candidates.flatMap(({ fork, pr, proof }) => {
    if (!fork.forkHead || !fork.marker || !pr.headMarker ||
      !isAutomationAuthor(pr.author, pr.authorApp) ||
      !pr.head.startsWith("template-sync/") || pr.head === "template-sync/" ||
      pr.repo !== fork.repo || pr.base !== "main" ||
      pr.headRepo?.toLowerCase() !== fork.repo.toLowerCase() ||
      pr.baseRepo?.toLowerCase() !== fork.repo.toLowerCase() ||
      !proof || proof.repo !== fork.repo || proof.number !== pr.number ||
      proof.headSha !== pr.headSha || proof.baseSha !== pr.baseSha ||
      !pullRefsMatch(pr, proof.pullRefs) ||
      pr.state !== "OPEN" || proof.pullState !== "OPEN" ||
      !freshProofRead(proofReads, proof.reads.pull, now)) return [];
    const row: TemplateRow = {
      service: fork.service, repo: fork.repo, forkHead: fork.forkHead, marker: fork.marker,
      pr, ready: false, failures: [], dependabot: [], delivery: { state: "unknown" },
    };
    return [row];
  });
  const { assessments } = assessTemplateProofs(shared, proofs, { template: proofReads }, () => false, true);
  return {
    forksNotRead: forks.filter((fork) => !fork.listRead || fork.rows.some(({ labelsCut }) => labelsCut))
      .map(({ repo }) => repo),
    pullRequests: candidates.map(({ fork, pr, proof }) => {
      const assessment = assessments[templateProofKey(fork.repo, pr.number)];
      return {
        service: fork.service,
        repo: fork.repo,
        number: pr.number,
        url: pr.url,
        read: fork.listRead ? "read" as const : NOT_READ,
        ...evaluateTemplateMerge({
          repo: fork.repo, pr, proof, proofReads, now,
          prRead: fork.listRead ? fork.prRead : undefined,
          forkHead: fork.forkHead,
          syncVariables: facts.fleet.data?.vars[fork.repo],
          syncVariablesRead: fork.syncVariablesRead,
          held: proof && assessment
            ? { headSha: proof.headSha, baseSha: proof.baseSha, assessment }
            : undefined,
        }),
      };
    }),
  };
}
