// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { ObservedAtSchema } from "./evidence.js";

export const ServiceHomeStationIdSchema = z.enum(["upstream", "sync", "integration", "main"]);
export const ServiceHomeDoorIdSchema = z.enum(["template", "release", "dependabot", "other"]);
export const TodayMemberStationSchema = z.enum(["upstream", "sync", "integration", "template"]);
export type TodayMemberStation = z.infer<typeof TodayMemberStationSchema>;
export const ProgramPrGateSchema = z.strictObject({
  state: z.enum([
    "draft",
    "failed",
    "failed-unread",
    "conflicts",
    "behind",
    "changes-requested",
    "running",
    "no-reviewer",
    "review-required",
    "approved",
    "open",
    "partial",
    "unread",
  ]),
  text: z.string().optional(),
  /** What holds it, in grey under the word. */
  detail: z.string().optional(),
});
export type ProgramPrGate = z.infer<typeof ProgramPrGateSchema>;

const Count = z.int().nonnegative();
const Forks = z.array(z.string());
const Figure = z.strictObject({
  // Confirmed count. If reads are missing, the display keeps a positive count and marks it partial.
  count: Count,
  forks: Forks,
  notRead: Forks,
});
const CauseKindSchema = z.enum(["release", "dependabot", "other", "issue", "alert"]);
const CauseSchema = z.strictObject({
  id: z.string(),
  kind: CauseKindSchema,
  headline: z.string(),
  count: Count,
  forkCount: Count,
  age: z.string().optional(),
  split: z.strictObject({ spi: Count, upstream: Count }).optional(),
  place: z.enum(["releases", "security"]).optional(),
  remainder: z.strictObject({ blocked: Count, waiting: Count }).optional(),
  // A program repository's own row: its slug, the place that homes it and what its objects are.
  repository: z.string().optional(),
  home: z.enum(["engineering", "environment"]).optional(),
  detail: z.string().optional(),
  // Its objects as an earlier read held them: last known, not counted now.
  retainedFrom: ObservedAtSchema.optional(),
  forks: z.array(
    z.strictObject({
      fork: z.string(),
      count: Count,
      group: z.enum(["fork", "program", "unknown"]).optional(),
      notRead: z.literal(true).optional(),
      // Its latest read was put off: the last one's objects count, as at least, and none is new.
      putOff: z.literal(true).optional(),
      objects: z.array(
        z.strictObject({
          id: z.string(),
          url: z.string(),
          label: z.string(),
          age: z.string().optional(),
          // Dependabot and Other, and every PR of a program repository's row: when it opened.
          since: ObservedAtSchema.optional(),
          count: z.int().positive(),
          gate: ProgramPrGateSchema.optional(),
          // What the object is on a card line: a bump's package and target, else its title.
          what: z.string().optional(),
        }),
      ),
    }),
  ),
  // How the row's card groups its objects, by object id; absent in snapshots stored before cards.
  groups: z
    .array(z.strictObject({ label: z.string().optional(), objects: z.array(z.string()) }))
    .optional(),
  packages: z
    .array(z.strictObject({ ecosystem: z.string(), name: z.string(), forks: Forks }))
    .optional(),
  rules: z
    .strictObject({
      mostAlerts: z.strictObject({ name: z.string(), count: Count }),
      mostForks: z.strictObject({ name: z.string(), count: Count }),
    })
    .optional(),
});
export const CanWaitCausesSchema = z.strictObject({
  rows: z.array(CauseSchema),
  notRead: z.strictObject({
    release: Forks,
    dependabot: Forks,
    other: Forks,
    issue: Forks,
    alert: Forks,
  }),
  // PRs of the program repositories this sweep's records say merged or closed.
  finished: z.array(z.string()).optional(),
});

const StationFigure = Figure.extend({
  id: ServiceHomeStationIdSchema,
  stopped: Forks,
  // Stopped forks whose station holds a PR: a red sync or integration PR.
  red: Forks,
  inProgress: Forks,
  // Integration also holds merged syncs waiting for the cascade.
  waitingOnClock: Forks,
  waitingOnPerson: Forks,
  // Upstream only: forks read behind upstream, the count the Upstream place calls behind.
  behind: Forks.optional(),
});
const DoorFigure = Figure.extend({
  id: ServiceHomeDoorIdSchema,
  target: z
    .union([
      z.strictObject({ kind: z.literal("station"), station: z.literal("template") }),
      z.strictObject({ kind: z.literal("cause"), row: z.string() }),
    ])
    .optional(),
  // Template only: the rollout's forks owed a dispatch or a review, whether or not Yours holds its row;
  // zeros with no rollout once every fork's template compare was read whole, absent otherwise.
  owed: z.strictObject({ dispatch: Count, review: Count }).optional(),
  // Template only: proven rollout coverage and the one complete result shared by Today and its sidebar.
  coverage: z
    .strictObject({
      target: z.string(),
      merged: Count,
      checking: Count,
      of: Count,
      read: z.boolean(),
      complete: z.boolean(),
    })
    .optional(),
});
const GapSourceSchema = z.enum([
  "upstream",
  "pulls",
  "runs",
  "deployment",
  "Upstream",
  "Sync PR",
  "Sync PRs",
  "Integration",
  "Integration PRs",
  "Main",
  "Template PRs",
  "Release PRs",
  "Dependabot PRs",
  "Other PRs",
]);
export const TodayGapSchema = z.strictObject({
  id: z.string(),
  fork: z.string(),
  parts: z.array(GapSourceSchema),
  text: z.string(),
});
export const TodayFleetSchema = z.strictObject({
  stations: z.array(StationFigure),
  doors: z.array(DoorFigure),
  nextSyncAt: ObservedAtSchema.optional(),
  environment: z.strictObject({
    state: z.enum(["ready", "maintenance", "unread"]),
    version: z.string().optional(),
    // Forks deploying to the shared environment now; absent when usage was not read.
    lanes: Count.optional(),
    // Forks whose deployments were not read; absent in a snapshot stored before it was drawn.
    notRead: Forks.optional(),
    // The resets were not read, so readiness is not proven, or a run may be clearing maintenance.
    resetsNotRead: z.literal(true).optional(),
  }),
  // What the flow did not read, one name per fork: "search's pull requests"; absent when not known.
  notRead: z.array(z.string()).optional(),
  // One structured entry for each notRead name; absent in snapshots stored before it was drawn.
  gaps: z.array(TodayGapSchema).optional(),
  // Forks whose GitHub read was put off: what the last good one found stands, and there may be more.
  putOff: Forks.optional(),
  forks: z.strictObject({
    // Row keys into services[].home, grouped in fleet order.
    yours: Forks,
    stopped: Forks,
    rest: z.strictObject({
      forks: Forks,
      stations: z.array(StationFigure),
      doors: z.array(DoorFigure.omit({ target: true, owed: true })),
    }),
  }),
});

export type CanWaitCause = z.infer<typeof CauseSchema>;
export type CanWaitCauses = z.infer<typeof CanWaitCausesSchema>;
export type TodayGap = z.infer<typeof TodayGapSchema>;
export type TodayFleet = z.infer<typeof TodayFleetSchema>;
