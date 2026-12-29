// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import {
  CardDecisionResultSchema,
  CardDecisionSchema,
  CardSchema,
  PhaseActionSchema,
  PhaseDecisionSchema,
  PhaseHoldSchema,
  PhaseLookupSchema,
  PhaseOperatorSchema,
  PhaseReadResultSchema,
  PhaseReplySchema,
} from "./cards.js";
import { PhaseRowsSchema, ThreadRolloutsSchema } from "./rollout-board.js";
import { RolloutProgressSchema } from "./watch/briefing.js";
import { PROTOCOL_VERSION } from "./watch/messages.js";

export * from "./rollout-board.js";
export * from "./thread-place.js";
export * from "./thread-steps.js";

const id = z.string().min(1);
const sequence = z.int().nonnegative();
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const threadId = z.object({ threadId: id });
const landingTarget = z.enum(["fork-main", "fork-integration", "upstream"]);
const landingRequest = z.discriminatedUnion("target", [
  z.strictObject({ target: z.literal("asking") }),
  z.strictObject({ target: landingTarget }),
  z.strictObject({
    target: z.literal("request"),
    forge: z.enum(["github", "gitlab"]),
    repository: id,
    requestNumber: z.int().positive(),
    branch: id,
    head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
  }),
]);
const landing = z.discriminatedUnion("target", [
  z.strictObject({ target: z.literal("asking") }),
  z.strictObject({
    target: landingTarget,
    branch: id,
    baseRef: id,
    worktree: id,
    head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
  }),
  z.strictObject({
    target: z.literal("request"),
    branch: id,
    baseRef: id,
    worktree: id,
    head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
    forge: z.enum(["github", "gitlab"]),
    repository: id,
    requestNumber: z.int().positive(),
    sourceBranch: id,
  }),
]);
const threadRequest = z.strictObject({
  forge: z.enum(["github", "gitlab"]),
  repository: id,
  requestNumber: z.int().positive(),
  url: z.url({ protocol: /^https$/ }),
});
const accessMode = z.enum(["supervised", "auto-accept-edits"]);
export type AccessMode = z.infer<typeof accessMode>;
/** `subject`: the id of the row or popover the thread started from, which it then owns. */
const identity = {
  scope: id,
  title: z.string().optional(),
  subject: id.optional(),
  /** The thread this one continues, whose finding its first message carries. */
  parent: id.optional(),
  startedOn: z.literal("upstream").optional(),
  /** What the operator chose for the thread's edits; absent leaves it to where the thread works. */
  accessMode: accessMode.optional(),
};
const definition = z.strictObject({
  ...identity,
  /** The template commit whose rollout this thread follows: one thread per commit. */
  rollout: sha.optional(),
  landsIn: landing.optional(),
  request: threadRequest.optional(),
  pushedHead: sha.optional(),
});
/** What the host tells desktop main to notify, sent once after its line is in the thread. */
export const RolloutNoticeSchema = z.strictObject({
  type: z.literal("rollout-notice"),
  id,
  /** Absent for a notice of the Rollout page. */
  threadId: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,128}$/u)
    .optional(),
  title: id,
  body: id,
  /** Shown with the page in front too, for what the page has no place to say. */
  always: z.literal(true).optional(),
});
export type RolloutNotice = z.infer<typeof RolloutNoticeSchema>;
export const ReasoningEffortSchema = z.enum(["none", "low", "medium", "high", "xhigh", "max"]);
export const ThreadNoteKindSchema = z.enum(["progress", "stop", "done", "receipt"]);
const message = z.strictObject({
  prompt: z.string().trim().min(1),
  attachments: z.array(z.strictObject({ name: id, content: z.string() })).optional(),
  model: id.optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
});
const outcome = z.enum(["completed", "failed", "stopped", "cancelled"]);
const interruption = z.enum(["restart", "shutdown", "host-interrupted"]);
const deliveryMode = z.enum(["steer", "next"]);
const TITLE_MAX = 200;
const threadTitle = z.string().trim().min(1).max(TITLE_MAX);
/** An older journal can hold a title that redaction lengthened past the request's limit. */
const recordedTitle = z
  .string()
  .trim()
  .min(1)
  .overwrite((title) => title.slice(0, TITLE_MAX).trimEnd());
