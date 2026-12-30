// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import type {
  EventOf,
  JobDelivery,
  JobNotice,
  JournalEntry,
  ThreadCard,
  ThreadDefinition,
  ThreadEvent,
  ThreadLanding,
  ThreadSummary,
  ThreadTimeline,
  TimelineMessage,
  TimelineTurn,
  TurnEnd,
  TurnOutcome,
} from "./types.js";

/** Takes redacted text: a cut can split a value. Half of a character cut in two goes as well. */
export const cutTitle = (title: string, max = 200) =>
  title.slice(0, max).replace(/[\s\p{Cs}]+$/u, "");

interface JobEntry {
  sequence: number;
  /** Dropped once reported. */
  notice?: JobNotice | undefined;
  /** Only a message sent after this sequence brings the ending to a turn. */
  heldSince?: number | undefined;
  /** A running turn read such a message, so a host turn may bring the ending instead. */
  mayWake?: boolean;
  turnId?: string | undefined;
  reportedAt?: number;
}

export class Timeline {
  readonly messages: TimelineMessage[] = [];
  private readonly turns: TimelineTurn[] = [];
  private title: string | undefined;
  private accessMode: ThreadDefinition["accessMode"];
  private readonly messagesById = new Map<string, TimelineMessage>();
  private readonly recovery: string[] = [];
  private discarded: string | undefined;
  private readonly cards = new Map<string, { card: ThreadCard; sequence: number }>();
  private cardSummaryThrough = 0;
  private landsIn: ThreadLanding = { target: "asking" };
  private request: ThreadDefinition["request"];
  private pushedHead: string | undefined;
  private sequence: number;
  private updatedAt: number;
  private activeAt: number;
  private settledAt: number | null = null;
  private settledBy: EventOf<"thread.settled">["reason"] | null = null;
  private handUnsettled = false;
  private settledFromHold = false;
  private seenSequence: number | null = null;
  private lastUnreadSequence = 0;
  private codeNotCopied = false;
  private readonly runningAgents = new Set<string>();
  private readonly jobs = new Map<string, JobEntry>();
  private readonly sentSequence = new Map<string, number>();
  /** Where the operator stopped the thread; cleared by their next message. */
  private stoppedSince: number | undefined;
  private lastTurnEnd: { sequence: number; outcome: TurnOutcome } | null = null;

  constructor(
    readonly created: EventOf<"thread.created">,
    private readonly redact: (text: string) => string,
    private readonly hasRunningJob?: (id: string) => boolean,
  ) {
    this.title = created.thread.title;
    this.accessMode = created.thread.accessMode;
    this.request = created.thread.request;
    this.pushedHead = created.thread.pushedHead;
    this.sequence = created.sequence;
    this.updatedAt = created.at;
    this.activeAt = created.at;
  }

  get active(): TimelineTurn | undefined {
    const turn = this.turns.at(-1);
    return turn?.outcome === "running" ? turn : undefined;
  }

  summary(): ThreadSummary {
    const title =
      this.title && this.title.length > 200 ? cutTitle(this.redact(this.title)) : this.title;
    const waiting =
      [...this.cards.values()].some(({ card }) => card.state === "pending") ||
      this.active?.approvals.some(({ request, end }) => request.asked !== false && !end);
    const jobRunning = this.hasRunningJob?.(this.created.threadId);
    return {
      id: this.created.threadId,
      thread: {
        ...this.created.thread,
        ...(title === undefined ? {} : { title }),
        ...(this.accessMode === undefined ? {} : { accessMode: this.accessMode }),
        landsIn: this.landsIn,
        ...(this.request === undefined ? {} : { request: this.request }),
        ...(this.pushedHead === undefined ? {} : { pushedHead: this.pushedHead }),
      },
      status: waiting
        ? "Waiting on you"
        : this.active
          ? "Working"
          : jobRunning
            ? "Waiting on a job"
            : this.settledAt === null
              ? "Open"
              : "Settled",
      sequence: this.sequence,
      updatedAt: this.updatedAt,
      activeAt: this.activeAt,
      settledAt: this.settledAt,
      ...(this.settledBy === "operator" ? { markedDone: true } : {}),
      ...(this.lastTurnEnd === null ? {} : { lastOutcome: this.lastTurnEnd.outcome }),
      unread: this.lastUnreadSequence > (this.seenSequence ?? this.created.sequence),
      ...(jobRunning ? { jobRunning: true } : {}),
      ...(this.codeNotCopied ? { codeNotCopied: true } : {}),
      ...(this.runningAgents.size ? { agents: this.runningAgents.size } : {}),
    };
  }

