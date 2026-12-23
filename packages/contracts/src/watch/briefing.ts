// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import {
  AreaNameSchema,
  IdentifierSchema,
  ObservedAtSchema,
  ReadRecordSchema,
} from "./evidence.js";
import {
  CanWaitCausesSchema,
  ProgramPrGateSchema,
  TodayFleetSchema,
  type TodayMemberStation,
  TodayMemberStationSchema,
} from "./fleet.js";
import { ItemClassSchema } from "./inspect.js";
import {
  BriefFactSchema,
  PrRefSchema,
  RepositoriesSchema,
  ToneSchema,
  UpstreamViewSchema,
  unreadSchema,
} from "./panes.js";

export { inRange } from "../time.js";
export { todayWording } from "../today-wording.js";
export { type BriefFact, BriefFactSchema, type Tone, ToneSchema } from "./panes.js";

/** In the system (forks, PRs, environment, template, releases), or coming from upstream GitLab. */

/** A template rollout's counts as its model reads them. */
export const RolloutProgressSchema = z.strictObject({
  total: z.int().nonnegative(),
  /** Forks whose main carries the target, whatever happened after the merge. */
  merged: z.int().nonnegative(),
  /** Some fork was not read, so merged may be short. */
  atLeast: z.literal(true).optional(),
  /** Carrying PRs whose review is still required or has changes requested. */
  review: z.int().nonnegative(),
  merge: z.int().nonnegative(),
  stopped: z.int().nonnegative(),
  /** Every fork verified on the target: the only done a thread may settle on. */
  done: z.boolean(),
});

export type RolloutProgress = z.infer<typeof RolloutProgressSchema>;

export const OriginSchema = z.enum(["system", "upstream"]);

/** What a link opens, derived once in core from its URL; other when core does not know the URL's shape. */
export const LinkKindSchema = z.enum([
  "pr",
  "issue",
  "mr",
  "run",
  "job",
  "commit",
  "compare",
  "deploy",
  "other",
]);
export const LinkSchema = z.strictObject({
  label: z.string(),
  url: z.string(),
  kind: LinkKindSchema.optional(),
});
/** Who makes an item's next move: the operator, or a run, the environment or a schedule. */
export const ActorSchema = z.enum(["operator", "system"]);
export const FocusItemSchema = z.strictObject({
  id: z.string(),
  ids: z.array(z.string()),
  origin: OriginSchema.optional(),
  rung: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  cls: ItemClassSchema,
  scope: z.string(),
  title: z.string(),
  sub: z.string(),
  cause: z.string(),
  effect: z.string(),
  next: z.string(),
  verb: z.string(),
  evidence: z.array(LinkSchema),
  more: z.array(z.strictObject({ label: z.string(), text: z.string() })).optional(),
  /** How long the item has stood, as core words it ("2h"); absent when core cannot date it. */
  age: z.string().optional(),
  /** What waits on the item, as a chip ("blocks 3"); absent when nothing does or core cannot tell. */
  blocks: z.strictObject({ count: z.int().positive(), text: z.string() }).optional(),
  actor: ActorSchema.optional(),
  /** The URL of the one object the next move acts on; absent when it acts on several. */
  subject: z.string().optional(),
  /** The id of the item in the same briefing whose move must come first. */
  blockedBy: z.string().optional(),
});
export const ThemeForkSchema = z.strictObject({
  fork: z.string(),
  state: z.string(),
  url: z.string().optional(),
  inspect: z.string().optional(),
});
export const ThemeKindSchema = z.enum(["halt", "toolchain", "port", "rollout", "deadline"]);
export const ThemeSchema = z.strictObject({
  id: z.string(),
  kind: ThemeKindSchema,
  title: z.string(),
  sub: z.string(),
  certain: z.array(ThemeForkSchema),
  possible: z.array(ThemeForkSchema),
  exposed: z.array(z.string()),
  when: z.string().optional(),
  tone: ToneSchema,
  next: z.string(),
  inspect: z.string().optional(),
});
export const DoctorViewSchema = z.strictObject({
  state: z.enum(["dark", "partial", "clear", "waiting"]),
  problems: z.array(z.string()),
});
export const EnvStateSchema = z.enum(["ok", "failed", "cancelled", "running", "held"]);
/** A result word core has classified, or the plain words around it. */
export const EnvTextPartsSchema = z.array(
  z.union([
    z.string(),
    z.strictObject({
      text: z.string(),
      tone: z.enum(["bad", "ok", "neutral", "run"]),
    }),
  ]),
);
export type EnvTextParts = z.infer<typeof EnvTextPartsSchema>;
export const EnvEventSchema = z.strictObject({
  id: z.string(),
  start: ObservedAtSchema,
  end: ObservedAtSchema.optional(),
  state: EnvStateSchema,
  label: z.string(),
  detail: z.string(),
  inspect: z.string().optional(),
  byHand: z.literal(true).optional(),
  /** Time-matched run attribution for a maintenance hold. */
  likely: z.string().optional(),
  /** How a Stack run started (scheduled, by hand, on push); absent when core could not read it. */
  trigger: z.string().optional(),
  /** What a Stack run meant for the running environment. */
  meaning: z.string().optional(),
  /** The meaning when the window shows the running environment stayed ready over the run. */
  meaningReady: z.string().optional(),
});
export const EnvLaneSchema = z.strictObject({
  id: z.enum(["upgrade", "refresh", "reset", "smoke", "holds"]),
  label: z.string(),
  events: z.array(EnvEventSchema),
  /** When the workflow runs, from its cron in the app's zone; absent when its file was not read. */
  cadence: z.string().optional(),
  /** No longer sent: a lane shows only its range. Kept so an older snapshot still parses. */
  last: z
    .strictObject({
      text: z.string(),
      parts: EnvTextPartsSchema.optional(),
      note: z.string().optional(),
      late: z.literal(true).optional(),
    })
    .optional(),
  /** The same for 7 days and for each of its days, by the range it stands for; a past day has no note. */
  lasts: z
    .array(
      z.strictObject({
        from: ObservedAtSchema,
        to: ObservedAtSchema,
        text: z.string(),
        parts: EnvTextPartsSchema.optional(),
        note: z.string().optional(),
        late: z.literal(true).optional(),
      }),
    )
    .optional(),
  /** Scheduled slots in the range that no scheduled run answered. */
  missed: z.array(ObservedAtSchema).optional(),
  /** Upgrade only, at now with no PR paired: a released version the environment has not adopted. */
  pending: z.string().optional(),
  /** Upgrade only: the next version and the one release or version bump PR it waits on, when a whole read proves it. */
  next: z
    .strictObject({
      version: z.string(),
      pr: z.strictObject({ number: z.int().positive(), url: z.string() }),
      text: z.string(),
      /** What the release PR's own row adds. */
      waits: z.string().optional(),
    })
    .optional(),
});
const EnvBorrowSchema = z.strictObject({
  id: z.string(),
  fork: z.string(),
  branch: z.string().optional(),
  result: z.enum(["green", "failed", "running", "unknown"]),
  /** Borrow copy with instant times, absent in snapshots saved before core sent it. */
  detail: z.string().optional(),
  homeLabel: z.string().optional(),
  start: ObservedAtSchema,
  end: ObservedAtSchema.optional(),
  estimated: z.literal(true).optional(),
  links: z.array(LinkSchema),
  overlap: z.string().optional(),
});
const EnvStatusSchema = z.strictObject({
  state: z.enum(["maintenance", "in-use", "unknown", "idle"]),
  label: z.string(),
  length: z.string().optional(),
  /** Drawn inside the state chip: the run in flight and its step, or the forks not read. */
  reason: z.string().optional(),
  reasonParts: EnvTextPartsSchema.optional(),
  live: z.array(z.strictObject({ fork: z.string(), id: z.string() })).optional(),
});
export type EnvBorrow = z.infer<typeof EnvBorrowSchema>;
export type EnvStatus = z.infer<typeof EnvStatusSchema>;

