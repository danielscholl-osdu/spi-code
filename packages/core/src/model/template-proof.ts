// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { AUTOMATION_APP, TEMPLATE_REPO } from "../config.js";
import type { ReadRecord } from "../evidence/index.js";
import type {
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

export function templateProofKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

export function templateProofObject(
  repo: string,
  number: number | "viewer",
  kind: string,
  ...parts: string[]
): string {
  const suffix = parts.length > 0 ? `:${parts.join(":")}` : "";
  return `proof:${repo}#${number}:${kind}${suffix}`;
}

function current(
  records: readonly ReadRecord[] | undefined,
  object: string,
  source = TEMPLATE_REPO,
): boolean {
  const found = records?.filter((record) => record.source === source && record.object === object);
  if (!found?.length) return false;
  const latest = Math.max(...found.map((record) => Date.parse(record.observedAt)));
  return found
    .filter((record) => Date.parse(record.observedAt) === latest)
    .every(
      (record) =>
        record.failure === undefined &&
        record.retainedFrom === undefined &&
        record.completeness.kind === "complete",
    );
}

const githubCurrent = (reads: readonly ReadRecord[] | undefined, repo: string) =>
  current(reads, repo, "github");
const allCurrent = (reads: readonly ReadRecord[] | undefined, objects: readonly string[]) =>
  objects.every((object) => current(reads, object));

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

function assessed(
  row: TemplateRow,
  proof: TemplateProofFact | undefined,
  reads: { github?: readonly ReadRecord[]; template?: readonly ReadRecord[] },
): TemplateProofAssessment {
  const gates: string[] = [];
  const reasons: Record<string, string> = {};
  const pr = row.pr;
  if (!pr) return { gates, reasons };
  if (!proof) {
    add(gates, reasons, "not read", "template proof not read");
    return { gates, reasons };
  }
  if (
    proof.headSha !== pr.headSha ||
    proof.baseSha !== row.marker ||
    proof.mergeBaseSha !== proof.baseSha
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
): Record<string, TemplateProofAssessment> {
  if (!proofs) return {};
  const carrying = rows.filter((row) => row.pr);
  const groups = new Map<string, TemplateRow[]>();
  for (const row of carrying) {
    const group = row.marker ? `${row.marker}\0${row.pr?.headMarker ?? ""}` : `unread:${row.service}`;
    groups.set(group, [...(groups.get(group) ?? []), row]);
  }
  const markerCounts = new Map<string, number>();
  for (const row of carrying) {
    if (row.marker) markerCounts.set(row.marker, (markerCounts.get(row.marker) ?? 0) + 1);
  }
  const majority = [...markerCounts].sort((a, b) => b[1] - a[1])[0]?.[0];
  const out: Record<string, TemplateProofAssessment> = {};
  for (const group of groups.values()) {
    const assessments = group.map((row) =>
      [row, assessed(row, row.pr ? proofs[templateProofKey(row.repo, row.pr.number)] : undefined, reads)] as const,
    );
    const deltas = assessments.map(([row, assessment]) => {
      const proof = row.pr ? proofs[templateProofKey(row.repo, row.pr.number)] : undefined;
      return {
        row,
        assessment,
        proof,
        readable:
          !!proof?.delta &&
          !assessment.gates.includes("stale") &&
          allCurrent(reads.template, proof.reads.delta),
      };
    });
    const complete = deltas.every(({ readable }) => readable);
    const frequencies = new Map<string, { count: number; delta: TemplateDeltaFile[] }>();
    if (complete) {
      for (const { proof } of deltas) {
        if (!proof?.delta) continue;
        const key = signature(proof.delta);
        const prior = frequencies.get(key);
        frequencies.set(key, { count: (prior?.count ?? 0) + 1, delta: proof.delta });
      }
    }
    const ranked = [...frequencies.values()].sort((a, b) => b.count - a.count);
    const tied = !!ranked[1] && ranked[0]?.count === ranked[1].count;
    const singleton = group.length === 1 && group[0]?.marker !== majority;
    for (const item of deltas) {
      const { row, assessment, proof } = item;
      if (!complete) {
        add(assessment.gates, assessment.reasons, "not read", "the group's delta is not read");
      } else if (group.length === 1 && !singleton) {
        add(assessment.gates, assessment.reasons, "not read", "a singleton cannot prove a shared delta");
      } else if (tied) {
        add(assessment.gates, assessment.reasons, "not read", "the group has no proved shared delta");
      } else if (proof?.delta && ranked[0] && signature(proof.delta) !== signature(ranked[0].delta)) {
        add(
          assessment.gates,
          assessment.reasons,
          "own diff",
          ownDiffReason(proof.delta, ranked[0].delta),
        );
      }
      out[row.service] = assessment;
    }
  }
  return out;
}
