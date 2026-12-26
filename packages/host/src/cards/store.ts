// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type Card,
  type CardDecision,
  type CardDecisionResult,
  type CardIntent,
  CardIntentSchema,
  type CardOutcome,
  CardOutcomeSchema,
  CardSchema,
  type IntentReceipt,
  IntentReceiptSchema,
} from "@spi-code/contracts";
import { type CardEvent, journalOutputRedactor, type ThreadEngine } from "@spi-code/threads";
import { phaseReservation } from "./phase-store.js";

type ThreadJournal = Pick<ThreadEngine<never>, "hasThread" | "read" | "transactCards">;
type Emit = (event: CardEvent) => void;
type Draft = Omit<Card, "id" | "state" | "outcome" | "approvedAt">;
export type IntentInput = Omit<CardIntent, "cardId" | "tool" | "intentAt" | "receipt">;
type Result = { state: "applied" | "not applied"; outcome: CardOutcome };
export type CardExecutor = (card: Card, writes: IntentWriter) => Promise<void> | void;

export interface IntentWriter {
  record(input: IntentInput, chargeLane?: boolean): CardIntent;
  executing(): Card;
  attachReceipt(receipt: IntentReceipt): CardIntent;
  bindingFailed(reason: string): Card;
  wait(reason: string): Card;
  hasEarlierWait(): boolean;
  markUnknown(outcome: CardOutcome): Card;
  close(result: Result, receipt?: IntentReceipt): Card;
}

type Row = {
  id: string;
  thread_id: string;
  fork: string;
  state: Card["state"];
  card_json: string;
  intent_json: string | null;
  closed_as: Result["state"] | null;
  charged: number | null;
};

const rows = `
  SELECT c.id, c.thread_id, c.fork, c.state, c.card_json, i.intent_json, i.closed_as, i.charged
  FROM act_cards c LEFT JOIN act_intents i ON i.card_id = c.id`;
const live = `(c.state IN ('pending', 'approved', 'waiting', 'executing', 'unknown')
  OR (i.card_id IS NOT NULL AND i.closed_as IS NULL))`;
const WAIT_MS = 2 * 60 * 60 * 1000;
const EXPIRY_RETRY_MS = 1000;
const forkKey = (repo: string) => repo.toLowerCase();

function heldCards(db: DatabaseSync, fork: string): Row[] {
  return db
    .prepare(`${rows} WHERE c.fork = ? AND ${live} ORDER BY c.raised_order DESC`)
    .all(fork) as Row[];
}