const EnvActivitySegmentSchema = z.strictObject({
  kind: z.enum(["maintenance", "borrowed", "estimated", "overlap", "idle"]),
  start: ObservedAtSchema,
  end: ObservedAtSchema,
  title: z.string().optional(),
});
const EnvActivitySchema = z.strictObject({
  label: z.string(),
  words: z.strictObject({
    borrow: z.string(),
    borrows: z.string(),
    borrowed: z.string(),
    maintenance: z.string(),
    idle: z.string(),
    overlap: z.string(),
    held: z.string(),
    estimated: z.string(),
    estimatedNote: z.string(),
    unknown: z.string(),
    missed: z.string(),
    byHand: z.string(),
  }),
  /** An exact partition of the briefing's range, before the window clips it to the visible range. */
  segments: z.array(EnvActivitySegmentSchema),
});
export type EnvActivity = z.infer<typeof EnvActivitySchema>;
export type EnvActivitySegment = z.infer<typeof EnvActivitySegmentSchema>;

const EnvWordsSchema = z.strictObject({
  place: z.string(),
  forks: z.string(),
  forksCount: z.string(),
  allForks: z.string(),
  fewerForks: z.string(),
  runs: z.string(),
  repository: z.string(),
  run: z.string(),
  range: z.string(),
  day: z.string(),
  week: z.string(),
  daySwitch: z.string(),
  weekSwitch: z.string(),
  from: z.string(),
  to: z.string(),
  now: z.string(),
  none: z.string(),
  noneDay: z.string(),
  upstream: z.string(),
  /** The 7-day view's one row of borrows per day. */
  borrowsRow: z.string().optional(),
  /** A run's result: green, failed, cancelled, running. */
  states: z.strictObject({
    ok: z.string(),
    failed: z.string(),
    cancelled: z.string(),
    running: z.string(),
  }),
});
export type EnvWords = z.infer<typeof EnvWordsSchema>;

