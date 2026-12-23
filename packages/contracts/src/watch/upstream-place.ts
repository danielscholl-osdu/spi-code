// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { LinkSchema, TodayDeadlineSchema, type TodayLine } from "./briefing.js";
import { IdentifierSchema, ObservedAtSchema } from "./evidence.js";

export const UpstreamStageIdSchema = z.enum(["open", "queued", "synced"]);

/** Drawn "12+" when an unread source could raise it, and "?" when that leaves nothing found. */
export const UpstreamCountSchema = z.strictObject({
  n: z.int().nonnegative(),
  atLeast: z.boolean(),
});
/** A count and its unit: "12 forks". */
export const UpstreamFigureSchema = z.strictObject({
  count: UpstreamCountSchema,
  word: z.string(),
});
/** One source this sweep did not read. */
export const UpstreamGapSchema = z.strictObject({ id: IdentifierSchema, text: z.string() });

/** One Status pair. `section` puts its count in that chip, whichever section draws the row. */
export const UpstreamPairSchema = UpstreamFigureSchema.extend({
  tone: z.enum(["ok", "bad"]).optional(),
  title: z.string().optional(),
  section: z.enum(["blocked", "waiting"]).optional(),
  /** Drawn as one word in this weight, with no count: "Review" outlined, "Failing" filled. */
  chip: z.enum(["bad", "warn", "line", "work", "quiet"]).optional(),
  /** In snapshots saved before rows named their `members`. */
  member: IdentifierSchema.optional(),
});

/** One change in an opened row. */
export const UpstreamItemSchema = z.strictObject({
  id: IdentifierSchema,
  /** Drawn before the title: a fork's name where the group is one change. */
  lead: z.string().optional(),
  link: LinkSchema.optional(),
  title: z.string(),
  detail: z.string().optional(),
  at: ObservedAtSchema.optional(),
});
export const UpstreamGroupSchema = z.strictObject({
  id: IdentifierSchema,
  label: z.string().optional(),
  tone: z.enum(["warn", "bad"]).optional(),
  count: UpstreamCountSchema.optional(),
  items: z.array(UpstreamItemSchema),
});

/** The forks a count pill stands for, one line each. */
export const UpstreamCardSchema = z.strictObject({
  tone: z.enum(["ok", "warn", "work"]),
  lines: z.array(
    z.strictObject({
      fork: z.string(),
      /** What of it was not read. */
      notRead: z.string().optional(),
      /** When its last sync PR merged; absent when the sweep does not hold it. */
      syncedAt: ObservedAtSchema.optional(),
      /** Its run, and when that started or ended. */
      run: LinkSchema.optional(),
      at: ObservedAtSchema.optional(),
    }),
  ),
});

/** One row of any section in either lens. */
export const UpstreamRowSchema = z.strictObject({
  /** Today's member id when the row is one, so its selection resolves here. */
  id: IdentifierSchema,
  /** Every other id that resolves to this row. */
  ids: z.array(IdentifierSchema).optional(),
  icon: z.enum([
    "pr",
    "upstream",
    "syncPr",
    "merge",
    "branch",
    "clock",
    "refresh",
    "server",
    "tick",
    "alert",
  ]),
  tone: z.enum(["ok", "warn", "bad", "work"]).optional(),
  where: z.union([
    z.strictObject({ fork: z.string() }),
    z.strictObject({ figure: UpstreamFigureSchema }),
    z.strictObject({ text: z.string() }),
  ]),
  /** Where is a count pill that opens to this card. */
  card: UpstreamCardSchema.optional(),
  what: z.union([z.string(), UpstreamFigureSchema]),
  /** What's hover. */
  split: z.string().optional(),
  /** In grey beneath What: the cause, else the forks. */
  detail: z.string().optional(),
  names: z.array(z.string()).optional(),
  status: z.array(UpstreamPairSchema).max(2),
  /** Every Today member the row counts, drawn in Status or not. */
  members: z.array(IdentifierSchema).optional(),
  gaps: z.array(UpstreamGapSchema).optional(),
  link: LinkSchema.optional(),
  at: ObservedAtSchema.optional(),
  age: z.string().optional(),
  deadline: TodayDeadlineSchema.optional(),
  /** Opened: the groups, then one grey line, then further pills. */
  groups: z.array(UpstreamGroupSchema).optional(),
  rest: z.string().optional(),
  also: z.array(LinkSchema).optional(),
});

