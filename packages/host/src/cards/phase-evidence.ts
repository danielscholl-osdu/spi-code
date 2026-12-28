// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  buildModel,
  carriesTemplateTarget,
  envelopeOf,
  forkFacts,
  type PhasePlan,
  type PhasePlanInput,
  type PhaseStop,
  planRolloutPhase,
  projectTemplateMerges,
  type ReadRecord,
  type SingleDelivery,
  type StartedRolloutPhase,
  SWEEP_MS,
  TEMPLATE_REPO,
  templateDispatchRunId,
  templatePosition,
} from "@spi-code/core";
import { pressedTemplateMerges } from "../sweep/template-dispatch.js";
import type { SavedSweep } from "../threads/context/sweep.js";
import { shownCounts } from "../threads/phase-words.js";
import type { ClosingCount, PhaseDraft, PhaseStore } from "./phase-store.js";
import type { CardStore } from "./store.js";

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
  let merges: ReturnType<typeof projectTemplateMerges> | undefined;
  const schedule: {
    crons: undefined;
    currentReadAt?: string;
    read?: NonNullable<typeof scope>;
  } = {
    crons: undefined,
    ...(scope ? { read: scope } : {}),
    ...(currentScope ? { currentReadAt: currentScope.at } : {}),
  };
  return {
    model: model.rollout,
    source,
    now,
    targetRead,
    environment: env === "yes" ? "free" : env === "no" ? "held" : "not-read",
    schedule,
    merges: () => (merges ??= projectTemplateMerges(facts, context, reads, +now, model)),
  } satisfies Omit<PhasePlanInput, "phase" | "otherRollout"> & {
    source: typeof source;
    merges: () => unknown;
  };
}

export type PhaseEvidence = ReturnType<typeof phaseEvidence>;

export function phaseCrons(evidence: PhaseEvidence, targets: readonly { repo: string }[]) {
  const repos = evidence?.source.facts.github.data?.repos;
  const [target] = targets;
  const first = target && repos?.[target.repo]?.syncCrons;
  return first &&
    targets.every(({ repo }) => JSON.stringify(repos?.[repo]?.syncCrons) === JSON.stringify(first))
    ? first
    : undefined;
}

export function afterRolloutReturn(evidence: PhaseEvidence, store: PhaseStore): PhaseEvidence {
  const at = Date.parse(evidence?.schedule.currentReadAt ?? evidence?.source.facts.sweep?.at ?? "");
  return store.readAfterReturn(Number.isFinite(at) ? at : -Infinity) ? evidence : undefined;
}

export function mergeFences(
  evidence: PhaseEvidence,
  store: PhaseStore,
  cards: CardStore,
  phase: Pick<StartedRolloutPhase, "commit"> & { id: string },
  batch?: ReadonlySet<string>,
  except?: string,
) {
  const forks = evidence?.model?.forks ?? [];
  const pressed = pressedTemplateMerges(cards.listCards(), evidence?.source.facts.sweep?.at);
  const phaseAttempts = store.mergeAttempts(phase.commit.sha).flatMap(({ id, intent, state }) => {
    const target = intent.mergePr;
    const fork = forks.find(({ repo }) => repo === target?.repo);
    if (!target || !fork) return [];
    return [
      {
        ...target,
        service: fork.service,
        covered:
          state === "applied" &&
          mergeReadAfter(evidence, target.repo, intent.receipt?.sendEndedAt ?? intent.intentAt),
        inBatch: state === "applied" && id === phase.id && batch?.has(fork.service) === true,
      },
    ];
  });
  const singleAttempts = cards.listIntents().flatMap(({ card, intent, closedAs }) => {
    const target = intent.mergePr;
    const fork = forks.find(({ repo }) => repo === target?.repo);
    if (
      !fork ||
      !target ||
      card.id === except ||
      card.tool !== "merge_pr" ||
      closedAs === "not applied"
    )
      return [];
    return [
      {
        ...target,
        service: fork.service,
        covered:
          closedAs === "applied" &&
          mergeReadAfter(evidence, target.repo, intent.receipt?.sendEndedAt ?? intent.intentAt),
      },
    ];
  });
  // Old single-fork merges are covered by history even when they predate this rollout.
  return {
    pressed,
    mergeAttempts: [
      ...phaseAttempts,
      ...singleAttempts.filter(
        ({ repo, number, covered }) =>
          !covered ||
          forks
            .find((fork) => fork.repo === repo)
            ?.phaseEvidence?.past?.some(
              (pr) =>
                pr.number === number &&
                Date.parse(pr.mergedAt ?? "") >= Date.parse(phase.commit.at),
            ) ||
          pressed[repo] !== undefined,
      ),
    ],
  };
}