export const EnvironmentSchema = z.strictObject({
  headline: z.string(),
  facts: z.array(BriefFactSchema),
  /** Positive proof that this sweep read osdu-spi-stack and the environment with no own work. */
  ownEmpty: z.literal(true).optional(),
  /** On the same proof, with only osdu-spi-stack's open issues that carry no item: how many. */
  ownIssues: z.number().int().positive().optional(),
  /** Whether the last lifecycle reading proves the stack deployable; no while a run is in flight or maintenance is set. */
  deployable: z.enum(["yes", "no", "unknown"]),
  lanes: z.array(EnvLaneSchema),
  from: ObservedAtSchema,
  to: ObservedAtSchema,
  /** The local days of the 7-day range, by the zone that projected it, `from` first; each ends where the next starts. */
  days: z.array(z.strictObject({ day: z.iso.date(), from: ObservedAtSchema })).optional(),
  note: z.string().optional(),
  status: EnvStatusSchema.optional(),
  /** The running version, drawn beside the stack repository's name. */
  version: z.string().optional(),
  /** "Up 98%": the share of the history window out of maintenance; notRead when a day of holds was not read. */
  up: z
    .strictObject({
      text: z.string(),
      title: z.string().optional(),
      notRead: z.literal(true).optional(),
    })
    .optional(),
  /** "Last reset 4 d": the newest reset's age, late past the reset cadence, bad when it failed. */
  lastReset: z
    .strictObject({
      text: z.string(),
      title: z.string().optional(),
      tone: z.enum(["late", "bad"]).optional(),
    })
    .optional(),
  /** Superseded by up and the timeline; kept so an older snapshot still parses. */
  line: z.string().optional(),
  lineParts: EnvTextPartsSchema.optional(),
  borrows: z.array(EnvBorrowSchema).optional(),
  forksNote: z.string().optional(),
  activity: EnvActivitySchema.optional(),
  /** The place's own words, under the app's context only. */
  words: EnvWordsSchema.optional(),
});
/** The strip's four marks: stopped or Interrupt, Surface, Ambient, and nothing due or Background. */
export const MarkSchema = z.enum(["stopped", "needs-person", "in-progress", "nothing-due"]);
/** How loud an item is; core decides it once and Today never re-tiers it. */
export const AttentionTierSchema = z.enum(["interrupt", "surface", "ambient", "background"]);
/** One meaning per slot shape; unknown is a run whose effect core cannot prove. */
export const SlotStateSchema = z.enum([
  "empty",
  "occupied",
  "done",
  "waiting",
  "broken",
  "due",
  "running",
  "no-run",
  "unknown",
  "not-read",
]);
export const SlotSchema = z.strictObject({
  service: IdentifierSchema,
  state: SlotStateSchema,
  origin: OriginSchema.optional(),
  text: z.string(),
});
export const VerdictSchema = z.strictObject({ text: IdentifierSchema, mark: MarkSchema });
export const SinceRowSchema = z.strictObject({
  workflow: IdentifierSchema,
  label: z.string(),
  countText: z.string(),
  slots: z.array(SlotSchema),
});
/** seen: since the last look; fallback: 24 hours; history-short: from the oldest run read; stale: as of. */
export const SinceSchema = z
  .strictObject({
    basis: z.enum(["seen", "fallback", "history-short", "stale"]),
    from: ObservedAtSchema,
    rows: z.array(SinceRowSchema),
    asOf: ObservedAtSchema.optional(),
  })
  .refine(({ basis, asOf }) => (basis === "stale") === (asOf !== undefined), {
    message: "Only stale since rows require an as-of time",
    path: ["asOf"],
  });
