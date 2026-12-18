// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CardOutcome } from "@spi-code/contracts";
import {
  type Exec,
  errorText,
  listTemplateDispatchRuns,
  matchesTemplateDispatch,
  readDispatchAccount,
  readTemplateDispatchRun,
  templateDispatchRunId,
} from "@spi-code/core";
import type { CardStore } from "./store.js";

const TOOL = "sync_template";
export const RECEIPT_VISIBILITY_MS = 60_000;

type IntentRecord = ReturnType<CardStore["listIntents"]>[number];
export interface IdentifiedTemplateRun {
  repo: string;
  runId: number;
  runUrl: string;
}

/** True when the committed sweep counts this exact run's occupancy or proves it cleared. */
export type CommittedSweepCoverage = (run: IdentifiedTemplateRun) => boolean;

export class SyncTemplateReconciler {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly visibilityTimers = new Map<string, NodeJS.Timeout>();
  private stopped = false;

  constructor(
    private readonly cards: CardStore,
    private readonly exec: Exec,
    private readonly now = Date.now,
  ) {}

  async reconcileAll(covered?: CommittedSweepCoverage): Promise<void> {
    if (this.stopped) return;
    for (const record of this.cards.listIntents()) {
      if (this.needsLookup(record, covered)) await this.reconcileCard(record.card.id, covered);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.visibilityTimers.values()) clearTimeout(timer);
    this.visibilityTimers.clear();
  }

  async reconcileCard(id: string, covered?: CommittedSweepCoverage): Promise<void> {
    const previous = this.pending.get(id);
    const task = (previous?.catch(() => {}) ?? Promise.resolve()).then(() =>
      this.reconcile(id, covered),
    );
    this.pending.set(id, task);
    try {
      await task;
    } finally {
      if (this.pending.get(id) === task) this.pending.delete(id);
    }
  }

  private current(id: string): IntentRecord | undefined {
    return this.cards.listIntents().find(({ card }) => card.id === id);
  }

  private needsLookup(
    { card, intent, closedAs, charged }: IntentRecord,
    covered?: CommittedSweepCoverage,
  ) {
    if (card.tool !== TOOL || closedAs === "not applied") return false;
    if (card.state === "applied") return !card.outcome?.workflowResult || (charged && !!covered);
    // An executing sender owns the card until it records a receipt or stops sending.
    return card.state === "unknown" || (card.state === "executing" && !!intent.receipt);
  }

  private async reconcile(id: string, covered?: CommittedSweepCoverage): Promise<void> {
    if (this.stopped) return;
    const record = this.current(id);
    if (!record || !this.needsLookup(record, covered)) return;
    const { card, intent, closedAs } = record;
    const { repo } = card.target;
    if (card.state === "applied") {
      const runUrl = card.outcome?.runUrl;
      const runId = runUrl && templateDispatchRunId(repo, runUrl);
      if (!runUrl || !runId) return;
      if (record.charged) this.release(id, { repo, runId, runUrl }, covered);
      if (card.outcome?.workflowResult) return;
      const run = await this.readReceipt(repo, runId);
      if (
        !this.stopped &&
        run.ok &&
        run.data.id === runId &&
        matchesTemplateDispatch(run.data, repo, intent.accountId) &&
        run.data.status === "completed" &&
        run.data.conclusion
      )
        this.cards.updateWorkflowResult(id, run.data.conclusion);
      return;
    }

    const runUrl = intent.receipt?.runUrl;
    if (!runUrl) {
      if (closedAs === null) await this.findCandidates(record);
      return;
    }
    const runId = templateDispatchRunId(repo, runUrl);
    if (!runId) {
      this.cards.markUnknown(id, { reason: "receipt does not match", lookup: null });
      return;
    }
    const run = await this.readReceipt(repo, runId);
    if (this.stopped) return;
    this.clearVisibilityTimer(id);
    const current = this.cards.get(id);
    if (current?.state !== "unknown" && current?.state !== "executing") return;
    if (!run.ok) {
      const outcome = { reason: `run not read: ${run.cause}`, lookup: null };
      const remaining = RECEIPT_VISIBILITY_MS - (this.now() - intent.intentAt);
      if (current.state === "executing" && remaining > 0) {
        this.expireUnreadReceipt(id, outcome, Math.min(remaining, RECEIPT_VISIBILITY_MS));
      } else {
        this.cards.markUnknown(id, outcome);
      }
      return;
    }
    if (run.data.id !== runId || !matchesTemplateDispatch(run.data, repo, intent.accountId)) {
      this.cards.markUnknown(id, { reason: "receipt does not match", lookup: null });
      return;
    }
    const outcome: CardOutcome = { runUrl };
    if (run.data.status === "completed" && run.data.conclusion)
      outcome.workflowResult = run.data.conclusion;
    this.cards.close(id, { state: "applied", outcome });
    this.release(id, { repo, runId, runUrl }, covered);
  }

  private async readReceipt(repo: string, id: number) {
    try {
      return { ok: true as const, data: await readTemplateDispatchRun(this.exec, repo, id) };
    } catch (error) {
      return { ok: false as const, cause: errorText(error) };
    }
  }

  private async findCandidates({ card, intent }: IntentRecord) {
    const outcome = await this.candidateOutcome(
      card.target.repo,
      intent.accountId,
      intent.intentAt,
    );
    if (this.stopped) return;
    const latest = this.current(card.id);
    if (
      latest?.closedAs === null &&
      !latest.intent.receipt?.runUrl &&
      (latest.card.state === "executing" || latest.card.state === "unknown")
    )
      this.cards.markUnknown(card.id, outcome);
  }

  private expireUnreadReceipt(id: string, outcome: CardOutcome, remaining: number): void {
    const timer = setTimeout(() => {
      this.visibilityTimers.delete(id);
      try {
        if (this.cards.get(id)?.state === "executing") this.cards.markUnknown(id, outcome);
      } catch {
        console.error("Could not expire a Sync Template receipt lookup.");
      }
    }, remaining);
    timer.unref();
    this.visibilityTimers.set(id, timer);
  }

  private clearVisibilityTimer(id: string): void {
    const timer = this.visibilityTimers.get(id);
    if (!timer) return;
    clearTimeout(timer);
    this.visibilityTimers.delete(id);
  }

  private async candidateOutcome(
    repo: string,
    accountId: string,
    intentAt: number,
  ): Promise<CardOutcome> {
    try {
      if ((await readDispatchAccount(this.exec)) !== accountId)
        return { reason: "account changed", lookup: null };
    } catch {
      return { reason: "account not read", lookup: null };
    }
    try {
      const runs = await listTemplateDispatchRuns(this.exec, repo, intentAt);
      const candidates = runs.filter(
        (run) =>
          matchesTemplateDispatch(run, repo, accountId) && Date.parse(run.createdAt) > intentAt,
      );
      return {
        reason: candidates.length ? "dispatch receipt missing" : "no matching dispatch run read",
        lookup: { candidates },
      };
    } catch (error) {
      return { reason: `runs not read: ${errorText(error)}`, lookup: null };
    }
  }

  private release(id: string, run: IdentifiedTemplateRun, covered?: CommittedSweepCoverage): void {
    if (covered?.(run)) this.cards.releaseLane(id, run.runUrl);
  }
}