/** Whether main's marker, runs and past pull requests were read since a merge was sent, whatever else was cut. */
export const mergeReadAfter = (evidence: PhaseEvidence, repo: string, sendEnded: number) =>
  forkReadAfter(evidence, repo, sendEnded, -Infinity, "pastPrs");

export function forkReadAfter(
  evidence: PhaseEvidence,
  repo: string,
  sendEnded: number,
  runEnded = -Infinity,
  list: "pullRequests" | "pastPrs" = "pullRequests",
) {
  if (!evidence) return false;
  const { facts, reads } = evidence.source;
  const key = (reads.runs ?? []).find(
    (read) => read.object === "fork-runs" && read.source.toLowerCase() === repo.toLowerCase(),
  )?.source;
  if (!key) return false;
  const complete = (read: ReadRecord | undefined, whole = true): read is ReadRecord =>
    !!read &&
    !read.inferred &&
    read.retainedFrom === undefined &&
    read.failure === undefined &&
    (!whole || read.completeness.kind === "complete");
  const prs = facts.github.data?.lists?.[key]?.[list]?.read;
  if (!complete(prs)) return false;
  // A scoped read omits dispatched runs, so only a full sweep after the send can show one.
  const start = Date.parse(facts.sweep?.at ?? "");
  const end = start + (facts.sweep?.ms ?? 0);
  const within = (read: Parameters<typeof complete>[0]) => {
    if (!complete(read, list === "pullRequests")) return false;
    const observed = Date.parse(read.observedAt);
    return observed >= start && observed <= end && observed <= +evidence.now;
  };
  const fork = reads.github?.find((r) => r.object === key && r.source === "github");
  const runs = reads.runs?.find((r) => r.source === key && r.object === "fork-runs");
  if (!(start > sendEnded) || !within(runs)) return false;
  const outcomeNotBefore = runEnded + 2 * 60_000;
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

export function singleDeliveries(
  evidence: PhaseEvidence,
  phase: StartedRolloutPhase & { authorization?: { at: number } },
  leftOut: NonNullable<PhaseDraft["leftOut"]>,
  cards: CardStore,
  except?: string,
) {
  const deliveries = new Map<string, SingleDelivery & { reason?: string }>();
  const model = evidence?.model;
  if (phase.kind !== "deliver" || !phase.authorization) return deliveries;
  const template = model?.phaseEvidence && { ...model.phaseEvidence, target: phase.commit };
  const forks = new Map(
    [...leftOut, ...(phase.stops ?? []), ...(model?.forks ?? [])].map((fork) => [
      fork.repo.toLowerCase(),
      fork,
    ]),
  );
  const intents = new Map(cards.listIntents().map((entry) => [entry.card.id, entry]));
  const known = new Map(cards.listCards().map((card) => [card.id, card]));
  for (const { card } of intents.values()) if (!known.has(card.id)) known.set(card.id, card);
  for (const card of known.values()) {
    if (card.id === except || card.tool !== "sync_template") continue;
    const repo = card.target.repo.toLowerCase();
    const fork = forks.get(repo);
    if (!fork || phase.targets.some((target) => target.service === fork.service)) continue;
    const { service } = fork;
    const fact = "phaseEvidence" in fork ? fork.phaseEvidence : undefined;
    const intent = intents.get(card.id)?.intent;
    if (card.state === "unknown" && intent) {
      const url = card.outcome?.runUrl;
      deliveries.set(service, {
        state: "unknown",
        sentAt: new Date(intent.intentAt).toISOString(),
        ...(url ? { url } : {}),
      });
      continue;
    }
    const previous = deliveries.get(service)?.state;
    if (previous === "unknown") continue;
    if (
      !card.bindings.some(
        ({ name, value }) => name === "templateTarget" && value === phase.commit.sha,
      ) ||
      !(
        leftOut.some((entry) => entry.cardId === card.id) ||
        (card.approvedAt !== undefined && card.approvedAt >= phase.authorization.at)
      )
    )
      continue;
    switch (card.state) {
      case "waiting":
      case "approved":
        if (intent || (previous !== "sent" && previous !== "applied"))
          deliveries.set(service, { state: intent ? "sent" : "waiting" });
        break;
      case "executing":
        deliveries.set(service, { state: "sent" });
        break;
      case "binding failed":
      case "not applied":
        deliveries.set(service, {
          state: "failed",
          reason: card.outcome?.reason ?? "The single-fork card did not send.",
        });
        break;
      case "applied": {
        const after = intent?.receipt?.sendEndedAt ?? intent?.intentAt;
        if (
          after === undefined ||
          !evidence?.targetRead ||
          !template ||
          !fact?.prsRead ||
          fact.sync !== "idle" ||
          !forkReadAfter(evidence, fork.repo, after)
        ) {
          deliveries.set(service, { state: "sent" });
          break;
        }
        const pr = fact.pr?.state === "OPEN" ? fact.pr : undefined;
        const url = card.outcome?.runUrl;
        const runId = url && templateDispatchRunId(fork.repo, url);
        const completed =
          runId &&
          evidence.source.facts.runs.data?.[fork.repo]?.template.find(
            (run) => run.id === runId && run.status === "completed",
          );
        if (
          completed &&
          !carriesTemplateTarget(template, fact.mainMarker) &&
          !carriesTemplateTarget(template, pr?.headMarker) &&
          templatePosition(template, fact.mainMarker) !== undefined &&
          (!pr || templatePosition(template, pr.headMarker) !== undefined) &&
          forkReadAfter(evidence, fork.repo, after, Date.parse(completed.updatedAt))
        ) {
          deliveries.set(service, {
            state: "failed",
            reason: `Sync Template ended${completed.conclusion ? ` (${completed.conclusion})` : ""} without a pull request or fork main on the rollout commit.`,
          });
        } else {
          deliveries.set(service, { state: "applied" });
        }
        break;
      }
    }
  }
  return deliveries;
}

export function currentPhasePlan(
  evidence: PhaseEvidence,
  phase: StartedRolloutPhase & { id: string },
  store: PhaseStore,
  charges: readonly string[] = [],
  singles?: ReadonlyMap<string, SingleDelivery>,
  fences?: ReturnType<typeof mergeFences>,
) {
  evidence = afterRolloutReturn(evidence, store);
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
    if (hold?.state !== "unknown" && hold?.state !== "sending") continue;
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
      if (+now >= deadline) {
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
    ...(phase.stops ?? []).filter((stop) => {
      const single = singles?.get(stop.service);
      return (
        stop.code === "send-unknown" &&
        single?.state === "unknown" &&
        stop.id === `${stop.repo}:unknown:${single.sentAt}`
      );
    }),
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
        ) ||
        unknown.has(hold.stopId) ||
        [...candidates.values()].some(({ service, repo }) => {
          const single = singles?.get(service);
          return (
            service === hold.service &&
            single?.state === "unknown" &&
            hold.stopId === `${repo}:unknown:${single.sentAt}`
          );
        }),
    ),
  };
  const repos = phase.targets.length
    ? phase.targets
    : (evidence?.model?.forks.filter(({ skip }) => skip !== "mirror") ?? []);
  const schedule = {
    ...evidence?.schedule,
    crons: phaseCrons(evidence, repos),
  };
  const observed = evidence?.model;
  const model =
    observed && fences
      ? {
          ...observed,
          forks: observed.forks.map((fork) => {
            const mergePress = fences.pressed[fork.repo];
            return mergePress && fork.phaseEvidence
              ? { ...fork, phaseEvidence: { ...fork.phaseEvidence, mergePress } }
              : fork;
          }),
        }
      : observed;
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
    ...(singles ? { singleDeliveries: singles } : {}),
    ...(fences ? { mergeAttempts: fences.mergeAttempts } : {}),
    phase: current,
  };
  const firstPlan = planRolloutPhase(input);
  const waits = [...firstPlan.waits];
  for (const target of phase.targets) {
    if (phase.held?.some(({ service }) => service === target.service)) continue;
    const attempt = store.attempt(phase.id, target.service);
    const { intent } = attempt ?? {};
    const state = ledger[target.service]?.state;
    if (phase.kind === "deliver" && intent && state === "sent") {
      const observed = waits.findIndex(
        ({ service, step, id }) =>
          service === target.service && step === "sync" && !id.includes(":sync:scheduled:"),
      );
      if (observed >= 0) waits.splice(observed, 1);
      waits.push({
        service: target.service,
        repo: target.repo,
        step: "sync",
        id: `${target.repo}:sync:${intent.intentAt}`,
        since: new Date(intent.receipt?.sendEndedAt ?? intent.intentAt).toISOString(),
        ...(intent.receipt?.runUrl ? { url: intent.receipt.runUrl } : {}),
      });
    } else if (phase.kind === "merge" && intent) {
      const wait = waits.find(({ service, step }) => service === target.service && step === "main");
      if (wait && !wait.since && !wait.url)
        wait.since = new Date(intent.receipt?.sendEndedAt ?? intent.intentAt).toISOString();
    }
    const key = `${target.repo}:binding:live`;
    const fact = store.bindingFact(phase.id, key);
    if (fact && state === "pending")
      waits.push({ service: target.service, repo: target.repo, step: "binding", id: key, fact });
  }
  const limits = evidence || store.readAfterReturn(-Infinity) ? store.limits(phase.id, waits) : [];
  const planned = limits.length
    ? planRolloutPhase({ ...input, phase: { ...current, limits } })
    : firstPlan;
  const history = model?.phaseEvidence?.history ?? [];
  const next = history.indexOf(model?.target.sha ?? "");
  const previous = history.indexOf(phase.commit.sha);
  const newer =
    phase.kind === "deliver" &&
    (phase.state === "active" || phase.state === "paused") &&
    planned.word === "done" &&
    evidence?.targetRead &&
    next >= 0 &&
    previous > next
      ? model?.target.sha
      : undefined;
  return {
    plan: newer
      ? {
          ...planned,
          send: [],
          finished: false,
          word: "stopped" as const,
          gate: { code: "newer-commit" as const, sha: newer },
        }
      : planned,
    stops: planned.allStops,
    waits,
    limits,
    crons: schedule.crons,
  };
}