const PLACES = ["line", "environment", "engineering", "security"] as const;
export const PlaceIdSchema = z.enum(PLACES);
export const LifecycleLaneSchema = z.strictObject({
  lane: z.enum(["refresh", "upgrade", "smoke", "sweeper"]),
  /** Unknown when no completed run in the 21-day window proves a pass rate. */
  state: z.enum(["read", "unknown"]).optional(),
  green: z.int().nonnegative(),
  total: z.int().nonnegative(),
  text: z.string(),
});
export const TemplateStageSchema = z.enum([
  "dispatching",
  "to-dispatch",
  "pr-open",
  "checking",
  "merged-verifying",
  "current",
  "waiting",
  "failed",
  "verified",
  "unread",
]);
const RolloutStageSchema = z.enum([
  "Deliver",
  "Review",
  "Merge",
  "Verify",
  "Current",
  "Stopped",
  "Not read",
]);
/** The most deploy lanes the status line counts; the environment has a handful. */
const LANES_MAX = 50;
export const TemplateProjectionSchema = z.strictObject({
  forks: z.array(
    z.strictObject({
      service: IdentifierSchema,
      stage: TemplateStageSchema,
      behind: z.int().nonnegative().optional(),
      adopted: IdentifierSchema.optional(),
      prTarget: z.enum(["current", "older", "unread"]).optional(),
      detail: z.string().optional(),
      nextBatch: z.boolean(),
    }),
  ),
  groups: z.array(
    z.strictObject({
      adopted: IdentifierSchema.optional(),
      behind: z.int().nonnegative().optional(),
      services: z.array(IdentifierSchema),
    }),
  ),
  batch: z
    .strictObject({
      state: z.enum(["ready", "held", "unavailable"]),
      verb: z.literal("sync-template"),
      label: z.string().optional(),
      count: z.int().nonnegative(),
      targets: z.array(IdentifierSchema),
      excludedUnread: z.int().nonnegative(),
      unreadTargets: z.int().nonnegative().optional(),
      reason: z.string().optional(),
    })
    .refine(({ count, targets }) => count === targets.length, {
      message: "Batch count differs from its targets",
      path: ["count"],
    }),
  stages: z
    .array(
      z.strictObject({
        service: IdentifierSchema,
        stage: RolloutStageSchema,
        note: z.string().optional(),
      }),
    )
    .optional(),
  gates: z
    .array(
      z.strictObject({
        service: IdentifierSchema,
        gates: z.array(z.string()),
      }),
    )
    .optional(),
  move: z
    .strictObject({
      next: z.enum([
        "start",
        "review",
        "merge",
        "dispatch",
        "rerun",
        "wait",
        "env",
        "stopped",
        "retarget",
        "release",
      ]),
      headline: z.string(),
      line: z.string(),
      count: z.int().nonnegative(),
      forks: z.array(IdentifierSchema),
      atLeast: z.boolean(),
      status: z
        .strictObject({
          n: z.int().nonnegative(),
          word: z.enum([
            "blocked",
            "to do",
            "to review",
            "to merge",
            "to dispatch",
            "not read",
            "waiting",
            "held",
          ]),
          atLeast: z.boolean().optional(),
        })
        .optional(),
      /** The card's links, after its one line: a group's review, the failed run, last good main. */
      links: z.array(LinkSchema).optional(),
      /** A time the headline ends on, "at" or "until" it, for the window to write in local time. */
      clock: z.strictObject({ word: z.enum(["at", "until"]), at: ObservedAtSchema }).optional(),
    })
    .refine(({ count, forks }) => count === forks.length, {
      message: "Move count differs from its forks",
      path: ["count"],
    })
    .refine(({ forks }) => new Set(forks).size === forks.length, {
      message: "Move forks are not distinct",
      path: ["forks"],
    })
    .refine(({ count, status }) => status === undefined || status.n === count, {
      message: "Move status differs from its count",
      path: ["status", "n"],
    })
    .optional(),
  nextSync: z
    .strictObject({
      at: ObservedAtSchema.optional(),
      hot: z.boolean(),
      opens: z.int().nonnegative(),
      reason: z.string(),
      forks: z.array(
        z.strictObject({
          service: IdentifierSchema,
          state: z.enum(["stage", "nothing", "rewrite", "in-flight", "unknown", "stale"]),
          opener: z.boolean(),
          reason: z.string(),
          approvalDismissed: z.boolean().optional(),
        }),
      ),
      proof: z
        .strictObject({
          at: ObservedAtSchema.optional(),
          proved: z.int().nonnegative(),
          coverage: z.strictObject({
            state: z.enum(["complete", "partial", "unknown"]),
            reason: z.string(),
            forks: z.array(IdentifierSchema),
          }),
          deadline: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  /** The status line's state and when it began (T4). */
  status: z
    .strictObject({
      state: z.enum(["not-read", "stopped", "held", "ready", "rolling", "current"]),
      since: ObservedAtSchema.optional(),
      /** When the rollout under way started, whatever state holds it now. */
      started: ObservedAtSchema.optional(),
      /** The last event, on the length's hover. */
      last: z.string().optional(),
    })
    .optional(),
  /** The rollout model's own counts; absent when core built no rollout model, which is never done. */
  progress: RolloutProgressSchema.optional(),
  /** osdu-spi main for the name line: its latest tag and how far main is past it (T2). */
  head: z
    .strictObject({
      sha: IdentifierSchema,
      tag: z.string().optional(),
      ahead: z.int().nonnegative().optional(),
      /** The version as the name line reads it. */
      label: z.string().optional(),
    })
    .optional(),
  /** The newest commit that reaches forks, as the campaign names it (T3). */
  target: z
    .strictObject({ sha: IdentifierSchema, label: z.string(), at: ObservedAtSchema.optional() })
    .optional(),
  /** The deploy lanes the rollout takes; none when nothing it delivers borrows one (T7). */
  lanes: z
    .strictObject({
      borrows: z.boolean(),
      busy: z.int().nonnegative().max(LANES_MAX),
      cap: z.int().positive().max(LANES_MAX).nullable(),
    })
    .optional(),
  /** What the forks take: the changes past the oldest marker, newest first (T10). */
  changes: z
    .array(
      z.strictObject({
        sha: z.string().optional(),
        step: z.string().optional(),
        title: z.string(),
        pr: z.strictObject({ number: z.int().positive(), url: z.string() }).optional(),
        target: z.boolean().optional(),
        more: z.string().optional(),
        reaches: z.array(
          z.strictObject({ text: z.string(), tone: z.enum(["quiet", "hot", "deploys"]) }),
        ),
      }),
    )
    .optional(),
  /** What a whole stage's members share, drawn once on its section's header (T15). */
  sections: z
    .array(
      z.strictObject({
        stage: RolloutStageSchema,
        note: z.string(),
        held: z.boolean().optional(),
      }),
    )
    .optional(),
  /** What sets one fork's row apart: its one tag and its wave (T15). */
  rows: z
    .array(
      z.strictObject({
        service: IdentifierSchema,
        tag: z.strictObject({ text: z.string(), reason: z.string(), off: z.boolean() }).optional(),
        wave: z.strictObject({ n: z.int().positive(), after: z.string().optional() }).optional(),
        /** A Verify row's main run on the target; absent until core reads it. */
        mainRun: z.enum(["running", "green", "red", "not-read"]).optional(),
        /** The template PR a Verify fork merged. */
        merged: z
          .strictObject({ number: z.int().positive(), url: z.string(), at: ObservedAtSchema })
          .optional(),
        /** What a Verify fork's merge waits on, and when its grace ends. */
        verify: z
          .strictObject({
            state: z.enum(["running", "filtered", "awaiting", "held", "failed"]),
            /** A held fork's reason, in plain words. */
            reason: z.string().optional(),
            until: ObservedAtSchema.optional(),
            /** The top folders of a filtered merge's changed paths, when they were read. */
            folders: z.array(z.string()).optional(),
            /** The main run on the merge SHA, when one was read. */
            run: z.string().optional(),
          })
          .optional(),
      }),
    )
    .optional(),
  /** The timeline: the commits that reach forks, the releases and latest, oldest first, with the forks each holds. */
  timeline: z
    .strictObject({
      nodes: z.array(
        z.strictObject({
          kind: z.enum(["commit", "release", "latest", "fold"]),
          /** A commit's short SHA, a release's tag, "latest", or how many commits a fold holds. */
          label: z.string(),
          /** The release a latest node carries. */
          tag: z.string().optional(),
          /** What the node holds, newest first; a release lists every change since the release before it. */
          items: z.array(
            z.strictObject({
              title: z.string(),
              sha: z.string().optional(),
              pr: z.strictObject({ number: z.int().positive(), url: z.string() }).optional(),
              /** The release this change cut. */
              tag: z.string().optional(),
            }),
          ),
          /** The forks whose newest drawn node this is, one group per state. */
          groups: z.array(
            z.strictObject({
              tone: z.enum(["current", "behind", "verifying", "failed"]),
              label: z.string(),
              forks: z.array(
                z.strictObject({
                  service: IdentifierSchema,
                  /** The commit the fork's marker names, short. */
                  sha: z.string(),
                  link: LinkSchema.optional(),
                }),
              ),
            }),
          ),
        }),
      ),
      /** Forks whose position was not read: never placed on the line. */
      notRead: z.array(z.strictObject({ service: IdentifierSchema, reason: z.string() })),
      /** How many forks are off the line, as its pill reads. */
      unread: z.string().optional(),
    })
    .optional(),
  /** Next move: every fork not yet green on latest and the release PR, most urgent first. */
  todo: z
    .strictObject({
      rows: z.array(
        z.strictObject({
          kind: z.enum(["fork", "group", "release"]),
          /** The move an open PR waits on, written before the name. */
          verb: z.enum(["Merge", "Review"]).optional(),
          name: z.string(),
          version: z.string().optional(),
          tone: z.enum(["failed", "not-read", "behind", "verifying", "release"]),
          link: LinkSchema.optional(),
          status: z.string(),
          /** The words that open the status and how they read: approved in green. */
          lead: z.strictObject({ words: z.string(), tone: z.enum(["ok", "plain"]) }).optional(),
          /** Holds the status leaves out, one a line, for the row's hover. */
          hover: z.string().optional(),
          /** When the status began, for the window to write its age. */
          since: ObservedAtSchema.optional(),
          /** When the next sync opens this fork's PR, for the window to write in local time. */
          opens: ObservedAtSchema.optional(),
          /** A group's links as one count. */
          links: z.string().optional(),
          /** A group's forks, each with its own commit and link. */
          members: z
            .array(
              z.strictObject({
                service: IdentifierSchema,
                version: z.string().optional(),
                link: LinkSchema.optional(),
                /** A hold this fork has that the group's status leaves out. */
                note: z.string().optional(),
              }),
            )
            .optional(),
        }),
      ),
      /** What an empty table says instead. */
      idle: z
        .strictObject({
          title: z.string(),
          note: z.string().optional(),
          link: LinkSchema.optional(),
        })
        .optional(),
    })
    .optional(),
});
export const TemplateRunsSchema = z.strictObject({
  state: z.enum(["read", "empty", "partial", "not-read"]),
  rows: z.array(
    z.strictObject({
      id: z.int().positive(),
      workflow: z.string(),
      title: z.string().optional(),
      status: z.string(),
      result: z.string(),
      at: ObservedAtSchema,
      url: z.url({ protocol: /^https$/ }),
    }),
  ),
  read: ReadRecordSchema.optional(),
});
export const PlaceVisualSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("pips"),
    slots: z.array(SlotSchema),
    stopped: z.array(IdentifierSchema),
    horizon: z.strictObject({ count: z.int().positive(), text: z.string() }).optional(),
  }),
  z.strictObject({
    kind: z.literal("lifecycle"),
    lanes: z.array(
      LifecycleLaneSchema.refine(({ green, total }) => green <= total, {
        message: "Green runs exceed the total",
      }),
    ),
    greenSince: ObservedAtSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("rollout"),
    target: IdentifierSchema,
    slots: z.array(SlotSchema),
    projection: TemplateProjectionSchema.optional(),
    runs: TemplateRunsSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("forkColumns"),
    columns: z.array(
      z.strictObject({
        service: IdentifierSchema,
        count: z.int().nonnegative().nullable(),
        rules: z.array(z.string()),
        text: z.string(),
      }),
    ),
    program: z
      .strictObject({
        count: z.int().nonnegative().nullable(),
        rules: z.array(z.string()),
        text: z.string(),
      })
      .optional(),
    largest: z
      .strictObject({ label: z.string(), forks: z.int().positive(), text: z.string() })
      .optional(),
  }),
]);
const VISUAL_OF: Readonly<Record<(typeof PLACES)[number], string>> = {
  line: "pips",
  environment: "lifecycle",
  engineering: "rollout",
  security: "forkColumns",
};
export const PlaceRowSchema = z
  .strictObject({
    place: PlaceIdSchema,
    mark: MarkSchema,
    tone: ToneSchema,
    figure: z.string(),
    line: z.string(),
    reason: z.string().optional(),
    caveat: z.string().optional(),
    areas: z.array(AreaNameSchema),
    unread: unreadSchema(AreaNameSchema).optional(),
    /** Ids of the items the figure counts, of any tier; a Background item counted here has its home. */
    itemIds: z.array(IdentifierSchema),
    /** Ids of the place's items, of any tier, new since the last look; empty is not fresh. */
    fresh: z.strictObject({ itemIds: z.array(IdentifierSchema) }),
    visual: PlaceVisualSchema.optional(),
  })
  .refine(({ place, visual }) => !visual || visual.kind === VISUAL_OF[place], {
    message: "The visual is not this place's",
    path: ["visual", "kind"],
  });
