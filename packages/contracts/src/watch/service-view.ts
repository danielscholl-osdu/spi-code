// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { LinkSchema } from "./briefing.js";
import { IdentifierSchema, ObservedAtSchema } from "./evidence.js";
import { UpstreamCountSchema, UpstreamGapSchema, UpstreamRowSchema } from "./upstream-place.js";

/** A word and the time after it: "in 2h", "4d ago", "1d" or "10:00". */
const PartSchema = z.strictObject({
  text: z.string().optional(),
  at: ObservedAtSchema.optional(),
  as: z.enum(["in", "ago", "age", "clock"]).optional(),
});
export const ServiceCellIdSchema = z.enum([
  "upstream",
  "sync",
  "integration",
  "template",
  "release",
  "dependabot",
  "other",
  "main",
  "environment",
]);
const TargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("row"),
    id: IdentifierSchema,
    /** When the row goes, and the tab the cell opens from then on. */
    until: z.strictObject({ at: ObservedAtSchema, tab: z.literal("upstream") }).optional(),
  }),
  z.strictObject({ kind: z.literal("tab"), id: z.enum(["upstream", "pulls", "runs"]) }),
  z.strictObject({ kind: z.literal("place"), id: z.literal("environment") }),
]);
const CellSchema = z.strictObject({
  id: ServiceCellIdSchema,
  value: z.string(),
  tone: z.enum(["ok", "warn", "bad", "work"]).optional(),
  /** The value is "?". */
  unread: z.literal(true).optional(),
  /** Said after the value but not drawn. */
  spoken: z.string().optional(),
  more: z.string().optional(),
  sub: z.array(PartSchema).optional(),
  /** What its triangle says was not read. */
  gap: z.string().optional(),
  target: TargetSchema.optional(),
});
/** One attempt of a workflow. */
const BarSchema = z.strictObject({
  id: IdentifierSchema,
  state: z.enum(["passed", "failed", "running", "other"]),
  result: z.string(),
  at: ObservedAtSchema.optional(),
  attempt: z.int().positive(),
  /** main, a branch or the pull request. */
  on: z.string(),
  url: z.string(),
});
const RowSchema = UpstreamRowSchema.omit({ detail: true, where: true, what: true }).extend({
  icon: z.enum([...UpstreamRowSchema.shape.icon.options, "layers", "tag", "shield"]),
  /** The part of the fork the row is about. */
  part: z.string(),
  what: z.string(),
  /** In grey beneath What, joined by " · ". */
  notes: z.array(PartSchema).optional(),
  /** The next move, one sentence. */
  next: z.string().optional(),
  /** Kept from an older read, and so in no total. */
  held: z.literal(true).optional(),
  /** The Today item Ask about this takes. */
  item: IdentifierSchema.optional(),
  /** The place or the fork's tab Open leads to when the row has no link out. */
  place: z.enum(["template", "environment"]).optional(),
  opens: z.literal("upstream").optional(),
  /** When it is scheduled next; the row goes once that has passed. */
  due: ObservedAtSchema.optional(),
  /** It is due at one clock time every day. */
  daily: z.literal(true).optional(),
  /** The fork's tabs that say more. */
  tabs: z.array(z.enum(["overview", "upstream", "pulls", "runs"])).optional(),
  /** The attempt in flight, linked after the failed one. */
  retry: LinkSchema.optional(),
  /** A workflow's strip in place of What, oldest first, and its Status as bare words. */
  bars: z.array(BarSchema).optional(),
  result: z.string().optional(),
  running: PartSchema.optional(),
});
const HeldSchema = z.strictObject({ text: z.string(), at: ObservedAtSchema.optional() });
const SectionSchema = z.strictObject({
  id: z.enum(["blocked", "waiting", "moving"]),
  label: z.string(),
  rows: z.array(RowSchema),
  /** The rows at its end came from an older read: what was not read, and when that was. */
  held: HeldSchema.optional(),
});

/** One section of Runs; a held group is the rows one older read gave, under its own band. */
const RunsSectionSchema = z.strictObject({
  id: z.enum(["blocked", "failed", "workflows"]),
  label: z.string(),
  /** 14d when every strip is proved that far back, else the age of the oldest run held. */
  window: z.string().optional(),
  /** What its heading's triangle says was not read. */
  gap: z.string().optional(),
  rows: z.array(RowSchema),
  held: z.array(HeldSchema.extend({ rows: z.array(RowSchema) })).optional(),
});
const RunsSchema = z.strictObject({
  /** Failed workflows proved by this sweep: those Overview's Blocked holds, then the others. */
  chip: z.strictObject({
    blocked: z.int().nonnegative(),
    other: z.int().nonnegative(),
    atLeast: z.boolean(),
  }),
  sections: z.array(RunsSectionSchema),
});

/** A fork's page: its flow, what its chips count, and Overview. */
export const ServiceViewSchema = z.strictObject({
  /** The fork's upstream project on GitLab. */
  upstream: z.string(),
  cells: z.array(CellSchema),
  chips: z.strictObject({ blocked: UpstreamCountSchema, todo: UpstreamCountSchema }),
  gaps: z.array(UpstreamGapSchema),
  overview: z.strictObject({
    /** The line above the sections when nothing in them needs action. */
    calm: z.enum(["clear", "partial"]).optional(),
    sections: z.array(SectionSchema),
  }),
  /** Absent on a sweep saved before core gave it. */
  runs: RunsSchema.optional(),
});

export type ServicePart = z.infer<typeof PartSchema>;
export type ServiceCellId = z.infer<typeof ServiceCellIdSchema>;
export type ServiceCell = z.infer<typeof CellSchema>;
export type ServiceRow = z.infer<typeof RowSchema>;
export type ServiceSection = z.infer<typeof SectionSchema>;
export type ServiceView = z.infer<typeof ServiceViewSchema>;
