// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  carriesTemplateTarget,
  type Exec,
  evaluateTemplateMerge,
  matchesTemplateDispatch,
  type PhasePlan,
  type PrFact,
  readTemplateDispatchRun,
  templateDispatchRunId,
  templatePosition,
  templateProofKey,
} from "@spi-code/core";
import { observePhaseMerge } from "./merge-pr-reconcile.js";
import {
  afterRolloutReturn,
  closingCount,
  currentPhasePlan,
  forkReadAfter,
  type PhaseEvidence,
} from "./phase-evidence.js";
import type { PhaseStore } from "./phase-store.js";

/** What the sweep's review history proves about the approval a merge phase started on. */
function reviewRequired(
  { source: { facts, reads }, now }: NonNullable<PhaseEvidence>,
  repo: string,
  pr: PrFact,
  approvedBefore: number | undefined,
) {
  const unread = "review required · earlier approval not read";
  if (approvedBefore === undefined) return unread;
  const prRead = facts.github.data?.lists?.[repo]?.pullRequests.read;
  const proof = facts.template.data?.proofs?.[templateProofKey(repo, pr.number)];
  return (
    evaluateTemplateMerge({
      repo,
      pr,
      ...(prRead ? { prRead } : {}),
      ...(proof ? { proof } : {}),
      proofReads: reads.template ?? [],
      approvedBefore,
      now: +now,
    }).reviewRefusal ?? unread
  );
}