/** Where a fork stands with an upstream change; unknown when core cannot prove which stage holds it. */
export const HorizonStageSchema = z.enum([
  "upstream",
  "queued",
  "held",
  "wont-land",
  "landed",
  "unknown",
]);
export const HorizonCardSchema = z.strictObject({
  id: IdentifierSchema,
  kind: ThemeKindSchema.or(z.literal("sync")),
  token: IdentifierSchema,
  services: z.array(
    z.strictObject({
      service: IdentifierSchema,
      stage: HorizonStageSchema,
      pr: PrRefSchema.optional(),
      at: ObservedAtSchema.optional(),
    }),
  ),
  needsYou: z.boolean(),
  mark: MarkSchema.optional(),
  verb: z.string().optional(),
  itemIds: z.array(IdentifierSchema),
  text: z.string(),
});
const total = (counts: readonly number[]) => counts.reduce((sum, count) => sum + count, 0);
const forkCount = z.strictObject({ service: IdentifierSchema, count: z.int().positive() });
export const HorizonSchema = z.strictObject({
  headline: z.string(),
  /** Compact conveyor totals; null when a missing read or unproved split prevents a total. */
  compact: z
    .strictObject({
      nextSyncCount: z.int().nonnegative().nullable(),
      heldCount: z.int().nonnegative().nullable(),
      heldPrCount: z.int().nonnegative().nullable(),
      currentForkCount: z.int().nonnegative().nullable(),
    })
    .optional(),
  stages: z
    .strictObject({
      upstream: z.strictObject({ count: z.int().nonnegative(), text: z.string() }),
      nextSync: z.strictObject({
        at: ObservedAtSchema.optional(),
        count: z.int().nonnegative().nullable(),
        services: z.array(IdentifierSchema),
        text: z.string(),
      }),
      held: z.strictObject({
        count: z.int().nonnegative().nullable(),
        prs: z.array(z.strictObject({ service: IdentifierSchema, pr: PrRefSchema })),
        services: z.array(IdentifierSchema),
        text: z.string(),
      }),
      forks: z.strictObject({ services: z.array(IdentifierSchema), text: z.string() }),
      wontLand: z.array(
        z.strictObject({
          service: IdentifierSchema,
          reason: z.enum(["stopped", "halted"]),
          count: z.int().nonnegative(),
          text: z.string(),
        }),
      ),
    })
    .optional(),
  cards: z.array(HorizonCardSchema).optional(),
  counts: z
    .strictObject({
      needYouCards: z.int().nonnegative(),
      toWatchCards: z.int().nonnegative(),
      surfaceItems: z.int().nonnegative(),
      text: z.string(),
    })
    .optional(),
  owed: z
    .strictObject({
      itemIds: z.array(IdentifierSchema).optional(),
      count: z.int().nonnegative(),
      services: z.array(forkCount),
      text: z.string(),
    })
    .refine(({ count, services }) => total(services.map((fork) => fork.count)) === count, {
      message: "Ports owed per fork do not sum to the count",
      path: ["count"],
    })
    .optional(),
});
const itemIds = z.array(IdentifierSchema).min(1);
export const DecisionGroupSchema = z.strictObject({
  id: IdentifierSchema,
  theme: IdentifierSchema,
  kind: ThemeKindSchema.optional(),
  token: z.string().optional(),
  scope: z.array(z.strictObject({ service: IdentifierSchema, pr: PrRefSchema.optional() })),
  itemIds,
  verb: z.string().optional(),
  text: z.string(),
});
export const DecisionsSchema = z
  .strictObject({
    items: z.int().nonnegative(),
    text: z.string(),
    groups: z.array(DecisionGroupSchema),
  })
  .refine(({ items, groups }) => total(groups.map((group) => group.itemIds.length)) === items, {
    message: "Groups do not hold the item count",
    path: ["items"],
  });