  get heldByOperator(): boolean {
    return this.handUnsettled;
  }

  canSee(sequence: number): boolean {
    return (
      Number.isSafeInteger(sequence) &&
      sequence >= 0 &&
      sequence <= this.sequence &&
      (this.seenSequence === null || sequence > this.seenSequence)
    );
  }

  snapshot(): ThreadTimeline {
    return {
      ...this.summary(),
      ...structuredClone({
        messages: this.messages,
        turns: this.turns,
        cards: [...this.cards.values()].map(({ card }) => card),
      }),
    };
  }

  cardSummary() {
    const cards = [...this.cards.values()]
      .filter(({ sequence }) => sequence > this.cardSummaryThrough)
      .map(({ card: { id, tool, target, state, outcome } }) => ({
        id,
        tool,
        target,
        state,
        outcome,
      }));
    if (!cards.length) return undefined;
    return {
      through: this.sequence,
      attachment: { name: "Approval cards since the last turn", content: JSON.stringify(cards) },
    };
  }

  hasJobNotice(id: string): boolean {
    return this.jobs.has(id);
  }

  get holdsJobNotices(): boolean {
    return this.stoppedSince !== undefined;
  }

  jobDelivery(id: string): JobDelivery | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    if (job.notice) return { delivery: job.turnId === undefined ? "held" : "given" };
    return {
      delivery: "reported",
      ...(job.reportedAt === undefined ? {} : { reportedAt: job.reportedAt }),
    };
  }

  /** The endings the turn for this message is given; without a message, those that start a turn. */
  jobNotices(messageId?: string): JobNotice[] {
    const sent = messageId === undefined ? 0 : (this.sentSequence.get(messageId) ?? 0);
    return [...this.jobs.values()].flatMap(({ notice, turnId, heldSince, mayWake }) =>
      notice &&
      turnId === undefined &&
      (heldSince === undefined || (messageId === undefined ? mayWake : sent > heldSince))
        ? [notice]
        : [],
    );
  }

  private hold(job: JobEntry, sequence: number): void {
    job.heldSince = sequence;
    job.mayWake = false;
  }

  private stopJobNotices(sequence: number): void {
    this.stoppedSince = sequence;
    for (const job of this.jobs.values()) if (job.notice) this.hold(job, sequence);
  }

  instructions(): string {
    const discarded =
      this.discarded &&
      `The operator discarded branch ${this.discarded} with its worktree. The changes it held are gone, and the thread is Asking again.`;
    if (!this.recovery.length) return discarded ?? "";
    return [
      ...(discarded ? [discarded] : []),
      "Thread work cancelled after an interruption. Inspect current state before continuing.",
      ...this.recovery,
    ].join("\n");
  }

  apply(event: Exclude<ThreadEvent, { type: "thread.created" }>): void {
    assert(event.sequence === this.sequence + 1, "Journal sequence has a gap");
    this.sequence = event.sequence;
    if (
      event.type !== "thread.settled" &&
      event.type !== "thread.unsettled" &&
      event.type !== "thread.seen" &&
      event.type !== "thread.renamed" &&
      event.type !== "thread.access-changed" &&
      event.type !== "thread.sandbox" &&
      event.type !== "thread.stopped" &&
      !(event.type === "job.notice" && event.held)
    )
      this.updatedAt = event.at;
    switch (event.type) {
      case "thread.settled":
        assert(!this.active, "A running thread cannot be settled");
        assert(event.settledAt === this.updatedAt, "Settled time must be the last activity");
        this.settledAt = event.settledAt;
        this.settledBy = event.reason;
        this.settledFromHold = event.held ?? false;
        this.handUnsettled = false;
        return;
      case "thread.unsettled":
        this.settledAt = null;
        this.settledBy = null;
        this.handUnsettled = event.restore === true ? this.settledFromHold : true;
        this.settledFromHold = false;
        return;
      case "thread.seen":
        assert(event.seenSequence <= this.sequence - 1, "Seen sequence is ahead of the journal");
        assert(
          this.seenSequence === null || event.seenSequence > this.seenSequence,
          "Seen sequence moved backwards",
        );
        this.seenSequence = event.seenSequence;
        return;
      case "thread.landed":
        this.landsIn = event.landsIn;
        if (event.landsIn.target !== "asking") this.codeNotCopied = false;
        this.request = event.request;
        return;
      case "thread.pushed":
        this.pushedHead = event.head;
        if (event.request || this.landsIn?.target !== "request") this.request = event.request;
        return;
      case "thread.renamed":
        this.title = event.title;
        return;
      case "thread.access-changed":
        this.accessMode = event.accessMode;
        return;
      case "thread.discarded":
        assert(!this.active, "A running thread cannot discard its branch");
        this.discarded = event.branch;
        this.landsIn = { target: "asking" };
        this.request = undefined;
        this.pushedHead = undefined;
        return;
      case "agent.state":
        if (event.agent.state === "running") this.runningAgents.add(event.agent.id);
        else this.runningAgents.delete(event.agent.id);
        return;
      case "thread.deleted":
      case "thread.sandbox":
      case "phase.changed":
        return;
      case "thread.note":
        if (event.kind !== "progress") this.lastUnreadSequence = event.sequence;
        return;
      case "card.raised":
      case "card.state":
        this.cards.set(event.card.id, { card: event.card, sequence: event.sequence });
        return;
      case "thread.stopped":
        this.stopJobNotices(event.sequence);
        return;
      case "job.notice":
        assert(!this.hasJobNotice(event.notice.id), "Job notice is already in the journal");
        this.jobs.set(event.notice.id, {
          sequence: event.sequence,
          notice: event.notice,
          heldSince: event.held ? event.sequence : this.stoppedSince,
        });
        return;
      case "message.sent": {
        this.stoppedSince = undefined;
        this.sentSequence.set(event.messageId, event.sequence);
        this.activeAt = event.at;
        this.settledAt = null;
        this.settledBy = null;
        this.handUnsettled = false;
        this.settledFromHold = false;
        const message: TimelineMessage = {
          id: event.messageId,
          message: event.message,
          status: "queued",
        };
        this.messages.push(message);
        this.messagesById.set(message.id, message);
        return;
      }
      case "message.cancelled":
        this.queuedMessage(event.messageId).status = "cancelled";
        return;
      case "turn.started":
        assert(!this.active, "A thread may run only one turn at a time");
        if (!event.host) this.queuedMessage(event.messageId).status = "started";
        if (event.jobNoticesThrough !== undefined) {
          const through = event.jobNoticesThrough;
          const claimed = [...this.jobs.values()].filter(
            ({ notice, sequence }) => notice && sequence <= through,
          );
          assert(
            !this.holdsJobNotices && claimed.at(-1)?.sequence === through,
            "Turn has no matching job notices",
          );
          for (const job of claimed) job.notice = undefined;
        }
        this.turns.push({
          id: event.turnId,
          messageId: event.messageId,
          outcome: "running",
          text: "",
          tools: [],
          approvals: [],
        });
        return;
    }

    const turn = this.active;
    assert(turn?.id === event.turnId, "Journal event has no matching active turn");
    switch (event.type) {
      case "workspace.finished":
        this.codeNotCopied = event.failure !== undefined;
        break;
      case "workspace.started":
      case "turn.model":
      case "assistant.thinking":
        break;
      case "message.steered": {
        this.queuedMessage(event.messageId).status = "steered";
        const sent = this.sentSequence.get(event.messageId) ?? 0;
        for (const job of this.jobs.values())
          if (job.heldSince !== undefined && sent > job.heldSince) job.mayWake = true;
        break;
      }
      case "job.given": {
        const job = this.jobs.get(event.jobId);
        assert(job?.notice && job.turnId === undefined, "Journal event has no ending to give");
        job.turnId = event.turnId;
        break;
      }
      case "assistant.delta":
        turn.text += event.text;
        break;
      case "tool.started":
        turn.tools.push({ start: event });
        break;
      case "tool.finished":
      case "tool.cancelled": {
        const tool = turn.tools.find(({ start }) => start.callId === event.callId);
        assert(tool && !tool.end, "Journal event has no matching open tool call");
        tool.end = event;
        break;
      }
      case "approval.requested":
        turn.approvals.push({ request: event });
        break;
      case "approval.resolved":
      case "approval.cancelled": {
        const approval = turn.approvals.find(
          ({ request }) => request.approvalId === event.approvalId,
        );
        assert(approval && !approval.end, "Journal event has no matching pending approval");
        approval.end = event;
        break;
      }
      case "turn.finished":
        turn.outcome = event.outcome;
        for (const job of this.jobs.values()) {
          if (job.turnId !== turn.id) continue;
          job.turnId = undefined;
          if (event.outcome === "completed") {
            job.notice = undefined;
            job.reportedAt = event.at;
          } else this.hold(job, event.sequence);
        }
        if (event.outcome === "stopped" && event.reason === "operator")
          this.stopJobNotices(event.sequence);
        this.lastTurnEnd = { sequence: event.sequence, outcome: event.outcome };
        this.lastUnreadSequence = event.sequence;
        this.activeAt = event.at;
        if (event.outcome === "failed" && event.failure !== undefined) turn.failure = event.failure;
        if (event.outcome === "stopped") turn.stopReason = event.reason;
        if (event.partialTextSeen !== undefined) turn.partialTextSeen = event.partialTextSeen;
        if (event.outcome === "completed") {
          this.recovery.length = 0;
          this.discarded = undefined;
          if (event.cardSummaryThrough !== undefined) {
            assert(
              Number.isSafeInteger(event.cardSummaryThrough) &&
                event.cardSummaryThrough >= this.cardSummaryThrough &&
                event.cardSummaryThrough < event.sequence,
              "Card summary is outside the journal",
            );
            this.cardSummaryThrough = event.cardSummaryThrough;
          }
        } else this.reportInterruption(turn);
        break;
      default:
        throw new Error("Unknown journal event");
    }
  }

  private queuedMessage(id: string): TimelineMessage {
    const message = this.messagesById.get(id);
    assert(message?.status === "queued", "Journal event has no matching queued message");
    return message;
  }

  private reportInterruption(turn: TimelineTurn): void {
    const partial = turn.partialTextSeen
      ? " Whether Copilot saw the partial reply is not known."
      : "";
    const outcome =
      turn.stopReason === "refused-tool"
        ? "Copilot stopped after a refused tool call."
        : `${turn.outcome}.`;
    this.recovery.push(`Turn ${turn.id}: ${outcome}${partial}`);
    for (const { start, end } of turn.tools) {
      if (end?.type !== "tool.cancelled") continue;
      this.recovery.push(`Tool call ${start.callId}: cancelled. Effects are not known.`);
    }
    for (const { request, end } of turn.approvals) {
      if (end?.type === "approval.cancelled")
        this.recovery.push(`Approval ${request.approvalId}: cancelled.`);
    }
  }
}

export function finishTurn(
  turn: TimelineTurn,
  end: TurnEnd,
  hasText = Boolean(turn.text),
): JournalEntry[] {
  const events: JournalEntry[] = [];
  const turnId = turn.id;
  const reason = "reason" in end ? end.reason : "turn-ended";
  const at = Date.now();
  for (const tool of turn.tools) {
    if (tool.end) continue;
    events.push({
      type: "tool.cancelled",
      turnId,
      callId: tool.start.callId,
      reason,
      durationMs: Math.max(0, at - tool.start.at),
      ...(tool.start.kind === "command" ? { processState: "not known" } : {}),
      effectState: "not known",
    });
  }
  for (const { request, end } of turn.approvals) {
    if (!end)
      events.push({ type: "approval.cancelled", turnId, approvalId: request.approvalId, reason });
  }
  events.push({
    type: "turn.finished",
    turnId,
    ...end,
    ...(end.outcome !== "completed" && hasText ? { partialTextSeen: "not known" } : {}),
  });
  return events;
}
