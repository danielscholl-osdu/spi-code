// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type Exec,
  matchesTemplateDispatch,
  planRolloutPhase,
  readTemplateDispatchRun,
  templateDispatchRunId,
} from "@spi-code/core";
import { observePhaseMerge } from "./merge-pr-reconcile.js";
import { currentPhasePlan, type PhaseEvidence } from "./phase-evidence.js";
import type { PhaseStore } from "./phase-store.js";

export async function reconcilePhases(
  store: PhaseStore,
  exec: Exec,
  latest: () => PhaseEvidence,
  signal: AbortSignal,
) {
  for (const { phaseId, service, intent } of store.unresolved()) {
    if (signal.aborted) return;
    const phase = store.read(phaseId);
    const target = phase?.targets.find((entry) => entry.service === service);
    if (!phase || !target) throw new Error("Committed rollout intent has no matching target.");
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
    const source = evidence?.source;
    const forkRead = source?.reads.github?.find(
      (r) => r.object === target.repo && r.source === "github",
    );
    const prRead = source?.facts.github.data?.lists?.[target.repo]?.pullRequests.read;
    const observed = [forkRead, prRead].every(
      (r) =>
        r &&
        !r.inferred &&
        !r.retainedFrom &&
        r.failure === undefined &&
        r.completeness.kind === "complete" &&
        Date.parse(r.observedAt) >= intent.intentAt &&
        Date.parse(r.observedAt) <= +(evidence?.now ?? new Date()),
    );
    if (!evidence?.targetRead || !observed || signal.aborted) continue;
    const probe = planRolloutPhase({
      ...evidence,
      otherRollout: false,
      phase: {
        kind: "deliver",
        state: "not-approved",
        commit: phase.commit,
        targets: [target],
        ledger: { [service]: { state: "pending" } },
      },
    });
    const effect = probe.waiting[0];
    if (
      effect?.retire &&
      ["on-commit", "current", "merged", "already-open"].includes(effect.retire.code)
    )
      store.recordResult(phaseId, service, {
        state: "applied",
        outcome: {
          reason:
            effect.retire.code === "already-open"
              ? "GitHub shows a pull request on the rollout commit."
              : "GitHub shows the fork on the rollout commit.",
        },
      });
  }
  if (!store.enabled || signal.aborted) return;
  const evidence = latest();
  if (!evidence?.targetRead) return;
  for (const { id } of store.livePhases()) {
    const phase = store.read(id);
    if (!phase) continue;
    const { plan, stops } = currentPhasePlan(evidence, phase, store);
    store.updateStops(id, stops);
    store.retireTargets(id, plan.waiting);
    if (plan.word === "done" || plan.finished) store.finish(id, plan.word === "done");
  }
}
