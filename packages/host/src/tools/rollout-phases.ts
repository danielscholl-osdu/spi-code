// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PhaseReadResult, PhaseStartCard, RolloutPhaseView } from "@spi-code/contracts";
import type { JobDetail, PhasePlan, PhaseStop } from "@spi-code/core";
import type { ThreadEvent, TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import { type JobLog, LOG_EVIDENCE, type LogBudget, readLogs } from "./job-log.js";
import { buildGatedTool } from "./registry.js";
import type { TurnToolOffer } from "./spi-reads.js";
import { READ_RUN_LOG } from "./tool-names.js";

type Snapshot = {
  view?: RolloutPhaseView;
  stored?: PhaseReadResult["phase"];
  plan?: PhasePlan;
  mergeDisabled?: true;
  blocked?: string;
};

type FailedStop = Extract<PhaseStop, { code: "main-failed" | "pr-failed" }>;

interface RolloutTools {
  enabled(): boolean;
  matches(id: string, commit: string): boolean;
  snapshot(id: string, commit: string): Snapshot;
  events(id: string): readonly ThreadEvent[];
  raise(id: string, kind: PhaseStartCard["kind"]): PhaseStartCard;
  pause(id: string, phaseId: string): void;
  failedJobs(stops: FailedStop[]): { stop: FailedStop; job: JobDetail }[] | undefined;
  log(stop: FailedStop, job: JobDetail, budget: LogBudget): Promise<JobLog>;
  redact(value: unknown): unknown;
}

const cardName = (kind: PhaseStartCard["kind"]) =>
  kind === "deliver" ? "Start delivery" : "Start merging";

export function rolloutHostFacts(events: readonly ThreadEvent[]) {
  const completed = events
    .filter((event) => event.type === "turn.finished" && event.outcome === "completed")
    .at(-1);
  const since =
    completed?.type === "turn.finished"
      ? (events.find((event) => event.type === "turn.started" && event.turnId === completed.turnId)
          ?.sequence ?? 0)
      : 0;
  return events
    .filter((event) => event.type === "thread.note")
    .filter((event) => event.sequence > since)
    .slice(-12)
    .map(({ text, kind }) => ({ text: text.slice(0, 400), kind }));
}

function stateWords({ view, stored, blocked }: Snapshot): string {
  if (view?.status) return `${view.status.word} · ${view.status.text}`;
  if (view?.end) return view.end.words;
  if (blocked) return blocked;
  if (stored?.state === "not-approved")
    return `${cardName(stored.card.kind)} is waiting for your approval. Nothing is sent.`;
  return view?.sidebar ?? "Rollout not read.";
}

export function rolloutToolOffers(
  thread: TurnRequest["thread"],
  host: RolloutTools,
): TurnToolOffer[] {
  const { rollout } = thread;
  if (!host.enabled() || thread.scope !== "template" || !rollout) return [];
  type Effect = (request: TurnRequest, snapshot: Snapshot) => unknown | Promise<unknown>;
  const offer = (
    name: string,
    tier: "Read" | "Change",
    description: string,
    effect: Effect,
  ): TurnToolOffer => ({
    description: { name, tier, description },
    bind(request) {
      return buildGatedTool(
        { name, tier, milestone: "M4" },
        z.strictObject({}),
        () =>
          host.enabled() &&
          !request.signal.aborted &&
          host.matches(request.threadId, rollout) &&
          (!request.host || tier === "Read")
            ? { allowed: true }
            : { allowed: false, reason: "Not available in this rollout turn." },
        async () => {
          // The registry awaits its policy check: revalidate before a synchronous effect.
          if (!host.enabled() || request.signal.aborted || !host.matches(request.threadId, rollout))
            return "Not available in this rollout turn.";
          return JSON.stringify(
            host.redact(await effect(request, host.snapshot(request.threadId, rollout))),
          );
        },
        description,
      );
    },
  });
  const start =
    (kind: PhaseStartCard["kind"]): Effect =>
    ({ threadId }, snapshot) => {
      const { view, stored, plan } = snapshot;
      if (snapshot.blocked) return { text: stateWords(snapshot), reason: snapshot.blocked };
      if (kind === "merge" && snapshot.mergeDisabled)
        return {
          text: stateWords(snapshot),
          reason: "Rollout merges are disabled by SPI_CODE_ROLLOUT=0.",
        };
      if (stored?.state === "not-approved") {
        const { card } = stored;
        return card.kind === kind
          ? { text: `${cardName(kind)} is already up. Only the operator can approve it.`, card }
          : { text: `${cardName(card.kind)} is already up. Nothing new was raised.` };
      }
      if (!view?.status?.buttons.includes(kind))
        return {
          text: stateWords(snapshot),
          ...(kind === "merge" && !view?.closed && (!view || view.count === "not read")
            ? { reason: "GitHub was not read. The approved pull request count is unknown." }
            : kind === "merge" &&
                view &&
                plan?.counts.approved === 0 &&
                ["Not started", "Reviews"].includes(view.chip)
              ? { reason: "No approved pull requests can be merged now." }
              : {}),
        };
      return {
        text: `${cardName(kind)} is up. Only the operator can approve it.`,
        card: host.raise(threadId, kind),
      };
    };
  return [
    offer(
      "rollout_status",
      "Read",
      "Read the thread status, phase plan, ledger, and diff groups.",
      (request, snapshot) => {
        const { view, stored, plan } = snapshot;
        return {
          text: stateWords(snapshot),
          view,
          ...(snapshot.blocked ? { reason: snapshot.blocked } : {}),
          plan: view?.closed
            ? undefined
            : plan && typeof view?.count === "object"
              ? {
                  order: plan.order,
                  next: plan.send,
                  gate: plan.gate?.code,
                  counts: { ...plan.counts, ...view.count },
                  waiting: plan.waiting.map(({ target, reason }) => ({
                    service: target.service,
                    reason: reason.code,
                  })),
                }
              : "not read",
          ledger: stored?.targets.map(({ service, state }) => ({ service, state })),
          hostFactsSincePreviousTurn: rolloutHostFacts(host.events(request.threadId)),
        };
      },
    ),
    offer(
      READ_RUN_LOG,
      "Read",
      "Read bounded diagnostics from failed jobs at the current stops.",
      async ({ signal }, { blocked, view, plan }) => {
        if (blocked) return `No failed-job log was read. ${blocked}`;
        const status = view?.status?.word;
        if (status === "Not read" || status === "Reconnecting")
          return "GitHub was not read. No failed-job log was read.";
        const stops = status === "Paused" && plan?.gate?.code === "stopped" ? plan.gate.stops : [];
        const failed = stops.filter(
          (stop) => stop.code === "main-failed" || stop.code === "pr-failed",
        );
        if (!failed.length) return "No failed job is named by the current stops.";
        const jobs = host.failedJobs(failed);
        if (!jobs) return "GitHub was not read. No failed-job log was read.";
        if (!jobs.length) return "No failed job is named by the current stops.";
        const answer = {
          evidence: LOG_EVIDENCE,
          logs: jobs.map(({ stop, job }) => ({
            fork: stop.repo,
            run: stop.run,
            jobId: job.id,
            log: null as JobLog,
          })),
        };
        const read = await readLogs(answer, signal, async (i, budget) => {
          const found = jobs[i];
          return found ? host.log(found.stop, found.job, budget) : null;
        });
        if (read === "over budget")
          return "The current failed-job identifiers exceed the log budget.";
        return read === "aborted" ? "Not available in this rollout turn." : answer;
      },
    ),
    offer(
      "start_delivery",
      "Change",
      "Ask the host for the Start delivery card; this sends nothing.",
      start("deliver"),
    ),
    offer(
      "start_merge",
      "Change",
      "Ask the host for the Start merging card; this merges nothing.",
      start("merge"),
    ),
    offer(
      "pause_rollout",
      "Change",
      "Pause an active phase on the operator's request; never sends or releases a send.",
      ({ threadId }, snapshot) => {
        const { view } = snapshot;
        if (snapshot.blocked) return { text: stateWords(snapshot), reason: snapshot.blocked };
        if (!view?.phaseId || !view.status?.buttons.includes("pause"))
          return !snapshot.stored || snapshot.stored.state === "not-approved"
            ? "No active phase to pause."
            : stateWords(snapshot);
        host.pause(threadId, view.phaseId);
        return "Paused by Copilot. Nothing more is sent.";
      },
    ),
  ];
}
