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
