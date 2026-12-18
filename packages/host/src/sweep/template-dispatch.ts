// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  buildModel,
  type CoreContext,
  envelopeOf,
  type Facts,
  type LaneLoad,
  type ReadRecord,
  SWEEP_MS,
  type SweepReads,
  templateDispatchRunId,
} from "@spi-code/core";
import type { CardStore } from "../cards/store.js";
import type { CommittedSweepCoverage } from "../cards/sync-template-reconcile.js";
import type { ActionEvidence } from "../threads/context/sweep.js";

export interface AdmissionLanes {
  load?: LaneLoad;
  observedAt?: string;
}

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
