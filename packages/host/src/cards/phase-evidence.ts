// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  buildModel,
  envelopeOf,
  type PhasePlanInput,
  type PhaseStop,
  planRolloutPhase,
  projectTemplateMerges,
  type ReadRecord,
  type StartedRolloutPhase,
  SWEEP_MS,
  TEMPLATE_REPO,
} from "@spi-code/core";
import type { SavedSweep } from "../threads/context/sweep.js";
import type { PhaseDraft, PhaseStore } from "./phase-store.js";

export function phaseEvidence(saved: SavedSweep | undefined) {
  const source = saved?.actionEvidence;
  if (!source) return;
  const { facts, context, reads, modelReads } = source;
  const now = context.clock.now();
  const model = buildModel(
    facts,
    now,
    { reads: modelReads ?? reads, rolloutPhaseEvidence: true },
    context,
  );
  const scope = facts.rolloutRead;
  const head = facts.github.data?.repos[TEMPLATE_REPO]?.head?.sha;
  const areaReads = (reads.github ?? []).filter(
    ({ object, source }) => source === "github" && object === TEMPLATE_REPO,
  );
  const mainReadAt = Math.max(...areaReads.map(({ observedAt }) => Date.parse(observedAt)));
  const scopedAt = Date.parse(scope?.at ?? "");
  const currentScope = scope && scopedAt >= mainReadAt && scopedAt <= +now ? scope : undefined;
  const targetRead =
    head !== undefined &&
    head === model.rollout?.head?.sha &&
    facts.github.error === undefined &&
    facts.template.error === undefined &&
    areaReads.every(
      (r) => !r.inferred && r.retainedFrom === undefined && Date.parse(r.observedAt) <= +now,
    ) &&
    envelopeOf(areaReads, { now: +now, intervalMs: SWEEP_MS }).state === "fresh" &&
    (!currentScope || currentScope.templateMain === head);
  const env = model.stack.deployable.state;
  return {
    model: model.rollout,
    source,
    now,
    targetRead,
    environment: env === "yes" ? "free" : env === "no" ? "held" : "not-read",
    schedule: {
      crons: facts.github.data?.repos[TEMPLATE_REPO]?.syncCrons,
      ...(currentScope ? { currentReadAt: currentScope.at, read: currentScope } : {}),
    },
    merges: () => projectTemplateMerges(facts, context, reads, +now, model),
  } satisfies Omit<PhasePlanInput, "phase" | "otherRollout"> & {
    source: typeof source;
    merges: () => unknown;
  };
}

export type PhaseEvidence = ReturnType<typeof phaseEvidence>;

export function forkReadAfter(
  evidence: PhaseEvidence,
  repo: string,
  sendEnded: number,
  outcomeNotBefore = -Infinity,
) {
  if (!evidence) return false;
  const { facts, reads } = evidence.source;
  const key = (reads.runs ?? []).find(
    (read) => read.object === "fork-runs" && read.source.toLowerCase() === repo.toLowerCase(),
  )?.source;
  if (!key) return false;
  const complete = (read: ReadRecord | undefined): read is ReadRecord =>
    !!read &&
    !read.inferred &&
    read.retainedFrom === undefined &&
    read.failure === undefined &&
    read.completeness.kind === "complete";
  const prs = facts.github.data?.lists?.[key]?.pullRequests.read;
  if (!complete(prs)) return false;
  // A scoped read omits dispatched runs, so only a full sweep after the send can show one.
  const start = Date.parse(facts.sweep?.at ?? "");
  const end = start + (facts.sweep?.ms ?? 0);
  const within = (read: Parameters<typeof complete>[0]) => {
    if (!complete(read)) return false;
    const observed = Date.parse(read.observedAt);
    return observed >= start && observed <= end && observed <= +evidence.now;
  };
  const fork = reads.github?.find((r) => r.object === key && r.source === "github");
  const runs = reads.runs?.find((r) => r.source === key && r.object === "fork-runs");
  if (!(start > sendEnded) || !within(runs)) return false;
  const scope = evidence.schedule.read;
  if (scope && prs.observedAt === scope.at) {
    const started = Date.parse(scope.at);
    return (
      scope.forks[key]?.readAt === scope.at &&
      started > sendEnded &&
      started >= outcomeNotBefore &&
      started <= +evidence.now
    );
  }
  return start >= outcomeNotBefore && within(fork) && within(prs);
}

