// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  buildModel,
  type CoreContext,
  type Facts,
  forkBorrow,
  type ReadRecord,
  type SweepReads,
  TEMPLATE_REPO,
  templateDispatchRunId,
} from "@spi-code/core";
import type { CardStore } from "../cards/store.js";
import type { CommittedSweepCoverage } from "../cards/sync-template-reconcile.js";

const directlyRead = (record: ReadRecord) =>
  record.failure === undefined && record.retainedFrom === undefined && !record.inferred;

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

export type MergeSweepCoverage = (repo: string, mergeSha: string, mergedAt?: string) => boolean;

function latestReads(records: readonly ReadRecord[]) {
  const at = Math.max(...records.map(({ observedAt }) => Date.parse(observedAt)));
  return records.filter(({ observedAt }) => Date.parse(observedAt) === at);
}

function pushStartedNoRun(
  facts: Facts,
  reads: SweepReads,
  repo: string,
  sha: string,
  mergedAt: number,
) {
  const merge = facts.template.data?.borrow?.[repo]?.merge;
  if (facts.template.error !== undefined || merge?.sha !== sha) return false;
  const direct = [merge.reads.rules, merge.reads.delta].every((object) => {
    const records = latestReads(
      (reads.template ?? []).filter(
        (record) => record.source === TEMPLATE_REPO && record.object === object,
      ),
    );
    return (
      records.length > 0 &&
      records.every(
        (record) =>
          directlyRead(record) &&
          record.completeness.kind === "complete" &&
          Date.parse(record.observedAt) >= mergedAt,
      )
    );
  });
  if (!direct) return false;
  const push = forkBorrow(undefined, undefined, sha, merge).push;
  return push?.proved.run === true && !push.run;
}

export function mergeRunCoverage(
  facts: Facts,
  reads: SweepReads,
  context: CoreContext,
): MergeSweepCoverage {
  let occupied: Set<string> | undefined;
  return (repo, mergeSha, recordedMergeAt) => {
    const main = facts.runs.error === undefined ? (facts.runs.data?.[repo]?.main ?? []) : [];
    const validation = main.filter(
      (run) =>
        run.event === "push" &&
        run.branch === "main" &&
        run.path === ".github/workflows/validate.yml" &&
        templateDispatchRunId(repo, run.url) === run.id,
    );
    const run = validation.find(({ sha }) => sha === mergeSha);
    const latest = latestReads(
      (reads.runs ?? []).filter(({ source, object }) => source === repo && object === "fork-runs"),
    );
    const direct = latest.length > 0 && latest.every(directlyRead);
    if (run) {
      if (!direct) return false;
      if (run.status === "completed") return true;
      occupied ??= new Set(
        buildModel(facts, context.clock.now(), { reads }, context).lanes.inflight.map(
          ({ repo }) => repo,
        ),
      );
      return occupied.has(repo);
    }
    const merge =
      facts.github.error === undefined
        ? facts.github.data?.repos[repo]?.pastPrs?.find(
            (pr) => pr.mergeSha === mergeSha && pr.base === "main" && pr.mergedAt,
          )
        : undefined;
    const mergedAt = Date.parse(recordedMergeAt ?? merge?.mergedAt ?? "");
    if (!Number.isFinite(mergedAt)) return false;
    return (
      (direct &&
        latest.every(({ completeness }) => completeness.kind === "complete") &&
        validation.some((later) => Date.parse(later.createdAt) > mergedAt)) ||
      pushStartedNoRun(facts, reads, repo, mergeSha, mergedAt)
    );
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
      card.tool === "merge_pr" &&
      card.state === "applied" &&
      closedAs === "applied" &&
      mergeSha &&
      covered(card.target.repo, mergeSha, card.outcome?.mergedAt)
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
