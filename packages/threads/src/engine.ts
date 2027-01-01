// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { jobBrief } from "./job-notices.js";
import { ThreadJournal } from "./journal.js";
import { type JournalOutputRedactor, journalOutputRedactor } from "./redaction.js";
import { cutTitle, finishTurn, Timeline } from "./timeline.js";
import type {
  AccessMode,
  CardEvent,
  DeliveryMode,
  JobDelivery,
  JobNotice,
  JournalEntry,
  RuntimeEvents,
  ThreadDefinition,
  ThreadEngineOptions,
  ThreadEvent,
  ThreadLanding,
  ThreadMessage,
  ThreadPush,
  ThreadSummary,
  ThreadTimeline,
  ThreadTransport,
  TimelineTurn,
  TurnEnd,
  TurnOutcome,
  TurnRequest,
  WorkspacePreparation,
} from "./types.js";

interface PendingMessage {
  id: string;
  message: ThreadMessage;
  steer?: true;
  stopped?: true;
  host?: true;
  resolve(outcome: TurnOutcome): void;
  reject(error: unknown): void;
}

interface RunningTurn {
  turn: TimelineTurn;
  controller: AbortController;
  approvals: Map<string, PendingApproval>;
  assistant: ReturnType<JournalOutputRedactor["assistantText"]>;
  done: Promise<TurnOutcome>;
}

interface PendingApproval {
  decide(approved: boolean): boolean;
  close(): void;
}

interface Subscription {
  deliver(): void;
  deleted(event: Extract<ThreadEvent, { type: "thread.deleted" }>): void;
}

/** A short title from a text's first words. Redact the whole text first: a cut can split a token. */
function firstTitle(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  if (line.length <= 72) return line;
  const cut = line.slice(0, 72);
  return `${cutTitle(cut, Math.max(cut.lastIndexOf(" "), 40))}…`;
}

/** One engine writes a database at a time. The caller owns the SQLite connection. */
export class ThreadEngine<Tool> {
  private readonly journal: ThreadJournal;
  private readonly redactor: JournalOutputRedactor;
  private readonly threads = new Map<string, Timeline>();
  private readonly queues = new Map<string, PendingMessage[]>();
  private readonly running = new Map<string, RunningTurn>();
  private readonly transitions = new Map<string, Promise<unknown>>();
  private readonly subscriptions = new Map<string, Set<Subscription>>();
  private readonly unreadable = new Map<string, ThreadSummary>();
  private closing?: Promise<void>;

  activeTurnCount(): number {
    return this.running.size;
  }

  constructor(
    private readonly db: DatabaseSync,
    private readonly options: ThreadEngineOptions<Tool>,
  ) {
    this.journal = new ThreadJournal(db);
    this.redactor = options.redactor ?? journalOutputRedactor;
    const deleted = new Set<string>();
    for (const id of this.journal.deletedThreads()) {
      deleted.add(id);
      try {
        this.journal.remove(id, () => options.recoverDeletedThread?.(id));
      } catch {
        // Keep a failed conversion out of the replay and try it again when the host opens.
      }
    }
    const setAside = (id: string, sequence: number, at: number) => {
      this.threads.delete(id);
      this.unreadable.set(id, {
        id,
        thread: { scope: "not known" },
        status: "Can't be read",
        sequence,
        updatedAt: at,
        activeAt: at,
        settledAt: null,
        unread: false,
      });
      options.onUnreadableThread?.(id);
    };
    for (const row of this.journal.load()) {
      if (deleted.has(row.id)) continue;
      const unavailable = this.unreadable.get(row.id);
      if (unavailable) {
        this.unreadable.set(row.id, {
          ...unavailable,
          sequence: row.sequence,
          updatedAt: Math.max(unavailable.updatedAt, row.at),
        });
        continue;
      }
      try {
        this.apply(row.decode());
      } catch {
        setAside(row.id, row.sequence, row.at);
      }
    }
    for (const [id, timeline] of this.threads) {
      try {
        this.cancelInterrupted(timeline, "restart");
      } catch {
        const summary = timeline.summary();
        setAside(id, summary.sequence, summary.updatedAt);
      }
    }
    this.autoSettle();
    for (const timeline of this.threads.values()) {
      if (timeline.jobNotices().length) queueMicrotask(() => this.startNext(timeline));
    }
  }