export function currentPhasePlan(
  evidence: PhaseEvidence,
  phase: StartedRolloutPhase & { id: string },
  store: PhaseStore,
  charges: readonly string[] = [],
) {
  const ledger = Object.assign(Object.create(null), phase.ledger) as Record<
    string,
    StartedRolloutPhase["ledger"][string]
  >;
  if (phase.kind === "deliver") {
    for (const { service, repo } of phase.targets) {
      if (ledger[service]?.state !== "applied") continue;
      const intent = store.attempt(phase.id, service)?.intent;
      if (intent && !forkReadAfter(evidence, repo, intent.receipt?.sendEndedAt ?? intent.intentAt))
        ledger[service] = { state: "sent" };
    }
  }
  const unknown = new Map<string, PhaseStop>();
  const candidates = new Map(
    [...(phase.stops ?? []), ...(evidence?.model?.forks ?? [])].map((fork) => [
      fork.repo.toLowerCase(),
      fork,
    ]),
  );
  const now = evidence?.now ?? new Date();
  let reservationsRead = true;
  for (const { service, repo } of candidates.values()) {
    const hold = store.reservation(repo);
    if (hold?.state !== "unknown") continue;
    try {
      const previous = store.get(hold.id);
      const target = previous?.targets.find(
        (entry) => entry.repo.toLowerCase() === repo.toLowerCase(),
      );
      const intent = target && store.attempt(hold.id, target.service)?.intent;
      if (!intent || !target) throw new Error("Rollout reservation has no matching intent.");
      const sentAt = new Date(intent.intentAt).toISOString();
      const url = intent.receipt?.runUrl;
      ledger[service] = { state: "unknown", sentAt, ...(url ? { url } : {}) };
      const deadline = intent.intentAt + 5 * 60_000;
      const id = `${target.repo}:unknown:${sentAt}`;
      if (+now > deadline) {
        unknown.set(id, {
          code: "send-unknown",
          id,
          service,
          repo: target.repo,
          at: new Date(deadline).toISOString(),
          ...(url ? { url } : {}),
        });
      }
    } catch (error) {
      reservationsRead = false;
      for (const stop of phase.stops ?? []) {
        if (stop.code === "send-unknown" && stop.repo.toLowerCase() === repo.toLowerCase())
          unknown.set(stop.id, stop);
      }
      console.error(`Could not read the rollout reservation in phase ${hold.id}.`, error);
    }
  }
  const stops = [
    ...(phase.stops ?? []).filter(({ code }) => code !== "send-unknown"),
    ...unknown.values(),
  ];
  const current = {
    ...phase,
    ledger,
    stops,
    held: (phase.held ?? []).filter(
      (hold) =>
        (phase.stops ?? []).every(
          (stop) => stop.id !== hold.stopId || stop.code !== "send-unknown",
        ) || unknown.has(hold.stopId),
    ),
  };
  const crons = phase.targets.map(
    ({ repo }) => evidence?.source.facts.github.data?.repos[repo]?.syncCrons,
  );
  const first = crons[0];
  const schedule = {
    ...evidence?.schedule,
    crons:
      first && crons.every((entry) => JSON.stringify(entry) === JSON.stringify(first))
        ? first
        : undefined,
  };
  const model = evidence?.model;
  const proof = model?.phaseEvidence;
  const laneLoad = proof?.laneLoad;
  const occupied = new Set(
    [...(laneLoad?.inflight ?? []), ...(laneLoad?.claims ?? [])].map(({ repo }) =>
      repo.toLowerCase(),
    ),
  );
  const extra = (model?.forks ?? []).filter(
    ({ repo }) => charges.includes(repo.toLowerCase()) && !occupied.has(repo.toLowerCase()),
  );
  const input: PhasePlanInput = {
    model:
      model && proof && extra.length
        ? {
            ...model,
            phaseEvidence: {
              ...proof,
              laneLoad: {
                ...proof.laneLoad,
                claims: [
                  ...(proof.laneLoad.claims ?? []),
                  ...extra.map(({ repo, service }) => ({
                    repo,
                    service,
                    what: "committed to send",
                  })),
                ],
              },
            },
          }
        : model,
    now,
    targetRead: evidence?.targetRead ?? false,
    environment: evidence?.environment ?? "not-read",
    schedule,
    otherRollout: reservationsRead ? store.otherRollout(phase.commit.sha) : "not-read",
    phase: current,
  };
  const plan = planRolloutPhase(input);
  const newer =
    phase.kind === "deliver" &&
    (phase.state === "active" || phase.state === "paused") &&
    plan.word === "done" &&
    evidence?.targetRead &&
    model?.phaseEvidence?.history.includes(phase.commit.sha) &&
    model.target.sha !== phase.commit.sha
      ? model.target.sha
      : undefined;
  return {
    plan: newer
      ? {
          ...plan,
          send: [],
          finished: false,
          word: "stopped" as const,
          gate: { code: "newer-commit" as const, sha: newer },
        }
      : plan,
    stops: planRolloutPhase({ ...input, phase: { ...current, held: [] } }).stops,
  };
}