/** The four stations an item row's line glyph draws: sync PR, release/upstream PR, main, release. */
export const LineStationSchema = z.enum(["sync", "cascade", "main", "release"]);
export const AmbientLineSchema = z
  .strictObject({
    id: IdentifierSchema,
    itemIds,
    count: z.int().positive(),
    service: IdentifierSchema.optional(),
    station: LineStationSchema.optional(),
    pr: PrRefSchema.optional(),
    state: z.strictObject({ text: IdentifierSchema, tone: ToneSchema }).optional(),
    followUp: z.string().optional(),
    age: z.string().optional(),
    next: z.array(IdentifierSchema).optional(),
    origin: OriginSchema,
    text: z.string(),
  })
  .refine(({ count, itemIds }) => count === itemIds.length, {
    message: "A line's count is its item count",
    path: ["count"],
  });
export const AmbientRunSchema = z
  .strictObject({
    items: z.int().nonnegative(),
    text: z.string(),
    lines: z.array(AmbientLineSchema),
  })
  .refine(({ items, lines }) => total(lines.map((line) => line.count)) === items, {
    message: "Lines do not hold the item count",
    path: ["items"],
  });
export const AmbientSchema = z.strictObject({
  failing: AmbientRunSchema,
  inProgress: AmbientRunSchema,
});
export const CanWaitSchema = z.strictObject({
  chips: z.array(
    z.strictObject({
      text: IdentifierSchema,
      count: z.int().positive().optional(),
      service: IdentifierSchema.optional(),
    }),
  ),
  items: z.array(
    z.strictObject({
      id: IdentifierSchema,
      itemIds: z.array(IdentifierSchema),
      service: IdentifierSchema.optional(),
      text: z.string(),
      why: IdentifierSchema,
    }),
  ),
});
export const TodayDeadlineSchema = z.strictObject({
  at: ObservedAtSchema,
  reason: z.string(),
});
export const TodayMemberSchema = z.strictObject({
  id: IdentifierSchema,
  ids: z.array(IdentifierSchema),
  fork: z.string(),
  station: TodayMemberStationSchema.optional(),
  home: z.enum(["line", "environment", "engineering", "upstream", "security"]).optional(),
  subject: z.string().optional(),
  primary: LinkSchema.extend({ kind: LinkKindSchema }).optional(),
  since: ObservedAtSchema.optional(),
  age: z.string().optional(),
  cause: z.string(),
  effect: z.string(),
  steps: z.array(z.string()),
  blockedBy: IdentifierSchema.optional(),
  deadline: TodayDeadlineSchema.optional(),
  evidence: z.strictObject({
    areas: z.array(AreaNameSchema),
    attributed: z.enum(["item", "sweep"]),
    notRead: z.array(z.string()),
  }),
  brings: z.string().optional(),
  gate: ProgramPrGateSchema.optional(),
});
export const TodayStatusSchema = z.strictObject({
  n: z.int().nonnegative(),
  word: z.string(),
  atLeast: z.boolean().optional(),
});
export const TodayLineSchema = z.strictObject({
  id: IdentifierSchema,
  section: z.enum(["blocked", "waiting"]),
  subject: z.string(),
  headline: z.string(),
  what: z.string().optional(),
  detail: z.string().optional(),
  icon: z.enum(["tag", "bot", "pr"]).optional(),
  status: z.array(TodayStatusSchema).min(1).max(2).optional(),
  forks: z.array(z.string()).optional(),
  /** A short cause the read proved, beside the headline. */
  proved: z.string().optional(),
  cause: z.string(),
  effect: z.string(),
  steps: z.array(z.string()),
  deadline: TodayDeadlineSchema.optional(),
  age: z.string().optional(),
  rollout: z
    .strictObject({
      withoutPr: z.array(z.string()),
      /** Every fork of the rollout once, by stage. */
      tally: z
        .array(
          z.strictObject({
            state: z.enum([
              "merged",
              "to-review",
              "checking",
              "to-dispatch",
              "not-started",
              "not-read",
            ]),
            forks: z.array(z.string()),
          }),
        )
        .optional(),
    })
    .optional(),
  members: z.array(TodayMemberSchema),
});
export type TodayDeadline = z.infer<typeof TodayDeadlineSchema>;
export type TodayMember = z.infer<typeof TodayMemberSchema>;
export type TodayLine = z.infer<typeof TodayLineSchema>;
export type TodayEntry = { line: TodayLine; member: TodayMember };

