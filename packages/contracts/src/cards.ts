// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";

const id = z.string().min(1);
const https = z.url({ protocol: /^https$/ });
const commitSha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const repository = z.string().regex(/^[\w.-]+\/[\w.-]+$/u);
export const CardStateSchema = z.enum([
  "pending",
  "approved",
  "waiting",
  "binding failed",
  "executing",
  "applied",
  "not applied",
  "unknown",
  "declined",
  "invalidated",
]);
export const CardOutcomeSchema = z.strictObject({
  runUrl: https.optional(),
  mergeSha: commitSha.optional(),
  mergedAt: z.iso.datetime().optional(),
  merge: z
    .strictObject({
      source: z.enum(["receipt", "observed", "outside"]),
      mergedBy: z.strictObject({ id: z.int().positive(), login: id }),
    })
    .optional(),
  reason: id.optional(),
  lookup: z.json().optional(),
  workflowResult: id.optional(),
});
const bindings = z.array(z.strictObject({ name: id, value: z.json() }));
export const CardSchema = z.strictObject({
  id,
  threadId: id,
  tool: id,
  tier: z.enum(["change", "consequential"]),
  target: z.strictObject({
    repo: repository,
    label: id,
  }),
  args: z.json(),
  bindings,
  state: CardStateSchema,
  approvedAt: z.int().nonnegative().optional(),
  outcome: CardOutcomeSchema.optional(),
});
export const IntentReceiptSchema = z.strictObject({
  exitCode: z.int().nullable(),
  sendEndedAt: z.int().nonnegative().optional(),
  runUrl: https.optional(),
  output: z.string().optional(),
});
export const CardIntentSchema = z.strictObject({
  cardId: id,
  tool: id,
  argv: z.array(z.string()).min(1),
  bindings,
  accountId: id,
  intentAt: z.int().nonnegative(),
  mergePr: z
    .strictObject({
      repo: repository.refine((repo) =>
        repo.split("/").every((part) => part !== "." && part !== ".."),
      ),
      number: z.int().positive(),
      headSha: commitSha,
      baseSha: commitSha,
    })
    .optional(),
  receipt: IntentReceiptSchema.optional(),
});
export const CardDecisionSchema = z.strictObject({
  threadId: id,
  cardId: id,
  decision: z.enum(["approve", "decline"]),
  confirmation: z.string().optional(),
});
export const CardDecisionResultSchema = z.discriminatedUnion("decided", [
  z.strictObject({ threadId: id, cardId: id, decided: z.literal(true), card: CardSchema }),
  z.strictObject({ threadId: id, cardId: id, decided: z.literal(false), reason: id }),
]);

export type Card = z.infer<typeof CardSchema>;
export type CardOutcome = z.infer<typeof CardOutcomeSchema>;
export type CardIntent = z.infer<typeof CardIntentSchema>;
export type IntentReceipt = z.infer<typeof IntentReceiptSchema>;
export type CardDecision = z.infer<typeof CardDecisionSchema>;
export type CardDecisionResult = z.infer<typeof CardDecisionResultSchema>;

const phaseCommit = z.strictObject({ sha: commitSha, at: z.iso.datetime(), label: id });
const phaseTarget = z.strictObject({
  repo: repository.refine((repo) => repo.split("/").every((part) => part !== "." && part !== "..")),
  service: id,
});
const phaseLeftOut = phaseTarget.extend({ reason: id, cardId: id.optional() });
const phaseCard = { id, threadId: id, commit: phaseCommit };
const phaseStart = { ...phaseCard, leftOut: z.array(phaseLeftOut) };

export const PhaseStartCardSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...phaseStart,
    kind: z.literal("deliver"),
    targets: z.array(phaseTarget).min(1),
  }),
  z.strictObject({
    ...phaseStart,
    kind: z.literal("merge"),
    targets: z.array(phaseTarget.extend({ number: z.int().positive(), headSha: commitSha })).min(1),
    confirmation: z.string().regex(/^merge [1-9]\d*$/u),
  }),
]);

const phaseStop = { ...phaseTarget.shape, id, at: z.iso.datetime(), url: https.optional() };
export const PhaseStopSchema = z.discriminatedUnion("code", [
  z.strictObject({ ...phaseStop, code: z.literal("main-failed"), run: z.int().positive() }),
  z.strictObject({
    ...phaseStop,
    code: z.literal("pr-failed"),
    run: z.int().positive(),
    number: z.int().positive(),
    headSha: commitSha,
  }),
  z.strictObject({
    ...phaseStop,
    code: z.literal("step-limit"),
    step: z.enum(["sync", "checks", "main", "read", "binding"]),
    fact: id.optional(),
    number: z.int().positive().optional(),
  }),
  z.strictObject({ ...phaseStop, code: z.literal("send-unknown") }),
  z.strictObject({ ...phaseStop, code: z.literal("local-refusal"), reason: id }),
]);

