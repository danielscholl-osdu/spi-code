// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";

const url = z.url({ protocol: /^https$/, hostname: /^github\.com$/ });
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const at = z.iso.datetime();
const count = z.int().nonnegative();
const repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/);

export const RolloutBarStateSchema = z.enum([
  "not-read",
  "unsent",
  "checking",
  "to-approve",
  "different",
  "approved",
  "merging",
  "done",
  "failed",
  "stuck",
  "blocked",
  "taken-out",
  "waiting",
]);
export type RolloutBarState = z.infer<typeof RolloutBarStateSchema>;

/** What a press does. `open` only opens a link; every other verb sends. */
export const RolloutVerbSchema = z.enum(["approve", "send", "merge", "rerun", "open"]);
export type RolloutVerb = z.infer<typeof RolloutVerbSchema>;

/** What a press was drawn from. The window echoes it untouched; a changed one is refused. */
export const RolloutBindingSchema = z.strictObject({
  head: sha.optional(),
  run: z.strictObject({ id: z.int().positive(), attempt: z.int().positive() }).optional(),
});
export type RolloutBinding = z.infer<typeof RolloutBindingSchema>;

export const RolloutPressSchema = z.strictObject({
  verb: RolloutVerbSchema,
  on: RolloutBindingSchema.optional(),
  /** The whole button, as core words it: "Re-run after indexer". */
  label: z.string(),
  /** The page's order, slot, slow turn or nightly window stops it now. */
  off: z.boolean().optional(),
  url: url.optional(),
});
export type RolloutPress = z.infer<typeof RolloutPressSchema>;

export const RolloutFactSchema = z.strictObject({
  label: z.string(),
  text: z.string(),
  tone: z.enum(["bad", "link", "pill"]).optional(),
  url: url.optional(),
});

export const RolloutBarSchema = z.strictObject({
  repo,
  service: z.string(),
  state: RolloutBarStateSchema,
  /** The state as the count and the hover say it. */
  word: z.string(),
  slow: z.boolean().optional(),
  /** How far a running step has got, 0 to 1, from its usual time. */
  progress: z.number().min(0).max(1).optional(),
  pr: z.strictObject({ number: z.int().positive(), url, head: sha }).optional(),
  change: z.strictObject({ files: count, added: count, removed: count, url }).optional(),
  facts: z.array(RolloutFactSchema),
  /** Quiet links at the end of the facts: Log, Actions. */
  links: z.array(z.strictObject({ label: z.string(), url })).optional(),
  /** The failed run Ask Copilot opens a thread on. */
  run: z.strictObject({ id: z.int().positive(), url }).optional(),
  press: RolloutPressSchema.optional(),
});
export type RolloutBar = z.infer<typeof RolloutBarSchema>;

export const RolloutActivitySchema = z.strictObject({
  at,
  kind: z.enum(["Sent", "Ready", "Approved", "Merged", "Done", "Failed"]),
  services: z.array(z.string()).min(1),
  /** The GitHub login, or "nightly". CI's own lines have none. */
  by: z.string().optional(),
});
export type RolloutActivity = z.infer<typeof RolloutActivitySchema>;

export const RolloutAutoSchema = z.strictObject({
  on: z.boolean(),
  /** Two reds in a row: on, and sending nothing until it is pressed or a later run passes. */
  stopped: z.boolean().optional(),
});

export const RolloutPageSchema = z.strictObject({
  target: z.strictObject({ sha, short: z.string(), url }),
  readAt: at.optional(),
  headline: z.strictObject({
    text: z.string(),
    icon: z.enum([
      "reading",
      "failed",
      "clock",
      "approve",
      "warning",
      "running",
      "merge",
      "send",
      "ready",
      "done",
    ]),
    tone: z.enum(["work", "error", "warning", "accent", "success"]),
  }),
  done: count,
  total: count,
  /** Rollout order. The page draws them in this order and never moves one. */
  bars: z.array(RolloutBarSchema),
  /** Services the headline names, selected until a person chooses another. */
  selected: z.array(z.string()),
  /** The group one slide approves; absent when nothing can be approved now. */
  approve: z.strictObject({ label: z.string(), services: z.array(z.string()).min(1) }).optional(),
  /** Offered with nothing selected. */
  next: z.strictObject({ service: z.string(), press: RolloutPressSchema }).optional(),
  /** True only before the first send: the page offers Start Auto beside `next`. */
  ready: z.boolean().optional(),
  auto: RolloutAutoSchema,
  /** A press waiting out Undo. */
  undo: z.strictObject({ label: z.string(), until: at }).optional(),
  /** Reviews being posted: "Approving 3 of 22". */
  approving: z.strictObject({ done: count, total: count }).optional(),
  time: z.strictObject({
    start: at.optional(),
    finish: at.optional(),
    /** `after`: a person is still needed. `exact`: only machine work is left. `done`: it happened. */
    kind: z.enum(["after", "exact", "done"]).optional(),
  }),
  /** Newest first, already merged into lines. */
  activity: z.array(RolloutActivitySchema),
  /** Whether presses can be sent. False draws the page read only. */
  sends: z.boolean(),
});
export type RolloutPage = z.infer<typeof RolloutPageSchema>;

/** Window to host. The host checks each against a fresh read and core's next move. */
export const RolloutPageCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("approve"),
    target: sha,
    /** Exactly the pull requests on screen when the slide began. */
    pulls: z.array(z.strictObject({ repo, number: z.int().positive(), head: sha })).min(1),
  }),
  z.strictObject({
    type: z.enum(["send", "merge", "rerun"]),
    target: sha,
    repo,
    on: RolloutBindingSchema.optional(),
  }),
  z.strictObject({ type: z.literal("auto"), target: sha, on: z.boolean() }),
  z.strictObject({ type: z.literal("undo") }),
]);
export type RolloutPageCommand = z.infer<typeof RolloutPageCommandSchema>;
