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
/** A Status said as a word: solid red, filled amber, amber outline, blue, green or grey. */
const StateSchema = z.strictObject({
  text: z.string(),
  tone: z.enum(["bad", "warn", "line", "work", "ok", "quiet"]),
  mark: z.enum(["cross", "tick", "run"]).optional(),
});
/** What a row says on hover: its next move or its cause, then what it holds. */
const HoverSchema = z.strictObject({
  lead: z.string().optional(),
  /** In grey beneath the lead. */
  note: z.string().optional(),
  groups: z
    .array(
      z.strictObject({
        label: z.string().optional(),
        lines: z.array(z.strictObject({ text: z.string(), note: z.string().optional() })),
      }),
    )
    .optional(),
});
/** How a scheduled job's last run went. */
const LastRunSchema = z.strictObject({
  text: z.string(),
  tone: z.enum(["ok", "bad"]).optional(),
  at: ObservedAtSchema.optional(),
  /** What its triangle says was not read. */
  gap: z.string().optional(),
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
const PlainRowSchema = UpstreamRowSchema.omit({ detail: true, where: true, what: true }).extend({
  icon: z.enum([
    ...UpstreamRowSchema.shape.icon.options,
    "layers",
    "tag",
    "shield",
    "bot",
    "messageCircle",
  ]),
  /** The part of the fork the row is about. */
  part: z.string(),
  what: z.string(),
  /** In grey beneath What, joined by " · ". */
  notes: z.array(PartSchema).optional(),
  /** The closed pull requests that touched it, in grey after the notes; not its own link. */
  closed: z.array(LinkSchema).optional(),
  /** The next move, one sentence. */
  next: z.string().optional(),
  /** Kept from an older read, and so in no total. */
  held: z.literal(true).optional(),
  /** The Today item Ask about this takes. */
  item: IdentifierSchema.optional(),
  /** The place or the fork's tab Open leads to when the row has no link out. */
  place: z.enum(["template", "environment"]).optional(),
  opens: z.enum(["upstream", "security"]).optional(),
  /** When it is scheduled next; the row goes once that has passed. */
  due: ObservedAtSchema.optional(),
  /** It is due at one clock time every day. */
  daily: z.literal(true).optional(),
  /** The fork's tabs that say more. */
  tabs: z.array(z.enum(["overview", "upstream", "pulls", "runs"])).optional(),
  /** Status in words, where each count is one or none; absent, the counts are drawn. */
  states: z.array(StateSchema).optional(),
  /** The attempt in flight, linked after the failed one. */
  retry: LinkSchema.optional(),
  /** A workflow's newest run in flight, linked after the run its Status names. */
  live: LinkSchema.optional(),
  /** A workflow's strip in place of What, oldest first, and its Status as bare words. */
  bars: z.array(BarSchema).optional(),
  result: z.string().optional(),
  running: PartSchema.optional(),
});
const RowSchema = PlainRowSchema.extend({
  hover: HoverSchema.optional(),
  last: LastRunSchema.optional(),
  /** The rows it folds, each with its own route. */
  fold: z
    .array(
      z.strictObject({
        id: IdentifierSchema,
        label: z.string().optional(),
        count: UpstreamCountSchema.optional(),
        rows: z.array(PlainRowSchema),
      }),
    )
    .optional(),
});
const HeldSchema = z.strictObject({ text: z.string(), at: ObservedAtSchema.optional() });
const SectionSchema = z.strictObject({
  id: z.enum(["blocked", "waiting", "moving"]),
  label: z.string(),
  rows: z.array(RowSchema),
  /** The rows at its end came from an older read: what was not read, and when that was. */
  held: HeldSchema.optional(),
});

/** One section of a tab; a held group is the rows one older read gave, under its own band. */
const TabSectionSchema = z.strictObject({
  id: z.enum([
    "blocked",
    "waiting",
    "moving",
    "can-wait",
    "history",
    "failed",
    "workflows",
    "spi",
    "upstream",
    "tests",
    "dependabot",
    "code",
    "queue",
    "open",
    "synced",
  ]),
  label: z.string(),
  /** Its total, where its list may hold more. */
  count: UpstreamCountSchema.optional(),
  /** How far back everything in it is proved to go, at most 24h, or 14d. */
  window: z.string().optional(),
  /** What its heading's triangle says was not read. */
  gap: z.string().optional(),
  rows: z.array(RowSchema),
  held: z
    .array(
      HeldSchema.extend({
        rows: z.array(RowSchema),
        /** How many of the section's own rows come before it; all of them when absent. */
        after: z.int().nonnegative().optional(),
      }),
    )
    .optional(),
});
const RunsSchema = z.strictObject({
  /** Failed workflows proved by this sweep: those Overview's Blocked holds, then the others. */
  chip: z.strictObject({
    blocked: z.int().nonnegative(),
    other: z.int().nonnegative(),
    atLeast: z.boolean(),
  }),
  sections: z.array(TabSectionSchema),
});
/** PRs and issues: every open request in one section, then what merged or closed. */
const WorkSchema = z.strictObject({
  /** The current action rows, by section, and the current open requests; none counts a held row. */
  chip: z.strictObject({
    blocked: UpstreamCountSchema,
    todo: UpstreamCountSchema,
    open: UpstreamCountSchema,
  }),
  sections: z.array(TabSectionSchema),
});
/** Upstream: the fork's part of the Upstream place, with Overview's actions for the sync. */
const UpstreamPageSchema = z.strictObject({
  chip: z.strictObject({
    blocked: UpstreamCountSchema,
    todo: UpstreamCountSchema,
    /** The queued commits proved outside the open sync PR. */
    queued: UpstreamCountSchema,
  }),
  sections: z.array(TabSectionSchema),
});
/** Security: every open alert by whether it ships and whose code it is in. */
const SecuritySchema = z.strictObject({
  /** The current alerts in shipped code; in its Overview section's tone when one is critical in SPI code. */
  chip: z.strictObject({ open: UpstreamCountSchema, tone: z.enum(["bad", "warn"]).optional() }),
  sections: z.array(TabSectionSchema),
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
    /** What the clear line says Backlog holds: "1 critical, 1 to review". */
    backlog: z.string().optional(),
    sections: z.array(SectionSchema),
    /** Backlog; on a sweep saved before 0.20, Activity too. */
    after: z.array(TabSectionSchema).optional(),
  }),
  /** Absent on a sweep saved before core gave it. */
  runs: RunsSchema.optional(),
  /** Absent on a sweep saved before core gave it. */
  work: WorkSchema.optional(),
  /** Absent on a sweep saved before core gave it. */
  security: SecuritySchema.optional(),
  /** Absent on a sweep saved before core gave it. */
  sync: UpstreamPageSchema.optional(),
});

export type ServicePart = z.infer<typeof PartSchema>;
export type ServiceCellId = z.infer<typeof ServiceCellIdSchema>;
export type ServiceCell = z.infer<typeof CellSchema>;
export type ServiceRow = z.infer<typeof RowSchema>;
export type ServiceSection = z.infer<typeof SectionSchema>;
export type ServiceView = z.infer<typeof ServiceViewSchema>;
