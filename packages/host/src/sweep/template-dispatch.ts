// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  buildModel,
  type CoreContext,
  envelopeOf,
  type Facts,
  type ReadRecord,
  SWEEP_MS,
  type SweepReads,
  templateDispatchRunId,
} from "@spi-code/core";
import type { CardStore } from "../cards/store.js";
import type { CommittedSweepCoverage } from "../cards/sync-template-reconcile.js";
import type { AdmissionLanes, TemplateBorrow } from "../cards/template-admission.js";
import type { ActionEvidence } from "../threads/context/sweep.js";

export type { AdmissionLanes } from "../cards/template-admission.js";

const directlyRead = (record: ReadRecord) =>
  record.failure === undefined && record.retainedFrom === undefined && !record.inferred;

export function admissionLanes(source: ActionEvidence | undefined): AdmissionLanes {
  if (!source) return {};
  const { facts, context, reads } = source;
  const now = context.clock.now();
  const load = buildModel(facts, now, { reads }, context).lanes;
  const selected: ReadRecord[] = [
    ...(reads.github ?? []).filter(({ object }) => object === "github"),
    ...(reads.runs ?? []).filter(({ object }) => object === "runs"),
  ];
  let missing = facts.runs.error !== undefined || facts.github.error !== undefined;
  for (const { repo } of context.fleet.forks) {
    const repository = facts.github.data?.repos[repo];
    const pulls = facts.github.data?.lists?.[repo]?.pullRequests.read;
    const runReads = (reads.runs ?? []).filter(
      ({ source, object }) =>
        source === repo && (object === "fork-runs" || object === "template-runs"),
    );
    selected.push(...runReads);
    if (pulls) selected.push(pulls);
    if (
      !pulls ||
      !runReads.some(({ object }) => object === "fork-runs") ||
      !facts.runs.data?.[repo] ||
      !repository ||
      repository.prsUnread ||
      repository.openPrs !== repository.prs.length ||
      repository.prs.some(({ checksCut }) => checksCut)
    )
      missing = true;
  }
  const envelope = envelopeOf(selected, { intervalMs: SWEEP_MS, now: now.getTime() });
  if (missing || envelope.state !== "fresh" || selected.some((read) => !directlyRead(read)))
    load.unread ??= "fork workflow runs or PR checks";
  return { load, ...(envelope.observedAt ? { observedAt: envelope.observedAt } : {}) };
}

export function templateRunCoverage(
  facts: Facts,
  reads: SweepReads,
  context?: CoreContext,
): CommittedSweepCoverage {
  return ({ repo, runId }) => {
    const run = facts.runs.data?.[repo]?.template.find(
      ({ id, url }) => id === runId && templateDispatchRunId(repo, url) === runId,
    );
    if (!run || facts.runs.error) return false;
    const read = (reads.runs ?? [])
      .filter(
        ({ source, object }) =>
          source === repo && (object === "template-runs" || object === "fork-runs"),
      )
      .reduce<ReadRecord | undefined>(
        (latest, record) =>
          !latest || Date.parse(record.observedAt) >= Date.parse(latest.observedAt)
            ? record
            : latest,
        undefined,
      );
    return (
      !!read &&
      directlyRead(read) &&
      (run.status === "completed" ||
        !context ||
        context.fleet.forks.some((fork) => fork.repo === repo))
    );
  };
}

export interface TemplateMergeBinding {
  repo: string;
  number: number;
  headSha: string;
  baseSha: string;
}

/** T7's prediction only applies to the PR and fork main that the sweep evaluated. */
export function templateMergeBorrow(
  source: ActionEvidence | undefined,
  binding: TemplateMergeBinding,
): TemplateBorrow {
  if (!source) return "unread";
  const { facts, reads, context } = source;
  const { repo, number, headSha, baseSha } = binding;
  const proof = facts.template.data?.proofs?.[`${repo}#${number}`];
  if (
    facts.github.error !== undefined ||
    facts.template.error !== undefined ||
    facts.github.data?.repos[repo]?.head?.sha !== baseSha ||
    proof?.repo !== repo ||
    proof.number !== number ||
    proof.baseSha !== baseSha ||
    proof.headSha !== headSha
  )
    return "unread";
  const template = reads.template?.map((record) =>
    record.inferred ? { ...record, failure: "inferred" } : record,
  );
  const direct = { ...reads, ...(template ? { template } : {}) };
  const fork = buildModel(
    facts,
    context.clock.now(),
    { reads: direct },
    context,
  ).rollout?.forks.find(
    (fork) => fork.repo === repo && fork.pr?.number === number && fork.pr.headSha === headSha,
  );
  const borrow = fork?.borrow;
  if (!borrow?.proved.merge || !borrow.proved.run) return "unread";
  if (!borrow.run) return "no run";
  return borrow.merge ? "borrows" : "no borrow";
}

export type MergeSweepCoverage = (repo: string, mergeSha: string) => boolean;

export function mergeRunCoverage(
  facts: Facts,
  reads: SweepReads,
  context: CoreContext,
): MergeSweepCoverage {
  let occupied: Set<string> | undefined;
  return (repo, mergeSha) => {
    if (facts.runs.error !== undefined) return false;
    const run = facts.runs.data?.[repo]?.main.find(
      (run) =>
        run.sha === mergeSha &&
        run.event === "push" &&
        run.branch === "main" &&
        run.path === ".github/workflows/validate.yml" &&
        templateDispatchRunId(repo, run.url) === run.id,
    );
    if (!run) return false;
    const records = (reads.runs ?? []).filter(
      ({ source, object }) => source === repo && object === "fork-runs",
    );
    const at = Math.max(...records.map(({ observedAt }) => Date.parse(observedAt)));
    const latest = records.filter(({ observedAt }) => Date.parse(observedAt) === at);
    if (!latest.length || !latest.every(directlyRead)) return false;
    if (run.status === "completed") return true;
    occupied ??= new Set(
      buildModel(facts, context.clock.now(), { reads }, context).lanes.inflight.map(
        ({ repo }) => repo,
      ),
    );
    return occupied.has(repo);
  };
}

export function releaseCoveredMergeLanes(
  cards: Pick<CardStore, "listIntents" | "releaseLane">,
  covered: MergeSweepCoverage,
): void {
  for (const { card, charged, closedAs } of cards.listIntents()) {
    const mergeSha = card.outcome?.mergeSha;
    if (
      charged &&
      card.state === "applied" &&
      closedAs === "applied" &&
      mergeSha &&
      covered(card.target.repo, mergeSha)
    )
      cards.releaseLane(card.id, mergeSha);
  }
}

export function dispatchedTemplateForks(
  cards: Pick<CardStore, "listIntents">,
  facts: Facts,
  reads: SweepReads,
): Record<string, string> {
  const covered = templateRunCoverage(facts, reads);
  const dispatched = new Map<string, number>();
  for (const { card, intent, charged, closedAs } of cards.listIntents()) {
    if (
      !charged ||
      card.tool !== "sync_template" ||
      (intent.receipt?.exitCode !== 0 && closedAs !== "applied")
    )
      continue;
    const { repo } = card.target;
    const runUrl = card.outcome?.runUrl ?? intent.receipt?.runUrl;
    const runId = runUrl && templateDispatchRunId(repo, runUrl);
    if (runId && runUrl && covered({ repo, runId, runUrl })) continue;
    dispatched.set(repo, Math.max(intent.intentAt, dispatched.get(repo) ?? 0));
  }
  return Object.fromEntries(
    [...dispatched].map(([repo, at]) => [repo, new Date(at).toISOString()]),
  );
}