  create(thread: ThreadDefinition): string {
    this.assertOpen();
    const id = randomUUID();
    const { text } = this.redactor;
    const { accessMode } = thread;
    this.record(id, [
      {
        type: "thread.created",
        thread: {
          scope: text(thread.scope),
          ...(thread.title === undefined ? {} : { title: firstTitle(text(thread.title)) }),
          ...(thread.subject === undefined ? {} : { subject: text(thread.subject) }),
          ...(thread.parent === undefined ? {} : { parent: text(thread.parent) }),
          ...(thread.startedOn === undefined ? {} : { startedOn: thread.startedOn }),
          ...(accessMode === "supervised" || accessMode === "auto-accept-edits"
            ? { accessMode }
            : {}),
        },
      },
      ...(accessMode === "ask-except-edits"
        ? [{ type: "thread.access-changed", accessMode } as const]
        : []),
    ]);
    return id;
  }

  list(): ThreadSummary[] {
    return [
      ...[...this.threads.values()].map((timeline) => timeline.summary()),
      ...this.unreadable.values(),
    ].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  read(id: string): ThreadTimeline {
    return this.get(id).snapshot();
  }

  hasThread(id: string): boolean {
    return this.threads.has(id);
  }

  /** Undefined when the thread's journal has no such ending. */
  jobDelivery(id: string, jobId: string): JobDelivery | undefined {
    return this.threads.get(id)?.jobDelivery(jobId);
  }

  /** `held` leaves the ending for the operator's next message instead of starting a turn. */
  postJobNotice(id: string, notice: JobNotice, { held = false } = {}): void {
    const timeline = this.threads.get(id);
    if (this.closing || !timeline || timeline.hasJobNotice(notice.id)) return;
    this.record(id, [this.jobNotice(notice, held)]);
    this.startNext(timeline);
  }

  /** A tool returns the ending to this turn. When the turn is over, it is posted as any other. */
  giveJobNotice(id: string, turnId: string, notice: JobNotice): void {
    const timeline = this.threads.get(id);
    if (this.closing || !timeline) return;
    const running = this.running.get(id);
    if (running?.turn.id !== turnId || running.turn.outcome !== "running") {
      this.postJobNotice(id, notice);
      return;
    }
    const known = timeline.jobDelivery(notice.id);
    if (known && known.delivery !== "held") return;
    this.record(id, [
      ...(known ? [] : [this.jobNotice(notice)]),
      { type: "job.given", turnId, jobId: notice.id },
    ]);
  }

  private jobNotice(notice: JobNotice, held = false): JournalEntry {
    return {
      type: "job.notice",
      notice: {
        ...notice,
        result: this.redactor.value(notice.result),
        ...(notice.reason === undefined ? {} : { reason: this.redactor.text(notice.reason) }),
      },
      ...(held ? { held } : {}),
    };
  }

  transactCards<T>(write: (emit: (event: CardEvent) => void) => T): T {
    this.assertOpen();
    const events: ThreadEvent[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = write((entry) => {
        const id = entry.card.threadId;
        if (this.hasThread(id)) events.push(...this.journal.append(id, [entry]));
      });
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
    for (const event of events) this.apply(event);
    for (const id of new Set(events.map((event) => event.threadId))) this.deliver(id);
    return result;
  }

  eventsSince(id: string, sequence: number): ThreadEvent[] {
    this.get(id);
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error("Invalid thread sequence");
    return this.journal.since(id, sequence);
  }

  /** The first batch is sent even when empty: it brings the subscriber up to date. */
  subscribe(id: string, sequence: number, transport: ThreadTransport): () => void {
    this.assertOpen();
    this.get(id);
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error("Invalid thread sequence");
    const listeners = this.subscriptions.get(id) ?? new Set();
    this.subscriptions.set(id, listeners);
    let cursor = sequence;
    let scheduled = false;
    let caughtUp = false;
    const unsubscribe = () => {
      listeners.delete(subscription);
      if (!listeners.size && this.subscriptions.get(id) === listeners)
        this.subscriptions.delete(id);
    };
    const deliver = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (!listeners.has(subscription)) return;
        try {
          const events = this.journal.since(id, cursor);
          if (events.length === 0 && caughtUp) return;
          caughtUp = true;
          cursor = events.at(-1)?.sequence ?? cursor;
          transport.send(events);
        } catch {
          unsubscribe();
          transport.failed?.();
        }
      });
    };
    const subscription: Subscription = {
      deliver,
      deleted(event) {
        unsubscribe();
        queueMicrotask(() => {
          if (event.sequence <= cursor) return;
          try {
            cursor = event.sequence;
            transport.send([event]);
          } catch {
            // The transport is retired with the deleted thread even when delivery fails.
          }
        });
      },
    };
    listeners.add(subscription);
    deliver();
    return unsubscribe;
  }

  /**
   * Calls `recorded` once the message is in the journal, so a failure can say whether it was. A
   * steer message the running turn never takes starts the next turn.
   */
  async send(
    id: string,
    message: ThreadMessage,
    recorded?: () => void,
    mode: DeliveryMode = "next",
    messageId: string = randomUUID(),
  ): Promise<TurnOutcome> {
    this.assertOpen();
    const timeline = this.get(id);
    if (this.transitions.has(id) && !this.running.has(id))
      throw new Error("Thread is busy with its branch or deleting; try again shortly.");
    if (timeline.active && !this.running.has(id))
      throw new Error("Thread requires journal recovery");
    const input = structuredClone(message);
    const { text } = this.redactor;
    const { prompt, attachments, model, reasoningEffort, fusionTier } = input;
    const wake = this.running.get(id);
    const steer = mode === "steer" && wake?.turn.outcome === "running";
    this.record(
      id,
      [
        {
          type: "message.sent",
          messageId,
          message: {
            prompt: text(prompt),
            ...(attachments === undefined
              ? {}
              : {
                  attachments: attachments.map(({ name, content }) => ({
                    name: text(name),
                    content: text(content),
                  })),
                }),
            ...(model === undefined ? {} : { model: text(model) }),
            ...(reasoningEffort === undefined ? {} : { reasoningEffort: text(reasoningEffort) }),
            ...(fusionTier === undefined ? {} : { fusionTier }),
          },
          ...(steer ? { steer } : {}),
        },
      ],
      recorded,
    );
    return new Promise((resolve, reject) => {
      const queue = this.queues.get(id) ?? [];
      queue.push({
        id: messageId,
        message: input,
        ...(steer ? { steer } : {}),
        resolve,
        reject,
      });
      this.queues.set(id, queue);
      this.startNext(timeline);
    });
  }

  /** Takes back a message no turn has read; false once one has. */
  cancelMessage(id: string, messageId: string): boolean {
    this.assertOpen();
    this.get(id);
    const queue = this.queues.get(id);
    const index = queue?.findIndex((pending) => pending.id === messageId) ?? -1;
    const pending = queue?.[index];
    if (!queue || !pending) return false;
    this.record(id, [{ type: "message.cancelled", messageId, reason: "operator" }]);
    queue.splice(index, 1);
    if (!queue.length) this.queues.delete(id);
    pending.resolve("cancelled");
    return true;
  }

  /** Takes back every message no turn has read, oldest first. */
  cancelQueued(id: string): { messageId: string; prompt: string }[] {
    this.get(id);
    return [...(this.queues.get(id) ?? [])].flatMap(({ id: messageId, message: { prompt } }) =>
      this.cancelMessage(id, messageId) ? [{ messageId, prompt }] : [],
    );
  }

  async stop(id: string): Promise<void> {
    const timeline = this.get(id);
    const running = this.running.get(id);
    if (running?.turn.outcome !== "running" && !timeline.holdsJobNotices)
      this.record(id, [{ type: "thread.stopped" }]);
    if (!running) return;
    const next = this.queues.get(id)?.[0];
    if (running.turn.outcome !== "running" && next) next.stopped = true;
    if (running.turn.outcome === "running") {
      try {
        this.finish(id, running, { outcome: "stopped", reason: "operator" });
      } finally {
        this.abort(running, "operator");
      }
    }
    await running.done;
  }

  settle(id: string): boolean {
    this.assertOpen();
    const timeline = this.get(id);
    const summary = timeline.summary();
    if (summary.jobRunning || summary.status === "Waiting on you" || summary.status === "Working")
      return false;
    if (summary.status !== "Settled")
      this.record(id, [
        {
          type: "thread.settled",
          reason: "operator",
          settledAt: summary.updatedAt,
          held: timeline.heldByOperator,
        },
      ]);
    return true;
  }

  unsettle(id: string, options: { restore?: boolean } = {}): void {
    this.assertOpen();
    const timeline = this.get(id);
    if (timeline.summary().status === "Settled") {
      this.record(id, [
        {
          type: "thread.unsettled",
          reason: "operator",
          ...(options.restore ? { restore: true as const } : {}),
        },
      ]);
    }
  }

  seen(id: string, sequence: number): void {
    this.assertOpen();
    const timeline = this.get(id);
    if (timeline.canSee(sequence))
      this.record(id, [{ type: "thread.seen", seenSequence: sequence }]);
  }

  autoSettle(now = Date.now()): number {
    this.assertOpen();
    let settled = 0;
    for (const [id, timeline] of this.threads) {
      const summary = timeline.summary();
      if (
        summary.status === "Open" &&
        !timeline.heldByOperator &&
        now - summary.updatedAt >= 7 * 24 * 60 * 60 * 1000
      ) {
        this.record(id, [
          {
            type: "thread.settled",
            reason: "inactivity",
            settledAt: summary.updatedAt,
            held: false,
          },
        ]);
        settled++;
      }
    }
    return settled;
  }

  land(id: string, landsIn: ThreadLanding, request?: ThreadDefinition["request"]): void {
    this.assertOpen();
    this.get(id);
    if (this.isRunning(id))
      throw new Error("Wait for the thread to finish before starting its branch.");
    this.record(id, [
      {
        type: "thread.landed",
        landsIn: structuredClone(landsIn),
        ...(request === undefined ? {} : { request: structuredClone(request) }),
      },
    ]);
  }

  /**
   * Starts the thread's branch from inside its own running turn, with no push or discard beside it.
   * `record` refuses once the turn ended.
   */
  async landInTurn<T>(
    id: string,
    turnId: string,
    action: (record: (landsIn: ThreadLanding) => void) => Promise<T>,
  ): Promise<T> {
    const assertRunning = () => {
      this.assertOpen();
      const running = this.running.get(id);
      if (running?.turn.id !== turnId || running.controller.signal.aborted)
        throw new Error("The turn ended before the branch started.");
    };
    assertRunning();
    return this.runTransition(id, () =>
      action((landsIn) => {
        assertRunning();
        this.record(id, [{ type: "thread.landed", landsIn: structuredClone(landsIn) }]);
      }),
    );
  }

  rename(id: string, title: string): string {
    this.assertOpen();
    this.get(id);
    const next = this.title(title);
    if (!next) throw new Error("A thread needs a title.");
    this.record(id, [{ type: "thread.renamed", title: next }]);
    return next;
  }

  /** Redaction can lengthen a title, so the wire's 200 characters are counted after it. */
  private title(title: string): string {
    return cutTitle(this.redactor.text(title).trim());
  }

  /** The operator's choice for the thread's edits; it holds from the next one, in a running turn too. */
  setAccess(id: string, accessMode: AccessMode): void {
    this.assertOpen();
    if (this.get(id).summary().thread.accessMode === accessMode) return;
    this.record(id, [{ type: "thread.access-changed", accessMode }]);
  }

  /** Records that the thread's branch is gone and the thread is Asking again. */
  discard(id: string, branch: string): void {
    this.assertOpen();
    this.get(id);
    if (this.isRunning(id)) throw new Error("Wait for the thread to finish before discarding.");
    if (this.options.hasRunningJob?.(id))
      throw new Error("Wait for the job to finish before discarding.");
    this.record(id, [{ type: "thread.discarded", branch }]);
  }

  publish(id: string, publication: ThreadPush): void {
    this.assertOpen();
    this.get(id);
    if (this.isRunning(id))
      throw new Error("Wait for the thread to finish before publishing its branch.");
    this.recordPush(id, publication);
  }

  async publishInTurn<T>(
    id: string,
    turnId: string,
    action: (record: (publication: ThreadPush) => void) => Promise<T>,
  ): Promise<T> {
    this.assertOpen();
    const running = this.running.get(id);
    if (running?.turn.id !== turnId || running.controller.signal.aborted)
      throw new Error("The turn ended before the branch could publish.");
    return this.runTransition(id, () => action((publication) => this.recordPush(id, publication)));
  }

  private recordPush(id: string, publication: ThreadPush): void {
    this.record(id, [
      {
        type: "thread.pushed",
        ...structuredClone(publication),
      },
    ]);
  }

  isRunning(id: string): boolean {
    return this.running.has(id) || Boolean(this.queues.get(id)?.length);
  }

  async transition<T>(id: string, action: () => Promise<T>): Promise<T> {
    this.assertOpen();
    if (!this.threads.has(id) && !this.unreadable.has(id)) throw new Error("Unknown thread");
    if (this.isRunning(id)) throw new Error("Stop the thread before changing or deleting it.");
    return this.runTransition(id, action);
  }

  private async runTransition<T>(id: string, action: () => Promise<T>): Promise<T> {
    if (this.transitions.has(id)) throw new Error("Thread is busy with another change.");
    const pending = Promise.resolve().then(action);
    this.transitions.set(id, pending);
    try {
      return await pending;
    } finally {
      this.transitions.delete(id);
      const thread = this.threads.get(id);
      if (thread) this.startNext(thread);
    }
  }

  delete(id: string): void;
  delete<T>(id: string, transaction: () => T): T;
  delete<T>(id: string, transaction?: () => T): T | undefined {
    this.assertOpen();
    const summary = this.threads.get(id)?.summary() ?? this.unreadable.get(id);
    if (!summary) throw new Error("Unknown thread");
    if (this.isRunning(id)) throw new Error("Stop the thread before deleting it.");
    if (this.options.hasRunningJob?.(id))
      throw new Error("Wait for the job to finish before deleting.");
    const sequence = summary.sequence + 1;
    const result = this.journal.remove(id, () => transaction?.());
    const event = {
      type: "thread.deleted",
      threadId: id,
      sequence,
      at: Date.now(),
    } as const;
    this.threads.delete(id);
    this.unreadable.delete(id);
    const subscriptions = this.subscriptions.get(id);
    if (subscriptions) {
      for (const subscription of [...subscriptions]) subscription.deleted(event);
      this.subscriptions.delete(id);
    }
    return result;
  }

  decideApproval(id: string, turnId: string, approvalId: string, approved: boolean): boolean {
    if (this.closing) return false;
    const running = this.running.get(id);
    if (running?.turn.id !== turnId || running.controller.signal.aborted) return false;
    return running.approvals.get(approvalId)?.decide(approved) ?? false;
  }

  reportSandbox(id: string, message: string, report?: "confined"): void {
    if (!this.closing && this.threads.has(id))
      this.record(id, [
        {
          type: "thread.sandbox",
          message: this.redactor.text(message),
          ...(report ? { report } : {}),
        },
      ]);
  }

  /** Cancel accepted work, then let the runtime finish aborting before the caller closes SQLite. */
  shutdown(): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      const running = [...this.running.values()];
      try {
        for (const [id, timeline] of this.threads) {
          this.cancelInterrupted(timeline, "shutdown");
          for (const pending of this.queues.get(id) ?? []) pending.resolve("cancelled");
          this.queues.delete(id);
        }
      } catch (error) {
        for (const id of this.queues.keys()) this.rejectQueue(id, error);
        throw error;
      } finally {
        for (const turn of running) this.abort(turn, "shutdown");
        await Promise.allSettled([
          ...running.map(({ done }) => done),
          ...this.transitions.values(),
        ]);
      }
    });
    return this.closing;
  }

  private assertOpen(): void {
    if (this.closing) throw new Error("Thread engine is shutting down");
  }

  private get(id: string): Timeline {
    const timeline = this.threads.get(id);
    if (!timeline) throw new Error("Unknown thread");
    return timeline;
  }

  private apply(event: ThreadEvent): void {
    if (event.type === "thread.created") {
      assert(!this.threads.has(event.threadId), "Thread already exists");
      assert(event.sequence === 1 && typeof event.thread?.scope === "string", "Invalid thread");
      this.threads.set(
        event.threadId,
        new Timeline(event, this.redactor.text, this.options.hasRunningJob),
      );
    } else if (event.type === "thread.deleted") {
      this.get(event.threadId).apply(event);
      this.threads.delete(event.threadId);
    } else this.get(event.threadId).apply(event);
  }

  private record(id: string, entries: JournalEntry[], appended?: () => void): void {
    const events = this.journal.append(id, entries);
    appended?.();
    for (const event of events) this.apply(event);
    this.deliver(id);
  }

  private deliver(id: string): void {
    for (const { deliver } of this.subscriptions.get(id) ?? []) deliver();
  }

  private cancelInterrupted(timeline: Timeline, reason: "restart" | "shutdown"): void {
    const events: JournalEntry[] = timeline.messages
      .filter((message) => message.status === "queued")
      .map(({ id }) => ({ type: "message.cancelled", messageId: id, reason }));
    if (timeline.active) {
      const end = { outcome: "cancelled", reason } as const;
      const running = this.running.get(timeline.created.threadId);
      events.push(
        ...(running ? this.finishEntries(running, end) : finishTurn(timeline.active, end)),
      );
    }
    if (events.length) this.record(timeline.created.threadId, events);
  }

  private startNext(timeline: Timeline): void {
    const { threadId: id } = timeline.created;
    if (
      this.closing ||
      this.running.has(id) ||
      timeline.active ||
      this.transitions.has(id) ||
      this.threads.get(id) !== timeline
    )
      return;
    const queue = this.queues.get(id);
    const pending = queue?.shift();
    if (!queue?.length) this.queues.delete(id);
    const jobs = pending?.stopped ? [] : timeline.jobNotices(pending?.id);
    if (pending) {
      this.startPending(timeline, pending, jobs);
    } else if (jobs.length) {
      const previous = timeline.messages.at(-1)?.message;
      this.startPending(
        timeline,
        {
          id: randomUUID(),
          host: true,
          message: {
            prompt: "Use the completed job results to continue the operator's request.",
            ...(previous?.model === undefined ? {} : { model: previous.model }),
            ...(previous?.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: previous.reasoningEffort }),
            ...(previous?.fusionTier === undefined ? {} : { fusionTier: previous.fusionTier }),
          },
          resolve() {},
          reject() {
            console.error("Could not start a turn for a completed job.");
          },
        },
        jobs,
      );
    }
  }

  private startPending(
    timeline: Timeline,
    pending: PendingMessage,
    jobs: readonly JobNotice[],
  ): void {
    const { threadId: id } = timeline.created;
    const turnId = randomUUID();
    try {
      this.record(id, [
        {
          type: "turn.started",
          turnId,
          messageId: pending.id,
          ...(pending.host ? { host: true } : {}),
        },
        ...jobs.map(({ id: jobId }) => ({ type: "job.given" as const, turnId, jobId })),
      ]);
    } catch (error) {
      this.rejectQueue(id, error);
      pending.reject(error);
      return;
    }
    const turn = timeline.active;
    assert(turn, "Starting a turn requires an active journal entry");
    const done = Promise.resolve().then(async () => {
      const signal = running.controller.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let boundAbort = () => {};
      const promise = new Promise<TurnOutcome>((resolve, reject) => {
        boundAbort = () => {
          timer = setTimeout(() => {
            if (turn.outcome === "running") reject(new Error("Thread requires journal recovery"));
            else resolve(turn.outcome);
          }, 1500);
        };
        if (signal.aborted) boundAbort();
        else signal.addEventListener("abort", boundAbort, { once: true });
      });
      try {
        return await Promise.race([this.run(timeline, pending, running, jobs), promise]);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", boundAbort);
      }
    });
    const running: RunningTurn = {
      turn,
      controller: new AbortController(),
      approvals: new Map(),
      assistant: this.redactor.assistantText(),
      done,
    };
    this.running.set(id, running);
    if (pending.host) this.options.onHostTurnChanged?.();
    if (pending.stopped) this.abort(running, "operator");
    void done.then(
      (outcome) => {
        const current = this.running.get(id) === running;
        if (current) this.running.delete(id);
        pending.resolve(outcome);
        if (current) this.startNext(timeline);
        if (pending.host) this.options.onHostTurnChanged?.();
      },
      (error) => {
        this.releaseApprovals(running);
        if (this.running.get(id) === running) {
          this.running.delete(id);
          this.rejectQueue(id, error);
        }
        pending.reject(error);
        if (pending.host) this.options.onHostTurnChanged?.();
      },
    );
  }

  private rejectQueue(id: string, error: unknown): void {
    for (const pending of this.queues.get(id) ?? []) pending.reject(error);
    this.queues.delete(id);
  }

  private async run(
    timeline: Timeline,
    pending: PendingMessage,
    running: RunningTurn,
    jobs: readonly JobNotice[],
  ): Promise<TurnOutcome> {
    const { threadId } = timeline.created;
    const thread = timeline.summary().thread;
    const signal = running.controller.signal;
    const request: TurnRequest = {
      threadId,
      thread: { ...thread },
      turnId: running.turn.id,
      message: pending.message,
      signal,
    };
    let outcome: TurnEnd = { outcome: "completed" };
    const turnId = running.turn.id;
    const live = () => !this.closing && !signal.aborted && running.turn.outcome === "running";
    let preparing = false;
    const preparation: WorkspacePreparation = {
      started: (operation) => {
        if (!live() || preparing) return;
        preparing = true;
        this.record(threadId, [{ type: "workspace.started", turnId, operation }]);
      },
      finished: (failure) => {
        if (!live() || !preparing) return;
        preparing = false;
        this.record(threadId, [
          {
            type: "workspace.finished",
            turnId,
            ...(failure ? { failure: this.redactor.text(failure) } : {}),
          },
        ]);
      },
    };
    try {
      signal.throwIfAborted();
      const workspace = await this.options.workspace.resolve(request, preparation);
      signal.throwIfAborted();
      const context = await this.options.context.prepare(request);
      signal.throwIfAborted();
      const tools = await this.options.tools.offer(request, workspace);
      signal.throwIfAborted();
      const recovery = timeline.instructions();
      const results = jobs.map((job) => ({
        ...job,
        result: this.options.jobResult?.(threadId, job.id) ?? job.result,
      }));
      const jobResults = results.length ? jobBrief(results) : undefined;
      const instructions = [context.instructions, recovery, jobResults?.instructions]
        .filter(Boolean)
        .join("\n\n");
      const summary = timeline.cardSummary();
      const attachments = [...context.attachments];
      if (summary) attachments.push(summary.attachment);
      if (jobResults) attachments.push(jobResults.attachment);
      const stopped = await this.options.runtime.run(
        { ...request, workspace, context: { attachments, instructions }, tools },
        this.runtimeEvents(threadId, running),
      );
      if (stopped) outcome = stopped;
      else if (summary) outcome = { outcome: "completed", cardSummaryThrough: summary.through };
    } catch (error) {
      const message = error instanceof Error ? error.message : "The turn could not finish.";
      outcome = { outcome: "failed", failure: this.redactor.text(message).slice(0, 500) };
    }
    if (running.turn.outcome !== "running") return running.turn.outcome;
    const end: TurnEnd =
      signal.reason === "operator"
        ? { outcome: "stopped", reason: "operator" }
        : signal.reason === "shutdown"
          ? { outcome: "cancelled", reason: "shutdown" }
          : outcome;
    this.finish(threadId, running, end);
    return end.outcome;
  }

  private finish(id: string, running: RunningTurn, end: TurnEnd): void {
    this.record(id, this.finishEntries(running, end));
    this.releaseApprovals(running);
  }

  private finishEntries({ assistant, turn }: RunningTurn, end: TurnEnd): JournalEntry[] {
    const text = assistant.flush();
    const entries = finishTurn(turn, end, Boolean(text || turn.text));
    if (text) entries.unshift({ type: "assistant.delta", turnId: turn.id, text });
    return entries;
  }

  private releaseApprovals(running: RunningTurn): void {
    for (const approval of running.approvals.values()) approval.close();
    running.approvals.clear();
  }

  private abort(running: RunningTurn, reason: "operator" | "shutdown"): void {
    this.releaseApprovals(running);
    running.controller.abort(reason);
  }

  private runtimeEvents(
    id: string,
    { turn, approvals, assistant, controller }: RunningTurn,
  ): RuntimeEvents {
    const turnId = turn.id;
    const live = () => !this.closing && !controller.signal.aborted && turn.outcome === "running";
    const calls = new Map<string, string>();
    const requestedApprovals = new Set<string>();
    const safeId = (runtimeId: string) =>
      runtimeId && this.redactor.text(runtimeId) === runtimeId ? runtimeId : randomUUID();
    let thinking: boolean | NonNullable<Parameters<RuntimeEvents["thinking"]>[0]> = false;
    let reportedModel: string | undefined;
    const recordAfterAssistant = (entry: JournalEntry) => {
      const text = assistant.flush();
      const entries: JournalEntry[] = text ? [{ type: "assistant.delta", turnId, text }] : [];
      thinking = false;
      this.record(id, [...entries, entry]);
    };
    return {
      thinking: (phase) => {
        const next = phase ?? true;
        if (!live() || thinking === next) return;
        thinking = next;
        this.record(id, [{ type: "assistant.thinking", turnId, ...(phase ? { phase } : {}) }]);
      },
      model: (name) => {
        if (!live() || !name || name === reportedModel) return;
        reportedModel = name;
        this.record(id, [{ type: "turn.model", turnId, model: this.redactor.text(name) }]);
      },
      takeSteering: () => {
        if (!live()) return [];
        const queue = this.queues.get(id) ?? [];
        const steering = queue.filter(({ steer }) => steer);
        if (!steering.length) return [];
        const kept = queue.filter(({ steer }) => !steer);
        const text = assistant.flush();
        thinking = false;
        this.record(id, [
          ...(text ? [{ type: "assistant.delta" as const, turnId, text }] : []),
          ...steering.map(({ id: messageId }) => ({
            type: "message.steered" as const,
            turnId,
            messageId,
          })),
        ]);
        if (kept.length) this.queues.set(id, kept);
        else this.queues.delete(id);
        const { done } = this.running.get(id) ?? {};
        for (const { resolve, reject } of steering) void done?.then(resolve, reject);
        return steering.map(({ message }) => message);
      },
      delta: (delta) => {
        if (!live() || !delta) return;
        thinking = false;
        const text = assistant.push(delta);
        if (text) this.record(id, [{ type: "assistant.delta", turnId, text }]);
      },
      toolStarted: ({ callId: runtimeId, name, kind, arguments: args, verbatim }) => {
        if (!live() || calls.has(runtimeId)) return;
        const candidate = safeId(runtimeId);
        const callId = turn.tools.some(({ start }) => start.callId === candidate)
          ? randomUUID()
          : candidate;
        recordAfterAssistant({
          type: "tool.started",
          turnId,
          callId,
          name: this.redactor.text(name),
          kind,
          arguments: verbatim ? args : this.redactor.value(args),
        });
        calls.set(runtimeId, callId);
      },
      toolFinished: (completion) => {
        if (!live()) return;
        const { outcome, blocked } = completion;
        const callId = calls.get(completion.callId);
        if (callId === undefined) return;
        const call = turn.tools.find(({ start }) => start.callId === callId);
        if (!call || call.end) return;
        const result =
          "resultChunks" in completion
            ? this.redactor.chunks(completion.resultChunks)
            : this.redactor.value(completion.result);
        thinking = false;
        this.record(id, [
          {
            type: "tool.finished",
            turnId,
            callId,
            outcome,
            ...(blocked ? { blocked } : {}),
            result,
            resultBytes: Buffer.byteLength(JSON.stringify(result)),
            durationMs: Math.max(0, Date.now() - call.start.at),
          },
        ]);
      },
      requestApproval: async (
        { approvalId: runtimeId, kind, detail, path, diff, reason, verbatim },
        decision,
        check,
      ) => {
        if (!live() || check?.signal.aborted || requestedApprovals.has(runtimeId)) return false;
        const candidate = safeId(runtimeId);
        const approvalId = turn.approvals.some(({ request }) => request.approvalId === candidate)
          ? randomUUID()
          : candidate;
        const redactedPath = path ? this.redactor.text(path) : undefined;
        const redactedDiff = diff ? this.redactor.text(diff) : undefined;
        const redactionChanged =
          kind === "write" &&
          decision === undefined &&
          (redactedPath !== path || redactedDiff !== diff);
        const refusal =
          kind === "write" && decision === undefined && !diff
            ? "This edit has no diff to show for approval."
            : redactionChanged
              ? "This edit contains text that looks like a secret, so it can't be shown for approval"
              : undefined;
        recordAfterAssistant({
          type: "approval.requested",
          turnId,
          approvalId,
          kind: this.redactor.text(kind),
          detail: verbatim ? detail : this.redactor.text(detail),
          ...(redactedPath ? { path: redactedPath } : {}),
          ...(redactedDiff ? { diff: redactedDiff } : {}),
          ...(reason || refusal ? { reason: this.redactor.text(refusal ?? reason ?? "") } : {}),
          asked: decision === undefined && refusal === undefined,
        });
        requestedApprovals.add(runtimeId);
        if (refusal !== undefined) {
          this.record(id, [{ type: "approval.resolved", turnId, approvalId, approved: false }]);
          return false;
        }
        if (decision !== undefined && (!check || !decision)) {
          this.record(id, [{ type: "approval.resolved", turnId, approvalId, approved: decision }]);
          return decision;
        }
        return new Promise<boolean>((resolve) => {
          let decided = false;
          const finish = (approved: boolean, reason?: string) => {
            if (!live() || approvals.get(approvalId) !== pending) return false;
            approvals.delete(approvalId);
            this.record(id, [
              {
                type: "approval.resolved",
                turnId,
                approvalId,
                approved,
                ...(reason ? { reason: this.redactor.text(reason) } : {}),
              },
            ]);
            close(approved);
            return true;
          };
          const revoke = () =>
            finish(
              false,
              typeof check?.signal.reason === "string"
                ? check.signal.reason
                : "The sandbox proof is unavailable.",
            );
          const close = (approved: boolean) => {
            check?.signal.removeEventListener("abort", revoke);
            resolve(approved);
          };
          const pending: PendingApproval = {
            decide(approved) {
              if (decided) return false;
              decided = true;
              if (!approved || !check) return finish(approved);
              check.onConfirmed(() =>
                decision === true && check.stands?.() === false
                  ? finish(false, "The edit choice changed before this could run.") &&
                    "decide again"
                  : finish(true),
              );
              resolve(true);
              return true;
            },
            close: () => close(false),
          };
          approvals.set(approvalId, pending);
          check?.signal.addEventListener("abort", revoke, { once: true });
          if (decision === true) pending.decide(true);
        });
      },
    };
  }
}