export function liveSingleCard(db: DatabaseSync, repo: string) {
  const held = heldCards(db, forkKey(repo));
  const newest = held[0];
  if (!newest) return undefined;
  const { id, state, thread_id: threadId } = newest;
  return { id, state, threadId, count: held.length, tool: readCard(newest)?.tool };
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readCard(row: Row): Card | undefined {
  const parsed = CardSchema.safeParse(readJson(row.card_json));
  if (!parsed.success) return;
  const card = parsed.data;
  if (
    card.id === row.id &&
    card.threadId === row.thread_id &&
    forkKey(card.target.repo) === row.fork &&
    card.state === row.state
  )
    return card;
}

function readIntent(row: Row, card: Card): CardIntent | undefined {
  if (row.intent_json === null) return;
  const parsed = CardIntentSchema.safeParse(readJson(row.intent_json));
  if (parsed.success && parsed.data.cardId === card.id && parsed.data.tool === card.tool)
    return parsed.data;
}

export class CardStore {
  private readonly executors = new Map<string, CardExecutor>();
  private readonly running = new Set<string>();

  private waitTimer: NodeJS.Timeout | undefined;
  private waitingStopped = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly journal: ThreadJournal,
    private readonly redact = journalOutputRedactor.value,
    private readonly changed?: () => void,
    private readonly applied?: (card: Card) => void,
    private readonly phasesEnabled = false,
  ) {
    this.recover();
    this.scheduleExpiry();
  }

  register(tool: string, executor: CardExecutor): void {
    if (this.executors.has(tool)) throw new Error("A card executor is already registered.");
    this.executors.set(tool, executor);
  }

  hasExecutor(tool: string): boolean {
    return this.executors.has(tool);
  }

  get(id: string): Card | undefined {
    const row = this.row(id);
    return row && readCard(row);
  }

  listCards(): Card[] {
    const ordered = this.db.prepare(`${rows} ORDER BY c.raised_order ASC`).all() as Row[];
    return ordered.flatMap((row) => {
      const card = readCard(row);
      return card && this.journal.hasThread(card.threadId) ? [card] : [];
    });
  }

  private row(id: string): Row | undefined {
    return this.db.prepare(`${rows} WHERE c.id = ?`).get(id) as Row | undefined;
  }

  private held(fork: string): Row[] {
    return heldCards(this.db, fork);
  }

  liveCard(repo: string) {
    const phase = phaseReservation(this.db, repo, this.phasesEnabled);
    if (phase)
      return {
        id: phase.id,
        threadId: phase.threadId,
        count: 1,
        state: "waiting" as const,
        reason: `Rollout ${phase.commit.slice(0, 7)} holds this fork.`,
      };
    const single = liveSingleCard(this.db, repo);
    if (single) {
      const { tool: _, ...held } = single;
      return held;
    }
  }

  raise(draft: Draft) {
    const card = CardSchema.parse({ ...draft, id: randomUUID(), state: "pending" });
    this.requireUnredacted(card);
    return this.write((emit) => {
      if (!this.journal.hasThread(card.threadId)) throw new Error("Unknown thread.");
      const fork = forkKey(card.target.repo);
      const held = this.liveCard(card.target.repo);
      if (held) return { raised: false as const, ...held };
      this.db
        .prepare(`
        INSERT INTO act_cards (id, thread_id, fork, state, card_json) VALUES (?, ?, ?, ?, ?)
      `)
        .run(card.id, card.threadId, fork, card.state, JSON.stringify(card));
      emit({ type: "card.raised", card });
      return { raised: true as const, card };
    });
  }

  async decide({
    threadId,
    cardId,
    decision,
    confirmation,
  }: CardDecision): Promise<CardDecisionResult> {
    const executor = this.write((emit) => {
      const row = this.row(cardId);
      const card = row && readCard(row);
      if (!row || !card || card.threadId !== threadId || !this.journal.hasThread(threadId))
        return { reason: "Unknown card in this thread." };
      if (
        row.intent_json !== null ||
        (card.state !== "pending" && !(card.state === "waiting" && decision === "decline"))
      )
        return { reason: "This card is no longer pending." };
      if (decision === "decline") {
        if (!this.expire(card, emit))
          this.save({ ...card, state: "declined", outcome: undefined }, emit);
        return {};
      }
      if (card.tier === "consequential" && confirmation !== card.target.label)
        return { reason: "Type the card's target name to approve." };
      const execute = this.executors.get(card.tool);
      if (!execute) return { reason: "This card's executor is unavailable." };
      const phase = phaseReservation(this.db, card.target.repo, this.phasesEnabled);
      if (phase) return { reason: `Rollout ${phase.commit.slice(0, 7)} holds this fork.` };
      if (this.held(row.fork).length !== 1)
        return { reason: "Another card still holds this fork." };
      this.db
        .prepare(`
        UPDATE act_cards SET approval_order = (SELECT COALESCE(MAX(approval_order), 0) + 1 FROM act_cards)
        WHERE id = ?
      `)
        .run(card.id);
      return {
        execute,
        approved: this.save({ ...card, state: "approved", approvedAt: Date.now() }, emit),
      };
    });
    if (executor.reason) return { threadId, cardId, decided: false, reason: executor.reason };
    const { execute, approved } = executor;
    if (execute && approved) await this.execute(approved, execute);
    const card = this.get(cardId);
    if (!card) throw new Error("The decided card could not be read.");
    return { threadId, cardId, decided: true, card };
  }

  async wakeWaiting(signal: AbortSignal): Promise<void> {
    for (const { id } of this.waitingRows()) {
      if (signal.aborted) return;
      const card = this.write((emit) => {
        const current = this.get(id);
        if (
          current?.state === "waiting" &&
          !this.running.has(id) &&
          !this.expire(current, emit) &&
          !phaseReservation(this.db, current.target.repo, this.phasesEnabled)
        )
          return current;
      });
      const execute = card && this.executors.get(card.tool);
      if (card && execute) await this.execute(card, execute);
    }
  }

  stopWaiting(): void {
    this.waitingStopped = true;
    clearTimeout(this.waitTimer);
  }

  private waitingRows(): Row[] {
    return this.db
      .prepare(`${rows} WHERE c.state = 'waiting' AND i.card_id IS NULL ORDER BY c.approval_order`)
      .all() as Row[];
  }

  private expire(card: Card, emit: Emit): boolean {
    if (card.state !== "waiting" || Date.now() < (card.approvedAt ?? 0) + WAIT_MS) return false;
    this.save(
      { ...card, state: "invalidated", outcome: { reason: "Expired after waiting 2 hours." } },
      emit,
    );
    return true;
  }

  private scheduleExpiry(retry = false): void {
    if (this.waitingStopped) return;
    clearTimeout(this.waitTimer);
    let delay = EXPIRY_RETRY_MS;
    if (!retry) {
      const deadlines = this.waitingRows().flatMap((row) => {
        const card = readCard(row);
        return card ? [(card.approvedAt ?? 0) + WAIT_MS] : [];
      });
      if (deadlines.length === 0) return;
      delay = Math.max(0, Math.min(...deadlines) - Date.now());
    }
    this.waitTimer = setTimeout(() => {
      try {
        this.write((emit) => {
          for (const row of this.waitingRows()) {
            const card = readCard(row);
            if (card) this.expire(card, emit);
          }
        });
        this.scheduleExpiry();
      } catch {
        console.error("Could not expire waiting cards.");
        this.scheduleExpiry(true);
      }
    }, delay);
    this.waitTimer.unref();
  }

  private wait(id: string, reason: string): Card {
    const result = this.write((emit) => {
      const { row, card } = this.requireCard(id);
      if (row.intent_json !== null || (card.state !== "approved" && card.state !== "waiting"))
        return card;
      const waiting = { ...card, state: "waiting" as const };
      if (this.expire(waiting, emit)) return this.requireCard(id).card;
      return this.save({ ...waiting, outcome: { reason } }, emit);
    });
    this.scheduleExpiry();
    return result;
  }

  private async execute(card: Card, execute: CardExecutor): Promise<void> {
    this.running.add(card.id);
    try {
      await this.run(card, execute);
    } finally {
      this.running.delete(card.id);
    }
  }

  private async run(card: Card, execute: CardExecutor): Promise<void> {
    const id = card.id;
    let failed = false;
    try {
      await execute(card, {
        record: (input, chargeLane = true) => this.recordIntent(id, input, chargeLane),
        executing: () => this.executing(id),
        attachReceipt: (receipt) => this.attachReceipt(id, receipt),
        bindingFailed: (reason) => this.bindingFailed(id, reason),
        wait: (reason) => this.wait(id, reason),
        hasEarlierWait: () =>
          !!this.db
            .prepare(`
            SELECT 1 FROM act_cards WHERE state = 'waiting'
              AND approval_order < (SELECT approval_order FROM act_cards WHERE id = ?)
            LIMIT 1
          `)
            .get(id),
        markUnknown: (outcome) => this.markUnknown(id, outcome),
        close: (result, receipt) => this.close(id, result, receipt),
      });
    } catch {
      failed = true;
    }
    const row = this.row(id);
    if (row?.state === "approved" && row.intent_json === null)
      this.bindingFailed(id, "Executor stopped before sending.");
    else if (row?.state === "approved" || (failed && row?.state === "executing"))
      this.markUnknown(id, { reason: "Executor stopped while sending." });
  }

  private recordIntent(id: string, input: IntentInput, chargeLane: boolean): CardIntent {
    const recorded = this.write((emit) => {
      const { row, card } = this.requireCard(id);
      if (this.expire(card, emit)) return;
      if (phaseReservation(this.db, card.target.repo, this.phasesEnabled))
        throw new Error("A rollout phase holds this fork.");
      if (
        !this.journal.hasThread(card.threadId) ||
        (card.state !== "approved" && card.state !== "waiting") ||
        row.intent_json !== null ||
        this.held(row.fork).length !== 1
      )
        throw new Error("This approval cannot commit an intent.");
      const intent = CardIntentSchema.parse({
        ...input,
        cardId: id,
        tool: card.tool,
        intentAt: Date.now(),
      });
      if (intent.receipt) throw new Error("A new intent cannot contain a receipt.");
      this.requireUnredacted(intent);
      this.db
        .prepare("INSERT INTO act_intents (card_id, intent_json, charged) VALUES (?, ?, ?)")
        .run(id, JSON.stringify(intent), chargeLane ? 1 : 0);
      if (card.state === "waiting")
        this.save({ ...card, state: "approved", outcome: undefined }, emit);
      return intent;
    });
    if (!recorded) throw new Error("This approval expired before sending.");
    return recorded;
  }

  private executing(id: string): Card {
    return this.write((emit) => {
      const { card, intent } = this.requireIntent(id, ["approved"]);
      if (!this.journal.hasThread(card.threadId)) throw new Error("Thread no longer exists.");
      return this.save({ ...card, bindings: intent.bindings, state: "executing" }, emit);
    });
  }

  private attachReceipt(id: string, receipt: IntentReceipt): CardIntent {
    return this.write((emit) => {
      const { card, intent } = this.requireIntent(id, ["executing", "unknown"]);
      if (intent.receipt) throw new Error("An intent already has a receipt.");
      const next = { ...intent, receipt: IntentReceiptSchema.parse(this.redactJson(receipt)) };
      this.db
        .prepare("UPDATE act_intents SET intent_json = ? WHERE card_id = ?")
        .run(JSON.stringify(next), id);
      if (next.receipt.runUrl && !card.outcome?.runUrl)
        this.save({ ...card, outcome: { ...card.outcome, runUrl: next.receipt.runUrl } }, emit);
      return next;
    });
  }

  private bindingFailed(id: string, reason: string): Card {
    return this.write((emit) => {
      const { row, card } = this.requireCard(id);
      if ((card.state !== "approved" && card.state !== "waiting") || row.intent_json !== null)
        throw new Error("This approval cannot fail a binding.");
      if (this.expire(card, emit)) return this.requireCard(id).card;
      return this.save({ ...card, state: "binding failed", outcome: { reason } }, emit);
    });
  }

  markUnknown(id: string, outcome: CardOutcome): Card {
    return this.write((emit) => {
      const { card, intent } = this.requireIntent(
        id,
        ["approved", "executing", "unknown"],
        "lookup",
      );
      return this.save(
        {
          ...card,
          state: "unknown",
          outcome: { runUrl: intent.receipt?.runUrl, ...card.outcome, ...outcome },
        },
        emit,
      );
    });
  }

  close(id: string, { state, outcome }: Result, receipt?: IntentReceipt): Card {
    let newlyApplied = false;
    const closed = this.write((emit) => {
      const { row, card, intent } = this.requireIntent(id, ["executing", "unknown"], "lookup");
      if (
        (state !== "applied" && state !== "not applied") ||
        (state === "applied" && !!outcome.runUrl === !!outcome.mergeSha) ||
        (row.closed_as !== null && row.closed_as !== state)
      )
        throw new Error("An intent needs a conclusive result.");
      if (receipt) {
        if (intent.receipt) throw new Error("An intent already has a receipt.");
        const safe = IntentReceiptSchema.parse(this.redactJson(receipt));
        this.db
          .prepare("UPDATE act_intents SET intent_json = ? WHERE card_id = ?")
          .run(JSON.stringify({ ...intent, receipt: safe }), id);
      }
      this.db
        .prepare(`
        UPDATE act_intents SET closed_as = ?, charged = CASE WHEN ? = 'not applied' THEN 0 ELSE charged END
        WHERE card_id = ?
      `)
        .run(state, state, id);
      newlyApplied = state === "applied" && row.closed_as === null;
      return this.save({ ...card, state, outcome }, emit);
    });
    if (newlyApplied) this.applied?.(closed);
    return closed;
  }

  updateWorkflowResult(id: string, workflowResult: string): Card {
    return this.write((emit) => {
      const { row, card } = this.requireCard(id);
      if (
        card.state !== "applied" ||
        row.closed_as !== "applied" ||
        !card.outcome?.runUrl ||
        !readIntent(row, card)
      )
        throw new Error("There is no identified run for this card.");
      return this.save({ ...card, outcome: { ...card.outcome, workflowResult } }, emit);
    });
  }

  listIntents() {
    const records = this.db.prepare(`${rows} WHERE i.card_id IS NOT NULL`).all() as Row[];
    return records.flatMap((row) => {
      const card = readCard(row);
      const intent = card && readIntent(row, card);
      return card && intent
        ? [{ card, intent, closedAs: row.closed_as, charged: row.charged === 1 }]
        : [];
    });
  }

  laneCharges(): string[] {
    return this.db
      .prepare(`
      SELECT DISTINCT c.fork FROM act_intents i JOIN act_cards c ON c.id = i.card_id
      WHERE i.charged = 1 ORDER BY c.fork
    `)
      .all()
      .map(({ fork }) => String(fork));
  }

  /** Call after a committed sweep accounts for the write identified by this URL or SHA. */
  releaseLane(id: string, identity: string): boolean {
    return this.write(() => {
      const { row, card } = this.requireCard(id);
      if (
        row.closed_as !== "applied" ||
        card.state !== "applied" ||
        (card.outcome?.runUrl ?? card.outcome?.mergeSha) !== identity ||
        !readIntent(row, card)
      )
        return false;
      return (
        this.db
          .prepare("UPDATE act_intents SET charged = 0 WHERE card_id = ? AND charged = 1")
          .run(id).changes === 1
      );
    });
  }

  /** Called inside the transaction that removes the thread's journal. */
  deleteThread(threadId: string): void {
    if (!this.db.isTransaction) throw new Error("Thread deletion needs a transaction.");
    const cards = this.db
      .prepare(`${rows}
      WHERE c.thread_id = ? AND c.state IN ('pending', 'approved', 'waiting') AND i.card_id IS NULL
    `)
      .all(threadId) as Row[];
    for (const row of cards) {
      const card = readCard(row);
      if (card) this.save({ ...card, state: "invalidated", outcome: undefined });
    }
  }

  private recover(): void {
    this.write((emit) => {
      for (const row of this.db.prepare(rows).all() as Row[]) {
        const card = readCard(row);
        const intent = card && readIntent(row, card);
        if (!card || (row.intent_json !== null && !intent)) {
          const journaled =
            !card && this.journal.hasThread(row.thread_id)
              ? this.journal
                  .read(row.thread_id)
                  .cards.find(
                    (entry) => entry.id === row.id && forkKey(entry.target.repo) === row.fork,
                  )
              : undefined;
          this.save(
            {
              ...(card ??
                CardSchema.safeParse(journaled).data ?? {
                  id: row.id,
                  threadId: row.thread_id,
                  tool: "Unknown tool",
                  tier: "change",
                  target: { repo: row.fork, label: row.fork },
                  args: null,
                  bindings: [],
                }),
              state: "unknown",
              outcome: {
                reason: row.closed_as !== null ? "record unreadable" : "record inconsistent",
              },
            },
            emit,
          );
        } else if (
          (row.closed_as !== null && row.closed_as !== card.state && card.state !== "unknown") ||
          (intent &&
            row.closed_as === null &&
            !["approved", "executing", "unknown"].includes(card.state)) ||
          (!intent && ["executing", "applied", "not applied"].includes(card.state))
        ) {
          this.save(
            { ...card, state: "unknown", outcome: { reason: "record inconsistent" } },
            emit,
          );
        } else if (intent && row.closed_as === null && card.state !== "unknown") {
          this.save(
            {
              ...card,
              state: "unknown",
              outcome: { reason: "stopped while sending", runUrl: intent.receipt?.runUrl },
            },
            emit,
          );
        } else if (card.state === "waiting") {
          this.expire(card, emit);
        } else if (card.state === "approved") {
          this.save(
            { ...card, state: "binding failed", outcome: { reason: "stopped before sending" } },
            emit,
          );
        }
      }
    });
  }

  private requireCard(id: string): { row: Row; card: Card } {
    const row = this.row(id);
    const card = row && readCard(row);
    if (!row || !card) throw new Error("Card could not be read.");
    return { row, card };
  }

  private requireIntent(
    id: string,
    states: readonly Card["state"][],
    phase: "send" | "lookup" = "send",
  ) {
    const { row, card } = this.requireCard(id);
    const intent = readIntent(row, card);
    const canReadClosed = phase === "lookup" && card.state === "unknown";
    if (!intent || !states.includes(card.state) || (row.closed_as !== null && !canReadClosed))
      throw new Error("This card has no usable intent for that transition.");
    return { row, card, intent };
  }

  private redactJson(value: object) {
    return this.redact(JSON.parse(JSON.stringify(value)));
  }

  private requireUnredacted(value: object): void {
    if (JSON.stringify(value) !== JSON.stringify(this.redactJson(value)))
      throw new Error("Card data contains credentials.");
  }

  private save(card: Card, emit?: Emit): Card {
    const safe = CardSchema.parse({
      ...card,
      ...(card.outcome ? { outcome: CardOutcomeSchema.parse(this.redactJson(card.outcome)) } : {}),
    });
    const json = JSON.stringify(safe);
    if (
      this.db
        .prepare(`
      UPDATE act_cards SET state = ?, card_json = ? WHERE id = ? AND (card_json <> ? OR state <> ?)
    `)
        .run(safe.state, json, safe.id, json, safe.state).changes > 0
    )
      emit?.({ type: "card.state", card: safe });
    return safe;
  }

  private write<T>(action: (emit: Emit) => T): T {
    let changed = false;
    const result = this.journal.transactCards((emit) =>
      action((entry) => {
        emit(entry);
        changed ||= this.journal.hasThread(entry.card.threadId);
      }),
    );
    if (changed) {
      try {
        this.changed?.();
      } catch {
        console.error("Could not publish updated thread summaries.");
      }
    }
    return result;
  }
}
