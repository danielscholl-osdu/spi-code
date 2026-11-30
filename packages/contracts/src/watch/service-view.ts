// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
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
  z.strictObject({ kind: z.literal("row"), id: IdentifierSchema }),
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
  /** The place Open leads to when the row has no link out. */
  place: z.literal("template").optional(),
  /** The fork's tabs that say more. */
  tabs: z.array(z.enum(["upstream", "pulls", "runs"])).optional(),
});
const SectionSchema = z.strictObject({
  id: z.enum(["blocked", "waiting", "moving"]),
  label: z.string(),
  rows: z.array(RowSchema),
  /** The rows at its end came from an older read: what was not read, and when that was. */
  held: z.strictObject({ text: z.string(), at: ObservedAtSchema.optional() }).optional(),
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
});

export type ServicePart = z.infer<typeof PartSchema>;
export type ServiceCellId = z.infer<typeof ServiceCellIdSchema>;
export type ServiceCell = z.infer<typeof CellSchema>;
export type ServiceRow = z.infer<typeof RowSchema>;
export type ServiceSection = z.infer<typeof SectionSchema>;
export type ServiceView = z.infer<typeof ServiceViewSchema>;