/** A sub-agent Copilot ran inside a thread, as its last journal entry left it. */
export const ThreadAgentSchema = z.strictObject({
  id,
  name: z.string().trim().min(1),
  state: z.enum(["running", "waiting", "done", "failed"]),
  /** What Copilot asked it to do. */
  brief: z.string().optional(),
  /** Its last line, or why it failed. */
  note: z.string().optional(),
  model: id.optional(),
  steps: z.array(z.string().trim().min(1)).optional(),
  answer: z.string().optional(),
  startedAt: sequence,
  endedAt: sequence.optional(),
});
export type ThreadAgent = z.infer<typeof ThreadAgentSchema>;
const cancellation = interruption.or(z.enum(["operator", "turn-ended", "refused-tool"]));
const unknown = z.literal("not known");
const summaryFields = {
  id,
  thread: definition,
  status: z.enum(["Waiting on you", "Working", "Open", "Settled", "Can't be read"]),
  sequence,
  updatedAt: sequence,
  settledAt: sequence.nullable(),
  /** Settled by the operator; left out for a thread settled by inactivity or not settled. */
  markedDone: z.literal(true).optional(),
};
const currentSummary = z.strictObject({
  ...summaryFields,
  activeAt: sequence,
  lastOutcome: outcome.optional(),
  unread: z.boolean(),
  /** The code was not copied, so its answers come from the sweep alone. */
  codeNotCopied: z.literal(true).optional(),
  /** How many of its agents run. */
  agents: z.int().positive().optional(),
});
const legacySummary = z
  .strictObject({
    ...summaryFields,
    done: z.boolean(),
  })
  .transform(
    ({ done, ...thread }): z.infer<typeof currentSummary> => ({
      ...thread,
      activeAt: thread.updatedAt,
      ...(done ? { lastOutcome: "completed" as const } : {}),
      unread: done,
    }),
  );
const summary = z.union([currentSummary, legacySummary]);