/** The count a closing rollout keeps, or nothing when this read does not prove one. */
export function closingCount(
  read: PhaseEvidence,
  phase: StartedRolloutPhase & { id: string },
  plan: PhasePlan,
  store: PhaseStore,
): ClosingCount | undefined {
  const evidence = afterRolloutReturn(read, store);
  const model = evidence?.model;
  const { sweep, rolloutRead } = evidence?.source.facts ?? {};
  const readAt = Math.max(
    ...[sweep?.at, rolloutRead?.at].flatMap((at) => (at ? [Date.parse(at)] : [])),
  );
  if (
    !evidence?.targetRead ||
    !model ||
    !Number.isFinite(readAt) ||
    phase.targets.some(
      (target) =>
        !model.forks.some(
          ({ service, repo }) => service === target.service && repo === target.repo,
        ),
    )
  )
    return;
  try {
    const named = store.named(phase.id);
    const { green, taking, noRun } = shownCounts(plan, named);
    const facts = model.forks.map((fork) => forkFacts(fork, model, phase));
    // Once a newer target takes over a fork's pull request the plan drops the fork; this rollout still has it.
    const moved = new Set(
      facts.filter(
        ({ fork, member, on }) =>
          model.target.sha !== phase.commit.sha &&
          member === "out" &&
          !on &&
          fork.skip !== "mirror",
      ),
    );
    if (!plan.counts.taking && !moved.size) return;
    const settled = new Set(plan.mainSettled.map(({ service }) => service));
    const unseen = new Set(
      store.mergeAttempts(phase.commit.sha).flatMap(({ intent, state }) => {
        const repo = intent.mergePr?.repo;
        const sent = intent.receipt?.sendEndedAt ?? intent.intentAt;
        return repo && !(state === "applied" && mergeReadAfter(evidence, repo, sent)) ? [repo] : [];
      }),
    );
    const notRead = facts.filter((f) => {
      const { service, repo } = f.fork;
      if (f.member === "not-read") return true;
      if (moved.has(f)) return !named.has(service) || unseen.has(repo);
      const neverStarted =
        f.settlement?.state === "held" && f.settlement.reason === "expected main run absent";
      return !settled.has(service) && ((f.hold === "main" && !neverStarted) || unseen.has(repo));
    });
    return {
      green,
      taking: taking + [...moved].filter(({ fork }) => named.has(fork.service)).length,
      notRead: notRead.length,
      noRun,
      readAt: new Date(readAt).toISOString(),
    };
  } catch (error) {
    console.error(`Could not count rollout phase ${phase.id} at its close.`, error);
  }
}

