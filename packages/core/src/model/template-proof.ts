// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { AUTOMATION_APP, TEMPLATE_REPO } from "../config.js";
import type { ReadRecord } from "../evidence/index.js";
import type {
  PrFact,
  TemplateDeltaFile,
  TemplateProofFact,
  TemplateRequiredCheck,
} from "../facts.js";
import type { TemplateRow } from "./template.js";

export interface TemplateProofAssessment {
  gates: string[];
  reasons: Record<string, string>;
  operatorCodeOwner?: boolean;
}

export interface TemplateReviewPosition {
  marker: string;
  label: string;
}

export function templateProofKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

export function isTemplateProofCandidate(pr: PrFact): boolean {
  return pr.head.startsWith("template-sync/") || pr.labels.includes("template-sync");
}

// Cached delta and tree reads live with their SHAs, so rename the object or version the cache when their contents change.
export function templateProofObject(
  repo: string,
  number: number | "viewer",
  kind: string,
  ...parts: string[]
): string {
  const suffix = parts.length > 0 ? `:${parts.join(":")}` : "";
  return `proof:${repo}#${number}:${kind}${suffix}`;
}

export function templateReadCurrent(
  records: readonly ReadRecord[] | undefined,
  object: string,
  source = TEMPLATE_REPO,
  accept?: (record: ReadRecord) => boolean,
): boolean {
  const found = records?.filter((record) => record.source === source && record.object === object);
  if (!found?.length) return false;
  const latest = Math.max(...found.map((record) => Date.parse(record.observedAt)));
  return Number.isFinite(latest) && found
    .filter((record) => Date.parse(record.observedAt) === latest)
    .every(
      (record) =>
        record.failure === undefined &&
        record.retainedFrom === undefined &&
        record.completeness.kind === "complete" &&
        (accept?.(record) ?? true),
    );
}

const githubCurrent = (reads: readonly ReadRecord[] | undefined, repo: string) =>
  templateReadCurrent(reads, repo, "github");
const allCurrent = (reads: readonly ReadRecord[] | undefined, objects: readonly string[]) =>
  objects.every((object) => templateReadCurrent(reads, object));

/** Why a fork's PR alone at its marker stays off the review list: no group proves its delta. */
export const SINGLETON_REASON = "a singleton cannot prove a shared delta";

function add(gates: string[], reasons: Record<string, string>, gate: string, reason = gate) {
  if (!gates.includes(gate)) gates.push(gate);
  reasons[gate] ??= reason;
}

