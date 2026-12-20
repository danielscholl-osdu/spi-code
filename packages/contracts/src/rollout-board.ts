// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { type Card, CardSchema } from "./cards.js";

const group = z.enum([
  "Ready to merge",
  "Waiting for you",
  "Needs your review on GitHub",
  "Running",
  "Held",
  "Not started",
  "Not read",
  "Merged, verifying",
  "Done",
]);
const url = z.url({ protocol: /^https$/, hostname: /^github\.com$/ });
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const count = z.int().nonnegative();

export const RolloutBoardSchema = z.strictObject({
  target: z.union([sha, z.literal("not read")]),
  readAt: z.iso.datetime().optional(),
  /** Rolling out until every fork is Done; Not read when the rollout itself was not read. */
  state: z.enum(["Rolling out", "Current", "Not read"]).optional(),
  /** Forks whose main carries the target, by a confirmed merge or already. */
  onTarget: count.optional(),
  compare: url.optional(),
  laneRoom: z.union([
    z.literal("not read"),
    z.literal("no lane cap set"),
    z.strictObject({ available: count, cap: count }),
  ]),
  rows: z.array(
    z
      .strictObject({
        service: z.string(),
        repo: z.string(),
        group,
        reason: z.string().optional(),
        card: CardSchema.optional(),
        sync: z
          .strictObject({ url: url.optional(), result: z.string(), synced: z.boolean().optional() })
          .optional(),
        pr: z.strictObject({ number: z.int().positive(), url }),
        checks: z
          .union([z.literal("not read"), z.strictObject({ green: count, total: count })])
          .optional(),
        review: z.string().optional(),
        verify: z.strictObject({ text: z.string(), url: url.optional() }).optional(),
        merged: sha.optional(),
        after: z.array(z.string()).optional(),
        carried: z.string().optional(),
        prEvidence: z.array(z.string()).optional(),
        action: z.enum(["merge", "review", "sync"]).optional(),
        /** The board's words for the row, as Next move says them. */
        status: z.string().optional(),
        lead: z.literal("approved").optional(),
        /** Red rows: a failure on this fork only, or a stop that pauses the rollout. */
        tone: z.enum(["failed", "stopped"]).optional(),
        /** A stop on this fork, carried on every row of it, recovery rows included. */
        stop: z.string().optional(),
        version: z.string().optional(),
        since: z.iso.datetime().optional(),
        opens: z.iso.datetime().optional(),
        /** Who merged it: a card in this app, or someone on GitHub. */
        receipt: z.enum(["card", "outside"]).optional(),
      })
      .partial({ pr: true }),
  ),
});
export type RolloutBoard = z.infer<typeof RolloutBoardSchema>;
export type RolloutBoardRow = RolloutBoard["rows"][number];

export const ThreadRolloutsSchema = z.strictObject({
  threadId: z.string().min(1),
  boards: z.array(RolloutBoardSchema.extend({ cardIds: z.array(z.string()) })),
  merge: z.boolean(),
  sync: z.boolean(),
  fork: z.string().optional(),
});
export type ThreadRollouts = z.infer<typeof ThreadRolloutsSchema>;

export function rolloutCardTarget(card: Card): string | undefined {
  const binding =
    card.tool === "sync_template"
      ? "templateTarget"
      : card.tool === "merge_pr"
        ? "templateCommit"
        : undefined;
  const target = card.bindings.find(({ name }) => name === binding)?.value;
  return sha.safeParse(target).data;
}