export function phaseDraft(
  evidence: PhaseEvidence,
  commitSha: string | undefined,
  kind: PhaseDraft["kind"],
  store: PhaseStore,
) {
  const model = evidence?.model;
  if (!evidence?.targetRead || !model || model.target.sha !== commitSha) return;
  const { sha, label, at } = model.target;
  const commit = { sha, label, at };
  const priorId = store.latestForCommit(sha);
  const previous = priorId ? store.read(priorId) : undefined;
  const stops = previous ? currentPhasePlan(evidence, previous, store).stops : [];
  const held = (previous?.held ?? []).filter((entry) =>
    stops.some(({ id }) => id === entry.stopId),
  );
  const base = { commit, held, state: "not-approved" as const };
  const ledger = Object.fromEntries(
    model.forks.map(({ service }) => [service, { state: "pending" as const }]),
  );
  const proofs = kind === "merge" ? evidence.merges() : undefined;
  const leftOut: NonNullable<PhaseDraft["leftOut"]> = [];
  const targets = model.forks.map(({ repo, service }) => ({ repo, service }));
  const mergeTargets = model.forks.flatMap(({ repo, service, phaseEvidence }) => {
    const pr = phaseEvidence?.pr;
    if (kind !== "merge" || !pr) return [];
    const proof = proofs?.pullRequests.find((row) => row.repo === repo && row.number === pr.number);
    if (
      !proof ||
      proofs?.forksNotRead.includes(repo) ||
      proof.evidence.headSha !== pr.headSha ||
      proof.evidence.approvalAtHead !== true ||
      proof.bindingHolds.some((hold) => !proof.rolloutHolds.includes(hold))
    ) {
      leftOut.push({
        repo,
        service,
        reason: proof?.heldReason ?? "Approval at this head was not proved.",
      });
      return [];
    }
    return [{ repo, service, number: pr.number, headSha: pr.headSha }];
  });
  const phase: StartedRolloutPhase =
    kind === "deliver"
      ? { ...base, kind, targets, ledger }
      : { ...base, kind, targets: mergeTargets, ledger };
  // Inactive planning exposes local eligibility without applying the order, batch or lane gates.
  const plan = planRolloutPhase({ ...evidence, phase, otherRollout: false });
  const excluded = new Set<string>();
  for (const { target, reason, retire } of plan.waiting) {
    if (!retire && ["inactive", "sync-active", "sync-not-read"].includes(reason.code)) continue;
    excluded.add(target.service);
    leftOut.push({
      repo: target.repo,
      service: target.service,
      reason:
        reason.code === "not-read" ? `${reason.fact} not read` : reason.code.replaceAll("-", " "),
    });
  }
  const draft: PhaseDraft =
    kind === "deliver"
      ? { kind, commit, targets: targets.filter((t) => !excluded.has(t.service)), leftOut }
      : { kind, commit, targets: mergeTargets.filter((t) => !excluded.has(t.service)), leftOut };
  return { draft, stops };
}