function signature(delta: readonly TemplateDeltaFile[]): string {
  return JSON.stringify(
    delta
      .map(({ path, status, before, after, previousPath }) => ({
        path,
        status,
        before,
        after,
        previousPath,
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  );
}

function ownDiffReason(
  actual: readonly TemplateDeltaFile[],
  group: readonly TemplateDeltaFile[],
): string {
  const expected = new Map(group.map((file) => [file.path, signature([file])]));
  const extra = actual.find((file) => expected.get(file.path) !== signature([file]));
  if (extra && !expected.has(extra.path)) return `also re-renders ${extra.path}`;
  if (extra) return `re-renders ${extra.path} differently`;
  const missing = group.find((file) => !actual.some((candidate) => candidate.path === file.path));
  return missing ? `does not re-render ${missing.path}` : "has its own delta";
}

function checkPasses(
  required: TemplateRequiredCheck,
  proof: TemplateProofFact,
): boolean {
  const run = proof.checks?.runs.find(
    (check) =>
      check.context === required.context &&
      (required.integrationId === undefined || check.appId === required.integrationId) &&
      check.status === "COMPLETED" &&
      check.conclusion === "SUCCESS",
  );
  if (run) return true;
  return required.integrationId === undefined &&
    !!proof.checks?.statuses.some(
      (status) => status.context === required.context && status.state === "SUCCESS",
    );
}

export function assessed(
  row: TemplateRow,
  proof: TemplateProofFact | undefined,
  reads: { github?: readonly ReadRecord[]; template?: readonly ReadRecord[] },
  byPull: boolean,
): TemplateProofAssessment {
  const gates: string[] = [];
  const reasons: Record<string, string> = {};
  const pr = row.pr;
  if (!pr) return { gates, reasons };
  if (!proof) {
    add(gates, reasons, "not read", "template proof not read");
    return { gates, reasons };
  }
  if (byPull) {
    if (!proof.delta || !allCurrent(reads.template, proof.reads.delta)) {
      add(gates, reasons, "not read", "the PR delta is not read");
    }
    return { gates, reasons };
  }
  if (
    proof.headSha !== pr.headSha ||
    proof.baseSha !== row.forkHead ||
    (proof.mergeBaseSha !== undefined && proof.mergeBaseSha !== proof.baseSha)
  ) {
    add(gates, reasons, "stale", "the PR head or merge base moved since the proof was read");
  }
  if (!allCurrent(reads.template, [proof.reads.pull])) {
    add(gates, reasons, "not read", "the PR binding is not read");
  }
  if (proof.autoMerge === undefined) {
    add(gates, reasons, "not read", "auto-merge state not read");
  } else if (proof.autoMerge) {
    add(gates, reasons, "auto-merge on", "auto-merge is on");
  }
  if (!githubCurrent(reads.github, row.repo)) {
    add(gates, reasons, "not read", "the template automation author or branch is not read");
  } else if (pr.author !== AUTOMATION_APP || !pr.head.startsWith("template-sync/")) {
    add(gates, reasons, "not the sync branch", "not from osdu-spi-automation on template-sync");
  }
  if (!allCurrent(reads.template, proof.reads.delta)) {
    add(gates, reasons, "not read", "the PR delta is not read");
  }
  if (!allCurrent(reads.template, [proof.reads.rules]) || !proof.rules) {
    add(gates, reasons, "rules not read", "the branch rules are not read");
  } else {
    if (!proof.rules.strict) add(gates, reasons, "not strict", "required checks are not strict");
    if (
      !proof.rules.codeOwnerReview ||
      !proof.rules.dismissStaleReviews ||
      !proof.rules.lastPushApproval
    ) {
      add(gates, reasons, "rules not safe", "the rules do not require the bound review");
    }
  }
  if (!allCurrent(reads.template, proof.reads.checks) || !proof.checks) {
    add(gates, reasons, "checks not read", "required checks are not read");
  } else if (
    !proof.rules?.requiredChecks.length ||
    !proof.rules.requiredChecks.every((check) => checkPasses(check, proof))
  ) {
    add(gates, reasons, "checks not green", "a required check is missing, pending, red or from the wrong source");
  }
  if (pr.reviewDecision === "APPROVED") {
    if (!allCurrent(reads.template, [proof.reads.reviews])) {
      add(gates, reasons, "review not read", "the bound approval is not read");
    } else if (
      !proof.reviews?.some(
        (review) => review.state === "APPROVED" && review.headSha === pr.headSha,
      )
    ) {
      add(
        gates,
        reasons,
        proof.reviews?.some((review) => review.state === "APPROVED") ? "stale" : "review not read",
        "the approval is not bound to the current head and base",
      );
    }
  }
  const operatorRead = allCurrent(reads.template, proof.reads.owner);
  return {
    gates,
    reasons,
    ...(operatorRead && proof.operatorCodeOwner !== undefined
      ? { operatorCodeOwner: proof.operatorCodeOwner }
      : {}),
  };
}

export function assessTemplateProofs(
  rows: readonly TemplateRow[],
  proofs: Record<string, TemplateProofFact> | undefined,
  reads: { github?: readonly ReadRecord[]; template?: readonly ReadRecord[] },
  reviewing: (row: TemplateRow, proof: TemplateProofAssessment) => boolean,
  byPull = false,
): {
  assessments: Record<string, TemplateProofAssessment>;
  reviewPosition?: TemplateReviewPosition;
} {
  const carrying = rows.filter((row) => row.pr);
  const groups = new Map<string, TemplateRow[]>();
  for (const row of carrying) {
    const group = row.marker && (!byPull || row.pr?.headMarker)
      ? `${row.marker}\0${row.pr?.headMarker ?? ""}`
      : `unread:${byPull ? `${row.repo}#${row.pr?.number}` : row.service}`;
    groups.set(group, [...(groups.get(group) ?? []), row]);
  }
  const assessments = new Map(
    carrying.map((row) => [
      row,
      assessed(
        row,
        row.pr ? proofs?.[templateProofKey(row.repo, row.pr.number)] : undefined,
        reads,
        byPull,
      ),
    ]),
  );
  const groupAssessments = [];
  for (const group of groups.values()) {
    const items = group.map((row) =>
      [row, assessments.get(row) as TemplateProofAssessment] as const,
    );
    const deltas = items.map(([row, assessment]) => {
      const proof = row.pr ? proofs?.[templateProofKey(row.repo, row.pr.number)] : undefined;
      const currentBinding = byPull
        ? proof?.mergeBaseSha === row.forkHead && proof?.headSha === row.pr?.headSha
        : !assessment.gates.includes("stale");
      return {
        row,
        assessment,
        proof,
        readable:
          !!proof?.delta &&
          currentBinding &&
          allCurrent(reads.template, proof.reads.delta),
      };
    });
    const complete = deltas.every(({ readable }) => readable);
    const frequencies = new Map<string, { forks: Set<string>; delta: TemplateDeltaFile[] }>();
    if (complete) {
      for (const { proof, row } of deltas) {
        if (!proof?.delta) continue;
        const key = signature(proof.delta);
        const prior = frequencies.get(key) ?? { forks: new Set(), delta: proof.delta };
        prior.forks.add(byPull ? row.repo : row.service);
        frequencies.set(key, prior);
      }
    }
    const ranked = [...frequencies.values()].sort((a, b) => b.forks.size - a.forks.size);
    const tied = !!ranked[1] && ranked[0]?.forks.size === ranked[1].forks.size;
    for (const { assessment, proof } of deltas) {
      if (!complete) {
        add(assessment.gates, assessment.reasons, "not read", "the group's delta is not read");
      } else if (tied) {
        add(assessment.gates, assessment.reasons, "not read", "the group has no proved shared delta");
      } else if (byPull && (ranked[0]?.forks.size ?? 0) < 2) {
        add(assessment.gates, assessment.reasons, "not read", SINGLETON_REASON);
      } else if (
        proof?.delta &&
        ranked[0] &&
        signature(proof.delta) !== signature(ranked[0].delta)
      ) {
        add(
          assessment.gates,
          assessment.reasons,
          "own diff",
          ownDiffReason(proof.delta, ranked[0].delta),
        );
      }
    }
    groupAssessments.push({ deltas, complete, tied });
  }

  const positions = new Map<string, { position: TemplateReviewPosition; count: number }>();
  for (const [row, assessment] of assessments) {
    if (!row.marker || !row.label || !reviewing(row, assessment)) continue;
    const position = { marker: row.marker, label: row.label };
    const key = `${position.marker}\0${position.label}`;
    const found = positions.get(key);
    if (found) found.count += 1;
    else positions.set(key, { position, count: 1 });
  }
  const ordered = [...positions.values()].sort((a, b) => b.count - a.count);
  const [first, second] = ordered;
  const reviewPosition = first && second?.count !== first.count ? first.position : undefined;
  const out: Record<string, TemplateProofAssessment> = {};
  for (const { deltas, complete, tied } of groupAssessments) {
    const group = deltas.map(({ row }) => row);
    const singleton =
      reviewPosition !== undefined &&
      group.length === 1 &&
      (group[0]?.marker !== reviewPosition.marker ||
        group[0]?.label !== reviewPosition.label);
    for (const item of deltas) {
      const { row, assessment } = item;
      if (complete && !tied && group.length === 1 && !singleton) {
        add(assessment.gates, assessment.reasons, "not read", SINGLETON_REASON);
      }
      const key = byPull && row.pr ? templateProofKey(row.repo, row.pr.number) : row.service;
      out[key] = assessment;
    }
  }
  return {
    assessments: out,
    ...(reviewPosition ? { reviewPosition } : {}),
  };
}
