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
        /** The words that lead the status in green: approved, or who approved it. */
        lead: z.string().optional(),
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

export const PhaseChipSchema = z.enum([
  "Not started",
  "Delivering",
  "Reviews",
  "Merging",
  "Paused",
  "Held",
  "Done",
  "Ended",
  "Superseded",
]);
export type PhaseChip = z.infer<typeof PhaseChipSchema>;
export const PhaseButtonSchema = z.enum(["deliver", "merge", "review", "pause", "resume", "end"]);
export type PhaseButton = z.infer<typeof PhaseButtonSchema>;
const nextSync = z.union([z.literal("none"), z.literal("not read"), z.iso.datetime()]);

/** A rollout thread's phase as the host projects it from its plan, its store and GitHub. */
export const RolloutPhaseViewSchema = z.strictObject({
  commit: sha,
  phaseId: z.string().min(1).optional(),
  chip: PhaseChipSchema,
  /** The rollout has closed: its chip, count and end line stay as stored, and only its rows go on. */
  closed: z.literal(true).optional(),
  count: z.union([
    z.literal("not read"),
    /** The phase closed before closing counts were kept. */
    z.literal("not recorded"),
    z.strictObject({
      green: count,
      taking: count,
      notRead: count,
      noRun: count.optional(),
      /** When GitHub was read for a closed rollout's count. */
      at: z.iso.datetime().optional(),
    }),
  ]),
  read: z.strictObject({
    at: z.iso.datetime().optional(),
    each: z.enum(["minute", "5 min"]).optional(),
  }),
  sidebar: z.string(),
  /** A phase in this thread is not closed, so the thread cannot be settled. */
  open: z.boolean().optional(),
  status: z
    .strictObject({
      word: z.string(),
      working: z.boolean(),
      text: z.string(),
      sync: z.iso.datetime().optional(),
      buttons: z.array(PhaseButtonSchema),
      review: url.optional(),
    })
    .optional(),
  plan: z
    .strictObject({
      change: z.string(),
      takes: z.string(),
      deploys: z.string(),
      order: z.string(),
      sync: nextSync.optional(),
    })
    .optional(),
  /** What GitHub shows on a fork's row beyond the board's words, and the proved diff it shares. */
  rows: z.record(
    z.string(),
    z.strictObject({
      status: z.string().optional(),
      lead: z.string().optional(),
      note: z.string().optional(),
      group: z.string().optional(),
      same: z.string().optional(),
      run: url.optional(),
      sent: z.literal(true).optional(),
      /** The pull request a sent merge took, shown until a read covers it. */
      pr: z.strictObject({ number: z.int().positive(), url }).optional(),
    }),
  ),
  end: z.strictObject({ words: z.string(), supersededBy: sha.optional() }).optional(),
});
export type RolloutPhaseView = z.infer<typeof RolloutPhaseViewSchema>;

/** A rollout thread's sidebar words, and whether anything was sent for the Template tab's commit. */
export const PhaseRowsSchema = z.strictObject({
  threads: z.record(z.string(), z.strictObject({ chip: PhaseChipSchema, words: z.string() })),
  commit: z
    .strictObject({ sha, sent: z.boolean(), started: z.boolean(), rolledOut: z.boolean() })
    .optional(),
});
export type PhaseRows = z.infer<typeof PhaseRowsSchema>;

export const ThreadRolloutsSchema = z.strictObject({
  threadId: z.string().min(1),
  boards: z.array(RolloutBoardSchema.extend({ cardIds: z.array(z.string()) })),
  merge: z.boolean(),
  sync: z.boolean(),
  fork: z.string().optional(),
  phase: RolloutPhaseViewSchema.optional(),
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