const event = { threadId: id, sequence: z.int().positive(), at: sequence };
const turn = { ...event, turnId: id };
export const ThreadEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...event, type: z.literal("thread.created"), thread: definition }),
  z.strictObject({
    ...event,
    type: z.literal("thread.settled"),
    reason: z.enum(["operator", "inactivity"]),
    settledAt: sequence,
    held: z.boolean().optional(),
  }),
  z.strictObject({
    ...event,
    type: z.literal("thread.pushed"),
    head: sha,
    request: threadRequest.optional(),
    branch: id.optional(),
    /** Where the branch went: the fork's origin, or the operator's own GitLab fork. */
    remote: z.enum(["origin", "operator-fork"]).optional(),
    /** This push opened the request; absent when it only updated one. */
    opened: z.literal(true).optional(),
  }),
  z.strictObject({ ...event, type: z.literal("thread.renamed"), title: recordedTitle }),
  z.strictObject({ ...event, type: z.literal("thread.access-changed"), accessMode }),
  z.strictObject({ ...event, type: z.literal("thread.discarded"), branch: id }),
  z.strictObject({ ...event, type: z.literal("agent.state"), agent: ThreadAgentSchema }),
  z.strictObject({
    ...event,
    type: z.literal("thread.unsettled"),
    reason: z.literal("operator"),
    restore: z.literal(true).optional(),
  }),
  z.strictObject({ ...event, type: z.literal("thread.seen"), seenSequence: sequence }),
  z.strictObject({
    ...event,
    type: z.literal("thread.sandbox"),
    message: z.string(),
    report: z.literal("confined").optional(),
  }),
  z.strictObject({
    ...event,
    type: z.literal("thread.note"),
    kind: ThreadNoteKindSchema,
    text: z.string().trim().min(1),
  }),
  z.strictObject({
    ...event,
    type: z.literal("thread.landed"),
    landsIn: landing,
    request: threadRequest.optional(),
  }),
  z.strictObject({ ...event, type: z.literal("thread.deleted") }),
  z.strictObject({ ...event, type: z.literal("card.raised"), card: CardSchema }),
  z.strictObject({ ...event, type: z.literal("card.state"), card: CardSchema }),
  z.strictObject({
    ...event,
    type: z.literal("phase.changed"),
    phaseId: id,
    action: PhaseActionSchema,
    by: id,
  }),
  z.strictObject({
    ...event,
    type: z.literal("message.sent"),
    messageId: id,
    message,
    steer: z.literal(true).optional(),
  }),
  z.strictObject({
    ...event,
    type: z.literal("message.cancelled"),
    messageId: id,
    reason: interruption.or(z.literal("operator")),
  }),
  z.strictObject({ ...turn, type: z.literal("message.steered"), messageId: id }),
  z.strictObject({ ...turn, type: z.literal("turn.model"), model: id }),
  z.strictObject({
    ...turn,
    type: z.literal("turn.started"),
    messageId: id,
    host: z.literal(true).optional(),
  }),
  z.strictObject({
    ...turn,
    type: z.literal("workspace.started"),
    operation: z.enum(["clone", "fetch"]),
  }),
  z.strictObject({
    ...turn,
    type: z.literal("workspace.finished"),
    /** Why the code could not be copied; the turn answers without a folder. */
    failure: id.optional(),
  }),
  z.strictObject({ ...turn, type: z.literal("assistant.thinking") }),
  z.strictObject({ ...turn, type: z.literal("assistant.delta"), text: z.string() }),
  z.strictObject({
    ...turn,
    type: z.literal("tool.started"),
    callId: id,
    name: z.string(),
    kind: z.enum(["command", "tool"]),
    arguments: z.json(),
  }),
  z.strictObject({
    ...turn,
    type: z.literal("tool.finished"),
    callId: id,
    outcome: z.enum(["completed", "failed"]),
    /** The sandbox refused a failed call, so it reached nothing. */
    blocked: z.literal("sandbox").optional(),
    result: z.json(),
    resultBytes: sequence,
    durationMs: sequence,
  }),
  z.strictObject({
    ...turn,
    type: z.literal("tool.cancelled"),
    callId: id,
    reason: cancellation,
    durationMs: sequence,
    processState: unknown.optional(),
    effectState: unknown.optional(),
  }),
  z.strictObject({
    ...turn,
    type: z.literal("approval.requested"),
    approvalId: id,
    kind: z.string(),
    detail: z.string(),
    path: id.optional(),
    diff: z.string().optional(),
    reason: z.string().optional(),
    asked: z.boolean().optional(),
  }),
  z.strictObject({
    ...turn,
    type: z.literal("approval.resolved"),
    approvalId: id,
    approved: z.boolean(),
    reason: z.string().optional(),
  }),
  z.strictObject({
    ...turn,
    type: z.literal("approval.cancelled"),
    approvalId: id,
    reason: cancellation,
  }),
  z.strictObject({
    ...turn,
    type: z.literal("turn.finished"),
    outcome,
    reason: cancellation.optional(),
    failure: z.string().max(500).optional(),
    partialTextSeen: unknown.optional(),
    cardSummaryThrough: sequence.optional(),
  }),
]);

export type ThreadWireEvent = z.infer<typeof ThreadEventSchema>;