/** Keep the situation line when at least one of its members belongs to the filter. */
export function fleetLines(lines: readonly TodayLine[], station: TodayMemberStation): TodayLine[] {
  return lines.flatMap((line) => {
    const members = line.members.filter((member) => member.station === station);
    if (!members.length) return [];
    const original = line.members;
    const forks = line.forks?.filter((fork) => members.some((member) => member.fork === fork));
    const status =
      line.status?.length === 1 &&
      line.status[0]?.n === original.length &&
      line.forks?.length === original.length
        ? line.status.map((pair) => ({ ...pair, n: members.length }))
        : line.status;
    return [
      {
        ...line,
        members,
        ...(forks?.length ? { forks } : {}),
        ...(status ? { status } : {}),
      },
    ];
  });
}

/**
 * Today's members on Blocked and Waiting on you, each once in line order: the one count of what is
 * yours, behind the sidebar's Today row, the dock badge and the tray tooltip.
 */
export function todayMembers(briefing: { lines?: readonly TodayLine[] | undefined }): TodayEntry[] {
  const seen = new Set<string>();
  return (briefing.lines ?? []).flatMap((line) =>
    line.members.flatMap((member) => {
      if (seen.has(member.id)) return [];
      seen.add(member.id);
      return [{ line, member }];
    }),
  );
}

export interface TodayCounts {
  total: number;
  blocked: number;
  waiting: number;
}

/** The one Today count, in line order: Status wins, with old snapshots and duplicate objects handled. */
export function todayCounts(briefing: { lines?: readonly TodayLine[] | undefined }): TodayCounts {
  const counts: TodayCounts = { total: 0, blocked: 0, waiting: 0 };
  const seen = new Set<string>();
  const lines = briefing.lines ?? [];
  const operation = (line: TodayLine) =>
    line.status
      ? line.what === "Provider changes" || (line.what === "Alert" && (line.forks?.length ?? 0) > 1)
      : line.subject === "Template" || line.subject === "Upstream" || line.subject === "Security";
  const add = (section: TodayLine["section"], count: number) => {
    counts[section] += count;
    counts.total += count;
  };
  for (const line of lines) {
    if (!line.status && operation(line)) {
      for (const member of line.members) seen.add(member.id);
      add(line.section, 1);
      continue;
    }
    const fresh = line.members.filter((member) => {
      if (seen.has(member.id)) return false;
      seen.add(member.id);
      return true;
    });
    if (!fresh.length) continue;
    if (line.status) {
      const total = line.status.reduce((sum, pair) => sum + pair.n, 0);
      if (operation(line)) {
        add(line.section, 1);
        continue;
      }
      if (line.forks && total === line.forks.length && fresh.length !== line.members.length) {
        const removed = new Set(
          line.members.filter((member) => !fresh.includes(member)).map(({ fork }) => fork),
        );
        add(line.section, line.forks.filter((fork) => !removed.has(fork)).length);
        continue;
      }
      add(line.section, total);
      continue;
    }
    const oldRollout = /^(\d+) forks?$/.exec(line.subject)?.[1];
    if (
      oldRollout &&
      line.members.length === 1 &&
      line.members[0]?.id === "rollout" &&
      fresh.length === 1
    ) {
      add(line.section, Number(oldRollout));
      continue;
    }
    add(line.section, fresh.length);
  }
  return counts;
}