export const PhaseCardSchema = z.union([
  PhaseStartCardSchema,
  z.strictObject({
    ...phaseCard,
    kind: z.literal("stop"),
    phaseId: id,
    stop: PhaseStopSchema,
    failedJob: id.optional(),
    failedStep: id.optional(),
    failureReason: id.optional(),
    phaseKind: z.enum(["deliver", "merge"]).optional(),
    ways: z.array(z.enum(["hold", "end", "keep-waiting", "read-again"])),
    rerunUrl: https.optional(),
    revertUrl: https.optional(),
  }),
  z.strictObject({
    ...phaseCard,
    kind: z.literal("newer-commit"),
    phaseId: id,
    newer: phaseCommit,
    ways: z.array(z.enum(["move-to", "finish-first", "end"])),
  }),
]);

export const PhaseIntentSchema = CardIntentSchema.omit({ cardId: true }).extend({
  tool: z.enum(["sync_template", "merge_pr"]),
  templateMain: commitSha,
});
export const PhaseActionSchema = z.enum([
  "raised",
  "approved",
  "declined",
  "invalidated",
  "pause",
  "resume",
  "hold",
  "keep-waiting",
  "read-again",
  "finish-first",
  "end",
  "supersede",
  "finished",
  "done",
]);
export const PhaseReadSchema = z.strictObject({ threadId: id, phaseId: id });
export const PhaseOperatorSchema = PhaseReadSchema.extend({
  confirmation: z.literal(""),
  stopId: id.optional(),
});
export const PhaseHoldSchema = PhaseOperatorSchema.extend({ stopId: id });
export const PhaseDecisionSchema = PhaseOperatorSchema.extend({
  confirmation: z.string(),
  revision: id.optional(),
});
export const PhaseLookupSchema = z.strictObject({ threadId: id, phaseId: id.optional() });
export const PhaseReplySchema = z.strictObject({
  threadId: id,
  phaseId: id,
  card: PhaseCardSchema.optional(),
  openedThreadId: id.optional(),
});

const notRead = z.literal("not-read");
const countOrUnread = z.union([z.int().nonnegative(), notRead]);
export const RaisedPhaseCardSchema = z.strictObject({
  card: PhaseCardSchema,
  stop: z
    .strictObject({
      waiting: countOrUnread,
      others: countOrUnread,
      after: z.union([z.array(id), notRead]),
    })
    .optional(),
  openPrs: countOrUnread.optional(),
});
export const PhaseRetirementSchema = z.union([
  z.strictObject({ code: z.literal("held"), forks: z.array(id) }),
  z.strictObject({ code: z.literal("other-commit"), marker: id }),
  z.strictObject({ code: z.literal("new-head"), headSha: id }),
  z.strictObject({
    code: z.enum([
      "closed",
      "merged",
      "on-commit",
      "already-open",
      "current",
      "nothing-to-take",
      "mirror",
    ]),
  }),
]);
const phaseEdge = z.strictObject({ service: id, after: z.array(id).min(1) });
/** What a start card says from the live plan: worked out by the host, never by the window. */
export const PhaseWordsSchema = z.strictObject({
  order: z.union([
    notRead,
    z.strictObject({
      deploys: z.boolean(),
      first: id.optional(),
      cap: z.int().positive().nullable(),
      after: z.array(phaseEdge),
      outside: z.array(phaseEdge),
    }),
  ]),
  now: z.union([z.int().nonnegative(), notRead]),
  wait: z.union([z.int().nonnegative(), notRead]),
  sync: z.union([
    notRead,
    z.literal("none"),
    z.strictObject({ at: z.iso.datetime(), quietFrom: z.iso.datetime() }),
  ]),
  leftOut: z.array(z.strictObject({ service: id, reason: id })),
  ci: z.enum(["none", "some"]).optional(),
  revision: id,
});
export const PhaseReadResultSchema = PhaseReadSchema.extend({
  phase: z.strictObject({
    card: PhaseStartCardSchema,
    state: z.enum([
      "not-approved",
      "active",
      "paused",
      "finished",
      "ended",
      "superseded",
      "done",
      "void",
    ]),
    authorization: z.strictObject({ by: id, at: z.int().nonnegative() }).optional(),
    targets: z.array(
      phaseTarget.extend({
        state: z.enum(["pending", "sending", "sent", "applied", "unknown", "failed", "left-out"]),
        reason: z.union([id, PhaseRetirementSchema]).optional(),
        url: https.optional(),
      }),
    ),
    held: z.array(z.strictObject({ service: id, stopId: id })),
    stops: z.array(PhaseStopSchema),
    supersededBy: commitSha.optional(),
  }),
  words: PhaseWordsSchema.optional(),
  raised: RaisedPhaseCardSchema.optional(),
});

export type PhaseStartCard = z.infer<typeof PhaseStartCardSchema>;
export type PhaseCard = z.infer<typeof PhaseCardSchema>;
export type PhaseWords = z.infer<typeof PhaseWordsSchema>;
export type PhaseReadResult = z.infer<typeof PhaseReadResultSchema>;
export type PhaseIntent = z.infer<typeof PhaseIntentSchema>;
export type PhaseDecision = z.infer<typeof PhaseDecisionSchema>;
export type PhaseOperatorInput =
  | z.infer<typeof PhaseOperatorSchema>
  | z.infer<typeof PhaseHoldSchema>;