const count = z.int().nonnegative().nullable();
const pathOwner = z.enum(["fork", "upstream"]);
const changes = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("asking") }),
  z.strictObject({
    state: z.literal("read"),
    head: sha,
    ahead: z.int().nonnegative(),
    uncommitted: z.boolean(),
    files: z.array(
      z.strictObject({
        path: id,
        added: count,
        removed: count,
        untracked: z.boolean(),
        /** The base holds it and the host could not compare the two. */
        unread: z.literal(true).optional(),
        owner: pathOwner.optional(),
      }),
    ),
  }),
  z.strictObject({ state: z.literal("not read"), reason: id }),
]);
const diff = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("read"), patch: z.string(), truncated: z.boolean() }),
  z.strictObject({ state: z.literal("not read"), reason: id }),
]);
const githubConfirmation = z.strictObject({
  kind: z.enum(["request", "branch"]),
  value: id,
});
const publication = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("asking") }),
  z.strictObject({
    state: z.literal("ready"),
    remote: id,
    branch: id,
    base: id.optional(),
    opens: z.enum(["pull-request", "merge-request", "none"]),
    observedHead: sha.nullable().optional(),
    request: threadRequest.optional(),
    githubConfirmation: githubConfirmation.optional(),
    /** The repository the request opens in, as its forge names it. */
    repository: id.optional(),
    /** The operator's GitLab fork the branch goes to; absent when it goes to origin. */
    pushRepository: id.optional(),
    /** The first `.github/` path the push changes. */
    guardedPath: id.optional(),
    /** The remote branch went back to an older commit of what the thread pushed. */
    movedBack: z.literal(true).optional(),
    /** `request` is open into this base, not the thread's, so nothing may be pushed. */
    elsewhere: z.strictObject({ base: id, reason: id }).optional(),
  }),
  z.strictObject({
    state: z.literal("unavailable"),
    reason: id,
    url: z.url({ protocol: /^https$/ }).optional(),
    /** The branch the request would merge into, when it was read. */
    base: id.optional(),
    /** The remote no longer holds the branch the thread pushed. */
    gone: z.literal(true).optional(),
  }),
  z.strictObject({ state: z.literal("not read"), reason: id }),
]);
const publicationOutcome = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("pushed"), head: sha, request: threadRequest.optional() }),
  z.strictObject({
    outcome: z.literal("published"),
    head: sha,
    request: threadRequest,
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    reason: id,
    /** `moved`: the remote branch is not where it was last read. `confirm`: a value must be typed. */
    code: z.enum(["moved", "confirm"]).optional(),
  }),
  /** `pushed`: the branch reached its remote, and only its request is in doubt. */
  z.strictObject({
    outcome: z.literal("failed"),
    reason: id,
    pushed: z.literal(true).optional(),
  }),
  z.strictObject({ outcome: unknown, reason: id, pushed: z.literal(true).optional() }),
]);
const discarded = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("discarded"), branch: id }),
  z.strictObject({ outcome: z.enum(["refused", "failed"]), reason: id }),
]);

function envelope<
  T extends string,
  K extends "request" | "response" | "event",
  P extends z.ZodType,
>(type: T, kind: K, payload: P) {
  return z.strictObject({
    version: z.literal(PROTOCOL_VERSION),
    id,
    type: z.literal(type),
    kind: z.literal(kind),
    payload,
  });
}

/** A template commit whose rollout the sweep proved, newest first, kept whatever later reads find. */
const rolloutCommit = z.strictObject({
  sha,
  label: z.string(),
  /** When a sweep last proved its progress. */
  provedAt: z.iso.datetime(),
  progress: RolloutProgressSchema,
});