export async function reconcilePhases(
  store: PhaseStore,
  exec: Exec,
  readLatest: () => PhaseEvidence,
  signal: AbortSignal,
  observe?: (
    evidence: PhaseEvidence,
    phase: NonNullable<ReturnType<PhaseStore["read"]>>,
    plan: PhasePlan,
  ) => string | undefined,
  project = (evidence: PhaseEvidence, phase: NonNullable<ReturnType<PhaseStore["read"]>>) =>
    currentPhasePlan(evidence, phase, store),
  measure?: (
    evidence: PhaseEvidence,
    phase: NonNullable<ReturnType<PhaseStore["read"]>>,
  ) => Promise<void>,
) {
  const reconciled = new Set<string>();
  const broken = new Set<string>();
  if (signal.aborted) return reconciled;
  if (store.enabled) store.markSeen();
  const latest = () => afterRolloutReturn(readLatest(), store);
  for (const { phaseId, service } of store.unresolved()) {
    if (signal.aborted) return reconciled;
    try {
      const phase = store.get(phaseId);
      const target = phase?.targets.find((entry) => entry.service === service);
      const intent = store.attempt(phaseId, service)?.intent;
      if (!phase || !target || !intent)
        throw new Error("Committed rollout intent has no matching target.");
      if (intent.mergePr) {
        const result = await observePhaseMerge(exec, intent, intent.mergePr, store.now);
        if (!signal.aborted) store.recordResult(phaseId, service, result);
        continue;
      }
      const runUrl = intent.receipt?.runUrl;
      const runId = runUrl && templateDispatchRunId(target.repo, runUrl);
      let verifiedRun = false;
      if (runId) {
        const run = await readTemplateDispatchRun(exec, target.repo, runId).catch(() => {
          if (!signal.aborted)
            console.error("Could not read the rollout's recorded Sync Template run.");
        });
        if (
          run?.id === runId &&
          matchesTemplateDispatch(run, target.repo, intent.accountId) &&
          Date.parse(run.createdAt) >= Math.floor(intent.intentAt / 1000) * 1000
        ) {
          verifiedRun = true;
          if (!store.enabled && !signal.aborted) {
            store.recordResult(phaseId, service, { state: "applied", outcome: { runUrl } });
            continue;
          }
        }
      }
      const evidence = latest();
      const after = intent.receipt?.sendEndedAt ?? intent.intentAt;
      if (signal.aborted || !evidence?.targetRead || !forkReadAfter(evidence, target.repo, after))
        continue;
      const fork = evidence.model?.forks.find(
        ({ repo }) => repo.toLowerCase() === target.repo.toLowerCase(),
      )?.phaseEvidence;
      if (!fork?.prsRead || fork.sync !== "idle") continue;
      const proof = evidence.model?.phaseEvidence;
      if (!proof) continue;
      const template = { ...proof, target: phase.commit };
      const pr = fork.pr?.state === "OPEN" ? fork.pr : undefined;
      const onMain = carriesTemplateTarget(template, fork.mainMarker);
      const onPr = carriesTemplateTarget(template, pr?.headMarker);
      if (onMain || onPr) {
        store.recordResult(phaseId, service, {
          state: "applied",
          outcome: {
            ...(verifiedRun && runUrl ? { runUrl } : {}),
            reason: onMain
              ? "GitHub shows the fork on the rollout commit or a later commit."
              : "GitHub shows a pull request on the rollout commit or a later commit.",
          },
        });
      } else if (
        verifiedRun &&
        templatePosition(template, fork.mainMarker) !== undefined &&
        (!pr || templatePosition(template, pr.headMarker) !== undefined)
      ) {
        const completed = evidence.source.facts.runs.data?.[target.repo]?.template.find(
          (run) => run.id === runId && run.status === "completed",
        );
        if (
          completed &&
          forkReadAfter(evidence, target.repo, after, Date.parse(completed.updatedAt))
        ) {
          store.recordResult(phaseId, service, {
            state: "failed",
            outcome: {
              ...(runUrl ? { runUrl } : {}),
              reason: `Sync Template ended${completed.conclusion ? ` (${completed.conclusion})` : ""} without a pull request or fork main on the rollout commit.`,
            },
          });
        }
      }
    } catch (error) {
      broken.add(phaseId);
      console.error(`Could not reconcile the committed rollout target in phase ${phaseId}.`, error);
    }
  }
  if (!store.enabled || signal.aborted) return reconciled;
  const evidence = latest();
  for (const { id } of store.livePhases()) {
    try {
      const phase = store.read(id);
      if (!phase) continue;
      if (
        evidence?.targetRead &&
        phase.kind === "merge" &&
        (phase.state === "active" || phase.state === "paused")
      ) {
        for (const { repo, service, number, headSha } of phase.targets) {
          if (phase.ledger[service]?.state !== "pending") continue;
          const fork = evidence.model?.forks.find((fork) => fork.repo === repo)?.phaseEvidence;
          const pr = fork?.prsRead && fork.pr;
          if (!pr || pr.number !== number || pr.headSha !== headSha) continue;
          const reason =
            fork.autoMerge === true
              ? "auto-merge is on"
              : pr.reviewDecision === "REVIEW_REQUIRED"
                ? reviewRequired(evidence, repo, pr, phase.authorization?.at)
                : pr.reviewDecision === "CHANGES_REQUESTED"
                  ? "changes requested"
                  : undefined;
          if (reason) store.failBinding(id, service, reason);
        }
      }
      if (measure) await measure(evidence, phase);
      if (signal.aborted) return reconciled;
      const current = store.read(id) ?? phase;
      if (current.state === "ended" || current.state === "superseded") continue;
      const observed = latest();
      const { plan, stops } = project(observed, current);
      const doneLine = observe?.(observed, current, plan);
      if (!observed?.targetRead) continue;
      store.updateStops(id, stops);
      if (store.reopenedAt(id)) continue;
      const live = store.read(id);
      if (live?.state !== current.state) continue;
      if (plan.gate?.code !== "newer-commit") store.retireTargets(id, plan.waiting);
      if (plan.word === "done" || plan.finished)
        store.finish(
          id,
          plan.word === "done",
          closingCount(observed, current, plan, store),
          doneLine,
        );
      if (!broken.has(id)) reconciled.add(id);
    } catch (error) {
      console.error(`Could not reconcile rollout phase ${id}.`, error);
    }
  }
  return reconciled;
}