export const UpstreamSectionSchema = z.strictObject({
  id: z.enum([
    "near",
    "review",
    "blocked",
    "waiting",
    "moving",
    "progress",
    "next",
    "backlog",
    "history",
  ]),
  label: z.string(),
  /** When what the section holds is due, said once at the right of its heading. */
  at: ObservedAtSchema.optional(),
  /** The span the section covers: "24h" or "14d". */
  window: z.enum(["24h", "14d"]).optional(),
  rows: z.array(UpstreamRowSchema),
});
export const UpstreamLensSchema = z.strictObject({
  /** The line above the sections when nothing in them needs action. */
  calm: z.enum(["clear", "partial"]).optional(),
  sections: z.array(UpstreamSectionSchema),
});
export const UpstreamCellSchema = z.strictObject({
  tone: z.enum(["ok", "warn", "bad", "work"]).optional(),
  /** A word left out of the figure is only spoken: "87", spoken "87 open". */
  value: UpstreamFigureSchema.extend({ spoken: z.literal(true).optional() }),
  more: UpstreamFigureSchema.optional(),
  sub: z.array(
    z.union([
      UpstreamFigureSchema,
      z.strictObject({ text: z.string(), at: ObservedAtSchema.optional() }),
    ]),
  ),
  title: z.string().optional(),
  gaps: z.array(UpstreamGapSchema),
});
export const UpstreamStageSchema = z.strictObject({
  id: UpstreamStageIdSchema,
  label: z.string(),
  cell: UpstreamCellSchema,
  /** The sums of By fork's Status pairs by section. */
  chips: z.strictObject({ blocked: UpstreamCountSchema, todo: UpstreamCountSchema }),
  /** Lines above By fork's sections that are no row: a passive cascade wait. */
  notes: z.array(z.string()).optional(),
  fork: UpstreamLensSchema,
  change: UpstreamLensSchema,
});

export const UpstreamPlaceSchema = z.strictObject({
  /** The stage the place opens on. */
  opens: UpstreamStageIdSchema,
  gaps: z.array(UpstreamGapSchema),
  stages: z.strictObject({
    open: UpstreamStageSchema,
    queued: UpstreamStageSchema,
    synced: UpstreamStageSchema,
  }),
});

export type UpstreamStageId = z.infer<typeof UpstreamStageIdSchema>;
export type UpstreamCount = z.infer<typeof UpstreamCountSchema>;
export type UpstreamFigure = z.infer<typeof UpstreamFigureSchema>;
export type UpstreamGap = z.infer<typeof UpstreamGapSchema>;
export type UpstreamPair = z.infer<typeof UpstreamPairSchema>;
export type UpstreamItem = z.infer<typeof UpstreamItemSchema>;
export type UpstreamGroup = z.infer<typeof UpstreamGroupSchema>;
export type UpstreamCard = z.infer<typeof UpstreamCardSchema>;
export type UpstreamRow = z.infer<typeof UpstreamRowSchema>;
export type UpstreamSection = z.infer<typeof UpstreamSectionSchema>;
export type UpstreamLens = z.infer<typeof UpstreamLensSchema>;
export type UpstreamCell = z.infer<typeof UpstreamCellSchema>;
export type UpstreamStage = z.infer<typeof UpstreamStageSchema>;
export type UpstreamPlace = z.infer<typeof UpstreamPlaceSchema>;

/** One fork of a row that counts several, as the row it would have alone. */
function cardRow(row: UpstreamRow, stage: UpstreamStageId, id: string): UpstreamRow | undefined {
  const line = row.card?.lines.find(({ fork }) => id === `upstream:${stage}:${fork}`);
  if (!line) return undefined;
  const { fork, notRead, run, at } = line;
  const gaps = row.gaps?.filter((gap) => gap.id.startsWith(`upstream:${fork}:`));
  return {
    id,
    icon: row.icon,
    ...(row.tone ? { tone: row.tone } : {}),
    where: { fork },
    what: row.what,
    status: row.status,
    ...(notRead ? { detail: notRead } : {}),
    ...(gaps?.length ? { gaps } : {}),
    ...(run ? { link: run } : {}),
    ...(at ? { at } : {}),
  };
}

/** The one-fork subject of an exact pane row, or of one fork in a row's card. Aliases and nested items do not claim subjects. */
export function upstreamRowSubject(
  place: UpstreamPlace | undefined,
  lines: readonly TodayLine[] | undefined,
  id: string,
) {
  if (!place) return undefined;
  for (const stage of Object.values(place.stages)) {
    for (const lens of [stage.fork, stage.change]) {
      const rows = lens.sections.flatMap(({ rows }) => rows);
      const row =
        rows.find((row) => row.id === id) ??
        rows.flatMap((row) => cardRow(row, stage.id, id) ?? [])[0];
      if (!row || !("fork" in row.where)) continue;
      const fork = row.where.fork;
      const line = lines?.find(({ members }) => members.some((member) => member.id === id));
      if (line) {
        const member = line.members.find((member) => member.id === id && member.fork === fork);
        return member ? { kind: "today" as const, line, member } : undefined;
      }
      if (id === `upstream:${stage.id}:${fork}`) return { kind: "fork" as const, row, stage, fork };
      const iid = /^mr:[^!\s\p{Cc}\p{Cf}]+!([1-9][0-9]*)$/u.exec(id)?.[1];
      if (iid) return { kind: "mr" as const, row, stage, fork, iid };
    }
  }
  return undefined;
}