export const ThreadMessageSchema = z.discriminatedUnion("type", [
  envelope("threads.list", "request", z.strictObject({})),
  envelope(
    "threads.result",
    "response",
    z.strictObject({
      threads: z.array(summary),
      rollouts: z.array(rolloutCommit).optional(),
      phases: z.literal(true).optional(),
      phaseRows: PhaseRowsSchema.optional(),
    }),
  ),
  envelope("threads.active-count", "request", z.strictObject({})),
  envelope(
    "threads.active-count.result",
    "response",
    z.strictObject({ count: z.int().nonnegative() }),
  ),
  envelope(
    "thread.start",
    "request",
    z.strictObject({ ...identity, landsIn: landingRequest.optional() }),
  ),
  envelope(
    "thread.started",
    "response",
    threadId.extend({ landsIn: landing, thread: summary, notice: id.optional() }).strict(),
  ),
  envelope("thread.rollout", "request", z.strictObject({ sha })),
  envelope("thread.rollout.result", "response", threadId.extend({ thread: summary }).strict()),
  /** Every proved rollout commit whose sha starts with the prefix, however old. */
  envelope(
    "thread.rollout.search",
    "request",
    z.strictObject({ prefix: z.string().regex(/^[0-9a-f]{4,64}$/u) }),
  ),
  envelope(
    "thread.rollout.search.result",
    "response",
    z.strictObject({ rollouts: z.array(rolloutCommit) }),
  ),
  envelope("thread.land", "request", threadId.extend({ landsIn: landingRequest }).strict()),
  envelope("thread.landed", "response", threadId.extend({ landsIn: landing }).strict()),
  envelope("thread.delete", "request", threadId.strict()),
  envelope(
    "thread.deleted",
    "response",
    threadId
      .extend({
        deleted: z.boolean(),
        worktree: z.enum(["removed", "kept"]).optional(),
        reason: id.optional(),
      })
      .strict(),
  ),
  envelope(
    "thread.send",
    "request",
    threadId.extend({ message, mode: deliveryMode.optional() }).strict(),
  ),
  envelope("thread.cancel-message", "request", threadId.extend({ messageId: id }).strict()),
  envelope(
    "thread.message-cancelled",
    "response",
    threadId.extend({ messageId: id, cancelled: z.boolean() }).strict(),
  ),
  envelope("thread.rename", "request", threadId.extend({ title: threadTitle }).strict()),
  envelope("thread.renamed", "response", threadId.extend({ title: id }).strict()),
  envelope("thread.access", "request", threadId.extend({ accessMode }).strict()),
  envelope("thread.access-changed", "response", threadId.extend({ accessMode }).strict()),
  envelope("thread.discard", "request", threadId.strict()),
  envelope("thread.discarded", "response", threadId.extend({ discarded }).strict()),
  envelope("thread.sent", "response", threadId.extend({ outcome }).strict()),
  envelope("thread.card.decide", "request", CardDecisionSchema),
  envelope("thread.card.decided", "response", CardDecisionResultSchema),
  envelope("thread.phase.deliver", "request", threadId.strict()),
  envelope("thread.phase.merge", "request", threadId.strict()),
  envelope("thread.phase.decide", "request", PhaseDecisionSchema),
  envelope("thread.phase.decline", "request", PhaseOperatorSchema),
  envelope("thread.phase.pause", "request", PhaseOperatorSchema),
  envelope("thread.phase.resume", "request", PhaseOperatorSchema),
  envelope("thread.phase.hold", "request", PhaseHoldSchema),
  envelope("thread.phase.keep-waiting", "request", PhaseHoldSchema),
  envelope("thread.phase.read-again", "request", PhaseHoldSchema),
  envelope("thread.phase.finish-first", "request", PhaseHoldSchema),
  envelope("thread.phase.end", "request", PhaseOperatorSchema),
  envelope("thread.phase.supersede", "request", PhaseOperatorSchema),
  envelope("thread.phase.read", "request", PhaseLookupSchema),
  envelope("thread.phase.read-result", "response", PhaseReadResultSchema),
  envelope("thread.phase.changed", "response", PhaseReplySchema),
  envelope(
    "thread.approval",
    "request",
    threadId.extend({ turnId: id, approvalId: id, approved: z.boolean() }).strict(),
  ),
  envelope(
    "thread.approval.result",
    "response",
    threadId.extend({ approvalId: id, decided: z.boolean() }).strict(),
  ),
  envelope("thread.changes", "request", threadId.strict()),
  envelope("thread.changes.result", "response", threadId.extend({ changes }).strict()),
  envelope("thread.diff", "request", threadId.extend({ path: id }).strict()),
  envelope("thread.diff.result", "response", threadId.extend({ path: id, diff }).strict()),
  envelope("thread.publication", "request", threadId.strict()),
  envelope("thread.publication.result", "response", threadId.extend({ publication }).strict()),
  envelope(
    "thread.publish",
    "request",
    threadId
      .extend({
        head: sha,
        observedHead: sha.nullable(),
        githubConfirmation: z.string().max(256).optional(),
        /** The request the pressed button updates; absent when it updates none. */
        updates: z.int().positive().optional(),
        /** The request's title, and the message of the commit that holds any uncommitted work. */
        title: z.string().trim().min(1).max(256).optional(),
      })
      .strict(),
  ),
  envelope(
    "thread.published",
    "response",
    threadId.extend({ publication: publicationOutcome }).strict(),
  ),
  envelope("thread.stop", "request", threadId.strict()),
  envelope(
    "thread.stopped",
    "response",
    /** The operator's messages that Copilot had not read, oldest first, cancelled with the turn. */
    threadId
      .extend({ cancelled: z.array(z.strictObject({ messageId: id, prompt: z.string() })) })
      .strict(),
  ),
  envelope("thread.settle", "request", threadId.strict()),
  envelope("thread.settled", "response", threadId.strict()),
  envelope(
    "thread.unsettle",
    "request",
    threadId.extend({ restore: z.literal(true).optional() }).strict(),
  ),
  envelope("thread.unsettled", "response", threadId.strict()),
  envelope(
    "thread.seen",
    "request",
    threadId.extend({ sequence, opened: z.literal(true).optional() }).strict(),
  ),
  envelope("thread.seen.result", "response", threadId.strict()),
  envelope("thread.chip", "request", z.strictObject({ id })),
  envelope(
    "thread.chip.result",
    "response",
    z.discriminatedUnion("ok", [
      z.strictObject({
        ok: z.literal(true),
        id,
        sweptAt: id,
        trimmed: z.boolean(),
        bytes: sequence,
        attachment: z.strictObject({ name: id, content: z.string() }),
      }),
      z.strictObject({ ok: z.literal(false), id, reason: id }),
    ]),
  ),
  envelope("thread.subscribe", "request", threadId.extend({ fromSequence: sequence }).strict()),
  envelope(
    "thread.events",
    "event",
    threadId.extend({ events: z.array(ThreadEventSchema) }).strict(),
  ),
  envelope("thread.rollouts", "event", ThreadRolloutsSchema),
]);

export const ModelCatalogSchema = z.strictObject({
  models: z.array(
    z.strictObject({
      id,
      name: id,
      multiplier: z.union([z.number().nonnegative(), unknown]).optional(),
      reasoning: z
        .strictObject({
          supported: z.union([z.boolean(), unknown]),
          levels: z.union([z.array(id), unknown]),
          defaultLevel: z.union([id, unknown]),
        })
        .optional(),
      policy: z
        .strictObject({
          state: z.enum(["enabled", "disabled", "unconfigured", "not known"]),
          reason: z.union([id, unknown]),
        })
        .optional(),
    }),
  ),
  account: z.union([z.strictObject({ login: id }), unknown]).optional(),
  usage: z
    .union([
      z.strictObject({
        used: z.union([z.number().nonnegative(), unknown]),
        entitlement: z.union([z.number().nonnegative(), z.literal("unlimited"), unknown]),
        resetAt: z.union([z.iso.datetime({ offset: true }), unknown]),
      }),
      unknown,
    ])
    .optional(),
});
export type ModelCatalogResult = z.infer<typeof ModelCatalogSchema>;