export function phaseDraft(
  evidence: PhaseEvidence,
  commitSha: string | undefined,
  kind: PhaseDraft["kind"],
  store: PhaseStore,
  project: (
    evidence: PhaseEvidence,
    phase: NonNullable<ReturnType<PhaseStore["read"]>>,
  ) => { stops: PhaseStop[]; plan: Pick<ReturnType<typeof planRolloutPhase>, "mainSettled"> } = (
    evidence,
    phase,
  ) => currentPhasePlan(evidence, phase, store),
) {
  const model = evidence?.model;
  if (!evidence?.targetRead || !model || model.target.sha !== commitSha) return;
  const { sha, label, at } = model.target;
  const commit = { sha, label, at };
  const priorId = store.latestForCommit(sha);
  const previous = priorId ? store.read(priorId) : undefined;
  const observed = previous && project(evidence, previous);
  const stops = observed?.stops ?? [];
  const held = (previous?.held ?? []).filter(
    ({ service, stopId }) =>
      stops.some(({ id }) => id === stopId) ||
      (stopId.includes(":main:") &&
        !observed?.plan.mainSettled.some((fork) => fork.service === service)),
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
        reason:
          proof?.heldReason
            ?.split(". ")
            .filter((part) => !proof.rolloutHolds.some(({ reason }) => reason === part))
            .join(". ") || "Approval at this head was not proved.",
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
  return { draft, stops, first: plan.firstPending, batch: plan.mergeBatch };
}