export const TodayCountSchema = z.strictObject({
  kind: IdentifierSchema,
  label: IdentifierSchema,
  count: z.int().nonnegative(),
  tone: ToneSchema,
  names: z.array(z.string()),
  urls: z.array(z.string()),
});
export const TodayHistorySchema = z.strictObject({
  basis: z.enum(["seen", "fallback", "history-short", "stale"]),
  from: ObservedAtSchema,
  asOf: ObservedAtSchema.optional(),
  rows: z.array(
    z.strictObject({
      workflow: z.enum(["sync", "template"]),
      label: IdentifierSchema,
      place: z.enum(["line", "engineering"]),
      at: ObservedAtSchema.optional(),
      counts: z.array(TodayCountSchema),
      notRead: z.array(z.string()),
    }),
  ),
});
export const TodaySummarySchema = z.strictObject({
  fleet: TodayFleetSchema.optional(),
  causes: CanWaitCausesSchema.optional(),
  canWait: z.array(
    z.strictObject({
      id: IdentifierSchema,
      label: IdentifierSchema,
      place: z.enum(["releases", "engineering", "security"]),
      counts: z.array(TodayCountSchema),
      notRead: z.array(z.string()),
    }),
  ),
  moving: z
    .array(
      z.strictObject({
        id: IdentifierSchema,
        label: IdentifierSchema,
        place: z.enum(["line", "environment", "engineering", "upstream"]),
        time: IdentifierSchema,
        at: ObservedAtSchema.optional(),
        count: z.int().nonnegative(),
        names: z.array(z.string()),
        noun: z.string().optional(),
        station: z
          .enum(["upstream", "sync", "integration", "main", "template", "environment"])
          .optional(),
        detail: z.string().optional(),
        what: z.string().optional(),
        fork: z.string().optional(),
        link: LinkSchema.optional(),
        age: z.string().optional(),
        notRead: z.array(z.string()).optional(),
      }),
    )
    .refine((rows) => rows.filter(({ at }) => at !== undefined).length <= 3, {
      message: "Today keeps at most three scheduled moving rows",
    }),
  history: TodayHistorySchema,
  // The last look on an earlier day than the push; absent when none is known.
  newFrom: ObservedAtSchema.optional(),
});
export type TodaySummary = z.infer<typeof TodaySummarySchema>;
export type TodayHistory = z.infer<typeof TodayHistorySchema>;

export const BriefingSchema = z.strictObject({
  sweptAt: ObservedAtSchema.optional(),
  nextSyncAt: ObservedAtSchema.optional(),
  doctor: DoctorViewSchema,
  headline: z.string(),
  summary: z.string(),
  lines: z.array(TodayLineSchema).optional(),
  today: TodaySummarySchema.optional(),
  focus: z.array(FocusItemSchema),
  rest: z.array(FocusItemSchema),
  themes: z.array(ThemeSchema),
  horizon: HorizonSchema,
  flow: UpstreamViewSchema,
  environment: EnvironmentSchema,
  repositories: RepositoriesSchema,
  verdict: VerdictSchema.optional(),
  since: SinceSchema.optional(),
  places: z
    .array(PlaceRowSchema)
    .refine(
      (rows) =>
        rows.every(
          ({ place }, index) =>
            index === 0 || PLACES.indexOf(place) > PLACES.indexOf(rows[index - 1]?.place ?? place),
        ),
      { message: "Places repeat or leave sidebar order" },
    )
    .optional(),
  decisions: DecisionsSchema.optional(),
  ambient: AmbientSchema.optional(),
  canWait: CanWaitSchema.optional(),
});
export const ItemAttentionSchema = z.strictObject({
  attention: AttentionTierSchema,
  due: z.strictObject({ at: ObservedAtSchema, before: IdentifierSchema }).optional(),
  owned: z.boolean(),
  origin: OriginSchema.optional(),
});
export const WatchItemSchema = FocusItemSchema.extend(ItemAttentionSchema.shape);
export const WatchBriefingSchema = BriefingSchema.extend({
  focus: z.array(WatchItemSchema),
  rest: z.array(WatchItemSchema),
});

export type WatchItem = z.infer<typeof WatchItemSchema>;
export type WatchBriefing = z.infer<typeof WatchBriefingSchema>;
export type ItemAttention = z.infer<typeof ItemAttentionSchema>;
export type Link = z.infer<typeof LinkSchema>;
export type LinkKind = z.infer<typeof LinkKindSchema>;
export type Actor = z.infer<typeof ActorSchema>;
export type FocusItem = z.infer<typeof FocusItemSchema>;
export type ThemeFork = z.infer<typeof ThemeForkSchema>;
export type ThemeKind = z.infer<typeof ThemeKindSchema>;
export type Theme = z.infer<typeof ThemeSchema>;
export type DoctorView = z.infer<typeof DoctorViewSchema>;
export type EnvState = z.infer<typeof EnvStateSchema>;
export type EnvEvent = z.infer<typeof EnvEventSchema>;
export type EnvLane = z.infer<typeof EnvLaneSchema>;
export type Environment = z.infer<typeof EnvironmentSchema>;
export type Briefing = z.infer<typeof BriefingSchema>;
export type Mark = z.infer<typeof MarkSchema>;
export type AttentionTier = z.infer<typeof AttentionTierSchema>;
export type Origin = z.infer<typeof OriginSchema>;
export type SlotState = z.infer<typeof SlotStateSchema>;
export type Slot = z.infer<typeof SlotSchema>;
export type Verdict = z.infer<typeof VerdictSchema>;
export type SinceRow = z.infer<typeof SinceRowSchema>;
export type Since = z.infer<typeof SinceSchema>;
export type PlaceId = z.infer<typeof PlaceIdSchema>;
export type PlaceVisual = z.infer<typeof PlaceVisualSchema>;
export type TemplateProjection = z.infer<typeof TemplateProjectionSchema>;
export type TemplateRuns = z.infer<typeof TemplateRunsSchema>;
export type PlaceRow = z.infer<typeof PlaceRowSchema>;
export type HorizonStage = z.infer<typeof HorizonStageSchema>;
export type HorizonCard = z.infer<typeof HorizonCardSchema>;
export type Horizon = z.infer<typeof HorizonSchema>;
export type DecisionGroup = z.infer<typeof DecisionGroupSchema>;
export type Decisions = z.infer<typeof DecisionsSchema>;
export type LineStation = z.infer<typeof LineStationSchema>;
export type AmbientLine = z.infer<typeof AmbientLineSchema>;
export type AmbientRun = z.infer<typeof AmbientRunSchema>;
export type Ambient = z.infer<typeof AmbientSchema>;
export type CanWait = z.infer<typeof CanWaitSchema>;
