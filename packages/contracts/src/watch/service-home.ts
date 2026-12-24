// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { LinkSchema } from "./briefing.js";
import { ObservedAtSchema } from "./evidence.js";
import { ServiceHomeDoorIdSchema, ServiceHomeStationIdSchema } from "./fleet.js";

const PullSchema = z.strictObject({ number: z.int().positive(), url: z.string() });
const StationSchema = z.strictObject({
  id: ServiceHomeStationIdSchema,
  state: z.enum([
    "stopped",
    "waiting-on-person",
    "in-progress",
    "waiting-on-clock",
    "unread",
    "ready",
    "green",
  ]),
  word: z.string(),
  line: z.string().optional(),
  pr: PullSchema.optional(),
  lastMerge: PullSchema.extend({ at: ObservedAtSchema }).optional(),
  nextAt: ObservedAtSchema.optional(),
  inTransit: z.boolean().optional(),
  row: z.string().optional(),
  notRead: z.literal(true).optional(),
});
const DoorSchema = z.strictObject({
  id: ServiceHomeDoorIdSchema,
  count: z.int().nonnegative().nullable(),
  prs: z.array(PullSchema),
  red: z.int().nonnegative().optional(),
  row: z.string().optional(),
});
const OverviewRowSchema = z.strictObject({
  id: z.string(),
  section: z.enum(["blocked", "waiting", "shared", "can-wait"]),
  headline: z.string(),
  cause: z.string(),
  effect: z.string().optional(),
  steps: z.array(z.string()),
  links: z.array(LinkSchema),
  since: ObservedAtSchema.optional(),
  /** Since, as the duration Today shows for the same row. */
  age: z.string().optional(),
  /** What a Can wait PR needs before it can merge. */
  gate: z.string().optional(),
  /** A failed run's or check's path to its step, a short reason, and a red Main's verdict word. */
  failure: z
    .strictObject({
      path: z.string(),
      reason: z.string().optional(),
      verdict: z.string().optional(),
    })
    .optional(),
  /** The failed attempt's failed jobs, for the opened row. */
  jobs: z.string().optional(),
  /** The proof a row folded into this one carries. */
  evidence: z.string().optional(),
  /** The next move as one sentence. */
  next: z.string().optional(),
  /** A re-run of the failed attempt is queued or running. */
  rerunning: z.literal(true).optional(),
});
const MarkSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("count"),
    count: z.int().positive(),
    tone: z.enum(["error", "warning"]),
  }),
  z.strictObject({ kind: z.enum(["check", "unread"]) }),
]);

export const ServiceHomeSchema = z.strictObject({
  repo: z.string(),
  released: z.string().optional(),
  next: z.string().optional(),
  bump: z.enum(["patch", "minor", "major"]).optional(),
  releasePr: PullSchema.extend({
    age: z.string().optional(),
    title: z.string().optional(),
  }).optional(),
  template: z.enum(["current", "behind", "unknown"]),
  /** The osdu-spi commit the fork's template marker names, and how far it is behind the rollout's target. */
  templateAt: z
    .strictObject({ sha: z.string(), behind: z.int().nonnegative(), target: z.string().optional() })
    .optional(),
  stations: z.array(StationSchema),
  doors: z.array(DoorSchema),
  openPrTotal: z.int().nonnegative().optional(),
  overview: z.array(OverviewRowSchema),
  mark: MarkSchema,
  /** What Today's Forks tab sorts the fork by, where it is not the mark: its own rows, then its reads. */
  forks: z.enum(["count", "check", "unread"]).optional(),
});

export type ServiceHome = z.infer<typeof ServiceHomeSchema>;
export type ServiceHomeStation = z.infer<typeof StationSchema>;
export type ServiceHomeDoor = z.infer<typeof DoorSchema>;
export type ServiceHomeRow = z.infer<typeof OverviewRowSchema>;
