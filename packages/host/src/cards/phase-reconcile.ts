// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type Exec,
  matchesTemplateDispatch,
  readTemplateDispatchRun,
  templateDispatchRunId,
} from "@spi-code/core";
import { observePhaseMerge } from "./merge-pr-reconcile.js";
import { currentPhasePlan, forkReadAfter, type PhaseEvidence } from "./phase-evidence.js";
import type { PhaseStore } from "./phase-store.js";

export async function reconcilePhases(
  store: PhaseStore,
  exec: Exec,
  latest: () => PhaseEvidence,
  signal: AbortSignal,
) {
  if (signal.aborted) return;
  if (store.enabled) store.markSeen();
  for (const { phaseId, service } of store.unresolved()) {
    if (signal.aborted) return;
    try {
      const phase = store.get(phaseId);
      const target = phase?.targets.find((entry) => entry.service === service);
      const intent = store.attempt(phaseId, service)?.intent;
      if (!phase || !target || !intent)
        throw new Error("Committed rollout intent has no matching target.");
      if (intent.mergePr) {
        const result = await observePhaseMerge(exec, intent.mergePr);
        if (result && !signal.aborted) store.recordResult(phaseId, service, result);
        continue;
      }
      const runUrl = intent.receipt?.runUrl;
      const runId = runUrl && templateDispatchRunId(target.repo, runUrl);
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
          if (!signal.aborted)
            store.recordResult(phaseId, service, { state: "applied", outcome: { runUrl } });
          continue;
        }
      }
      const evidence = latest();
      if (
        signal.aborted ||
        !evidence?.targetRead ||
        !forkReadAfter(evidence, target.repo, intent.receipt?.sendEndedAt ?? intent.intentAt)
      )
        continue;
      const fork = evidence.model?.forks.find(
        ({ repo }) => repo.toLowerCase() === target.repo.toLowerCase(),
      )?.phaseEvidence;
      if (!fork?.prsRead || fork.sync !== "idle") continue;
      const history = evidence.model?.phaseEvidence?.history ?? [];
      const position = history.indexOf(phase.commit.sha);
      const carries = (marker: string | undefined) =>
        marker === phase.commit.sha ||
        (marker !== undefined && position > 0 && history.slice(0, position).includes(marker));
      const onMain = carries(fork.mainMarker);
      const pr = fork.pr;
      const onPr = pr && pr.state !== "CLOSED" && pr.state !== "MERGED" && carries(pr.headMarker);
      if (onMain || onPr) {
        store.recordResult(phaseId, service, {
          state: "applied",
          outcome: onMain
            ? { reason: "GitHub shows the fork on the rollout commit or a later commit." }
            : { reason: "GitHub shows a pull request on the rollout commit or a later commit." },
        });
      }
    } catch (error) {
      console.error(`Could not reconcile the committed rollout target in phase ${phaseId}.`, error);
    }
  }
  if (!store.enabled || signal.aborted) return;
  const evidence = latest();
  for (const { id } of store.livePhases()) {
    try {
      const phase = store.read(id);
      if (!phase) continue;
      const { plan, stops } = currentPhasePlan(
        evidence?.targetRead ? evidence : undefined,
        phase,
        store,
      );
      store.updateStops(id, stops);
      if (!evidence?.targetRead) continue;
      store.retireTargets(id, plan.waiting);
      if (plan.word === "done" || plan.finished) store.finish(id, plan.word === "done");
    } catch (error) {
      console.error(`Could not reconcile rollout phase ${id}.`, error);
    }
  }
}
