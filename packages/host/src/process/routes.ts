// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { DatabaseSync } from "node:sqlite";
import {
  type LastSweep,
  type Message,
  PROTOCOL_VERSION,
  type RolloutPage,
  type SweepProgress,
  type SweepStatus,
  SweepStatusSchema,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import {
  type CollectorCache,
  type CoreContext,
  cacheSchema,
  createSweeper,
  type Exec,
  emptyFacts,
  type Facts,
  factsSchema,
  type InspectOptions,
  type Rollout,
  rolloutSchema,
  runsObservedAt,
  type ServiceDef,
  SWEEP_MS,
  type SweepState,
  servicesSchema,
  sweepStateSchema,
} from "@spi-code/core";
import { z } from "zod";
import { resolveInspect } from "../inspect/resolve.js";
import { createSeenStore } from "../store/seen.js";
import { createSnapshotStore, type SnapshotRecord } from "../store/snapshots.js";
import { sweepEvidence } from "../sweep/evidence.js";
import { emptySweepStatus, SWEEP_SCHEDULE, type SweepSchedulerStatus } from "../sweep/status.js";
import { type LatestSweep, latestSweep } from "../threads/context/sweep.js";
import {
  baselineItems,
  earlierLook,
  parseSeenItems,
  type SeenBaseline,
  type SeenItem,
  seenBriefing,
  seenSince,
  sinceFromSweep,
} from "../watch/seen.js";
import type { HostRoutes, HostSend } from "./port.js";

export interface WatchRoutesOptions {
  /** Opens the migrated WAL store on first use; the routes never close it. */
  readonly db: () => DatabaseSync;
  readonly fleet: string;
  readonly ctx: CoreContext;
  readonly appData: string;
  /** Runs the inspector's on-demand reads. */
  readonly exec: Exec;
  readonly inspect?: InspectOptions;
  readonly onError: (error: unknown) => void;
  readonly requestSweep?: (request: {
    now?: true | undefined;
    scope?: "rollout" | undefined;
  }) => Promise<boolean>;
  readonly sweepProgress?: () => SweepProgress | undefined;
  readonly onResolvedServices?: (services: readonly ServiceDef[]) => void;
  /** The rollout as it stands now, put on every view sent. */
  readonly rolloutPage?: () => RolloutPage | undefined;
}

/** The snapshot key a SweepService writes for this context's fleet. */
export function watchFleet(ctx: CoreContext): string {
  return ctx.stackRepo;
}

const persistedSchema = z.object({
  facts: z.custom<Facts>((value) => typeof value === "object" && value !== null),
  resolvedServices: servicesSchema.optional(),
  resolvedRollout: rolloutSchema.nullable().optional(),
  cache: z
    .object({
      budget: cacheSchema.shape.budget.extend({ floor: z.unknown().optional() }),
      releases: z.unknown().optional(),
    })
    .optional(),
});

const SweepBudgetSchema = SweepStatusSchema.omit({
  nextSweepAt: true,
  forceCooldownUntil: true,
  schedule: true,
  lastSweep: true,
});
type SweepBudget = z.infer<typeof SweepBudgetSchema>;

interface Persisted {
  view: ViewSnapshot;
  status: SweepBudget;
  facts: Facts | undefined;
  releases: unknown;
  resolvedServices: readonly ServiceDef[] | undefined;
  resolvedRollout: Rollout | null | undefined;
  /** The sweep state the view was projected from, unparsed. */
  state: unknown;
  /** The sweep state parsed, with its reads; undefined when this build cannot read it. */
  readonly evidence: () => StateEvidence | undefined;
}

interface StateEvidence {
  state: SweepState<CollectorCache>;
  evidence: ReturnType<typeof sweepEvidence>;
}

interface Shown {
  items: SeenItem[];
  observedAt: number | null;
  pullsAt: number | null;
}

/** Adds to a view of this snapshot what is new since the look before it. */
type Marked = { cursor: number; apply: (view: ViewSnapshot) => ViewSnapshot };

function persisted({ cursor, envelope, facts }: SnapshotRecord): Persisted {
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
    throw new TypeError("Invalid stored Watch envelope");
  }
  const view = ViewSnapshotSchema.parse({ ...envelope, cursor });
  let parsed: { value: StateEvidence | undefined } | undefined;
  const state = persistedSchema.safeParse(facts);
  const budget = state.success ? state.data.cache?.budget : undefined;
  const floor = SweepBudgetSchema.shape.floor.safeParse(budget?.floor);
  const status = SweepBudgetSchema.parse({
    remaining: budget?.remaining == null ? null : Math.floor(budget.remaining),
    ...(floor.success && floor.data !== undefined ? { floor: floor.data } : {}),
    resetAt: budget?.resetAt ?? null,
    deferredAreas: (budget?.deferred ?? []).map(({ area, reason }) => ({ area, reason })),
  });
  return {
    view,
    status,
    facts: state.success ? { ...emptyFacts(), ...state.data.facts } : undefined,
    releases: state.success ? state.data.cache?.releases : undefined,
    resolvedServices: state.success ? state.data.resolvedServices : undefined,
    resolvedRollout: state.success ? state.data.resolvedRollout : undefined,
    state: facts,
    evidence: () => {
      if (!parsed) {
        const full = sweepStateSchema(factsSchema, cacheSchema).safeParse(facts);
        parsed = {
          value: full.success
            ? {
                state: full.data,
                evidence: sweepEvidence(full.data, SWEEP_MS, new Date(view.sweptAt)),
              }
            : undefined,
        };
      }
      return parsed.value;
    },
  };
}

/**
 * Watch requests over the port, including queue items, steps, MRs, releases, repositories,
 * the upstream plan and its forks, and what the tree and views select: services, workflow runs,
 * maintenance holds and Horizon themes.
 * One window subscribes at a time: a reload's subscription replaces the previous connection's.
 */
export class WatchRoutes {
  private store: ReturnType<typeof createSnapshotStore> | undefined;
  /** The last snapshot read, shared by every caller; nothing may mutate it. */
  private kept: Persisted | undefined;
  private seenStore: ReturnType<typeof createSeenStore> | undefined;
  private subscriber: { send: HostSend; cursor: number } | undefined;
  private marked: Marked | undefined;
  /** The latest snapshot's view at the step a later poll read; memory only. */
  private polled: ViewSnapshot | undefined;
  private polledSequence = 0;
  private rolloutSequence = 0;
  private progress: SweepProgress | undefined;
  private progressSequence = 0;
  private nextSweepAt: string | null = null;
  private forceCooldownUntil: number | null = null;
  private lastSweep: LastSweep | null = null;
  private statusSequence = 0;

  readonly routes: HostRoutes = {
    "view.subscribe": (message, send) => {
      if (message.type !== "view.subscribe") return;
      this.subscriber = { send, cursor: message.payload.fromCursor };
      // The live order: a snapshot, then the progress feed, then the status it settles.
      const replayProgress = () => {
        const progress = this.options.sweepProgress?.() ?? this.progress;
        if (progress) this.sendProgress(progress);
      };
      if (!this.flush(replayProgress)) {
        replayProgress();
        this.sendStatus(send, `sweep-status-replay-${++this.statusSequence}`);
      }
    },
    "view.acknowledge": (message) => {
      if (message.type !== "view.acknowledge") return;
      this.acknowledge(message.payload.cursor);
    },
    "inspect.request": (message, send) => this.inspect(message, send),
    "sweep.request": async (message) => {
      if (message.type !== "sweep.request") return;
      if (!this.options.requestSweep) throw new Error("Watch sweep requests are not configured");
      await this.options.requestSweep(message.payload);
    },
  };

  readonly savedSweep: LatestSweep;

  constructor(private readonly options: WatchRoutesOptions) {
    this.savedSweep = latestSweep(() => {
      const snapshot = this.latest();
      if (!snapshot?.facts) return undefined;
      const parsed = snapshot.evidence();
      const evidence = parsed?.evidence;
      const reads = parsed
        ? { ...parsed.evidence.reads, releases: parsed.state.cache.releases.records }
        : {};
      const { view, facts, releases, resolvedServices, resolvedRollout } = snapshot;
      return {
        view,
        facts,
        releases,
        resolvedServices,
        resolvedRollout,
        reads,
        ...(evidence ? { envelopeReads: evidence.envelopeReads, modelReads: evidence.reads } : {}),
      };
    }, options);
    if (options.onResolvedServices) {
      try {
        const services = this.latest()?.resolvedServices;
        if (services !== undefined) options.onResolvedServices(services);
      } catch (error) {
        options.onError(error);
      }
    }
  }

  /**
   * The stored budget with this host run's schedule state; a store that cannot be read leaves
   * the budget unknown rather than dropping the schedule.
   */
  get status(): SweepStatus {
    let budget: SweepBudget | undefined;
    try {
      budget = this.latest()?.status;
    } catch (error) {
      this.options.onError(error);
    }
    return {
      ...emptySweepStatus(),
      ...budget,
      nextSweepAt: this.nextSweepAt,
      forceCooldownUntil: this.activeForceCooldown,
      schedule: SWEEP_SCHEDULE,
      lastSweep: this.lastSweep,
    };
  }

  /** Records a scheduler transition and sends the subscriber the whole sweep.status. */
  publishStatus(status: SweepSchedulerStatus): void {
    this.nextSweepAt = status.nextSweepAt;
    this.forceCooldownUntil = status.forceCooldownUntil;
    if (
      status.lastSweep &&
      (!this.lastSweep ||
        Date.parse(status.lastSweep.startedAt) >= Date.parse(this.lastSweep.startedAt))
    ) {
      this.lastSweep = status.lastSweep;
    }
    const subscriber = this.subscriber;
    if (!subscriber) return;
    try {
      this.sendStatus(subscriber.send, `sweep-schedule-${++this.statusSequence}`);
    } catch (error) {
      this.options.onError(error);
    }
  }

  private sendStatus(send: HostSend, id: string): void {
    send({
      version: PROTOCOL_VERSION,
      id,
      kind: "event",
      type: "sweep.status",
      payload: this.status,
    });
  }

  private get activeForceCooldown(): number | null {
    return this.forceCooldownUntil !== null &&
      this.forceCooldownUntil > this.options.ctx.clock.now().getTime()
      ? this.forceCooldownUntil
      : null;
  }

  /** Pushes a snapshot newer than the subscriber's cursor, with its sweep status. */
  publish(): void {
    try {
      this.flush();
    } catch (error) {
      this.options.onError(error);
    }
  }

  /** Pushes the latest snapshot's view as a poll moved it, at the same cursor. */
  publishPolled(view: ViewSnapshot): void {
    try {
      this.polled = view;
      const { subscriber, marked } = this;
      if (subscriber?.cursor !== view.cursor || marked?.cursor !== view.cursor) return;
      this.sendView(
        subscriber.send,
        `snapshot-${view.cursor}-polled-${++this.polledSequence}`,
        marked.apply(view),
      );
    } catch (error) {
      this.options.onError(error);
    }
  }

  /** Sends the last view again, at the same cursor, for a rollout that moved between reads. */
  publishRollout(): void {
    try {
      const { subscriber, marked } = this;
      if (!subscriber || this.flush() || marked?.cursor !== subscriber.cursor) return;
      const latest = this.latest()?.view;
      const view = this.polled?.cursor === marked.cursor ? this.polled : latest;
      if (view?.cursor !== marked.cursor) return;
      const id = `snapshot-${view.cursor}-rollout-${++this.rolloutSequence}`;
      this.sendView(subscriber.send, id, marked.apply(view));
    } catch (error) {
      this.options.onError(error);
    }
  }

  publishProgress(progress: SweepProgress): void {
    if (
      this.progress &&
      this.progress.sweep !== progress.sweep &&
      Date.parse(progress.startedAt) < Date.parse(this.progress.startedAt)
    )
      return;
    this.progress = progress;
    try {
      this.sendProgress(progress);
    } catch (error) {
      this.options.onError(error);
    }
  }

  private sendProgress(progress: SweepProgress): void {
    this.subscriber?.send({
      version: PROTOCOL_VERSION,
      id: `sweep-progress-${progress.sweep}-${++this.progressSequence}`,
      kind: "event",
      type: "sweep.progress",
      payload: progress,
    });
  }

  /** Wraps a sweeper factory so each committed snapshot is published. */
  sweeper(base: typeof createSweeper = createSweeper): typeof createSweeper {
    return (options) =>
      base({
        ...options,
        persist: {
          ...options.persist,
          save: async (state, kind) => {
            await options.persist.save(state, kind);
            this.options.onResolvedServices?.(
              state.resolvedServices ?? this.options.ctx.fleet.services,
            );
            this.publish();
          },
        },
      });
  }

  private latest(): Persisted | undefined {
    this.store ??= createSnapshotStore(this.options.db());
    const cursor = this.store.latestCursor(this.options.fleet);
    if (this.kept && this.kept.view.cursor === cursor) return this.kept;
    this.kept = undefined;
    const record = this.store.latestSnapshot(this.options.fleet);
    this.kept = record && persisted(record);
    return this.kept;
  }

  private seen() {
    this.seenStore ??= createSeenStore(this.options.db());
    return this.seenStore;
  }

  /** The stored acknowledgement; a row this build cannot read counts as never acknowledged. */
  private baseline(): SeenBaseline | undefined {
    const record = this.seen().baseline(this.options.fleet);
    const items = record ? parseSeenItems(record.items) : undefined;
    if (!record || !items) return undefined;
    const at = new Date(record.at);
    const observed = record.observedAt === null ? undefined : new Date(record.observedAt);
    const pulls = record.pullsAt === null ? undefined : new Date(record.pullsAt);
    const earlier = record.earlierAt === null ? undefined : new Date(record.earlierAt);
    return {
      cursor: record.cursor,
      ...(Number.isNaN(at.getTime()) ? {} : { at: at.toISOString() }),
      ...(observed === undefined || Number.isNaN(observed.getTime())
        ? {}
        : { observedAt: observed.toISOString() }),
      ...(pulls === undefined || Number.isNaN(pulls.getTime())
        ? {}
        : { pullsAt: pulls.toISOString() }),
      ...(earlier === undefined || Number.isNaN(earlier.getTime())
        ? {}
        : { earlierAt: earlier.toISOString() }),
      items,
    };
  }

  /** When the snapshot's runs and open PRs were read, from its persisted sweep; null when it cannot tell. */
  private observed(snapshot: Persisted): Pick<Shown, "observedAt" | "pullsAt"> {
    const unknown = { observedAt: null, pullsAt: null };
    try {
      const parsed = snapshot.evidence();
      if (!parsed) return unknown;
      const { facts } = parsed.state;
      const { reads } = parsed.evidence;
      const at = runsObservedAt(facts, reads);
      const pulls = (reads.github ?? [])
        .filter(({ object }) => facts.github.data?.repos[object])
        .flatMap(({ observedAt, retainedFrom, failure }) => {
          const read = retainedFrom ?? (failure === undefined ? observedAt : undefined);
          return read === undefined ? [] : [Date.parse(read)];
        });
      const known = (time: number) => (Number.isSafeInteger(time) ? time : null);
      return {
        observedAt: known(at === undefined ? Number.NaN : Date.parse(at)),
        pullsAt: known(Math.min(...pulls)),
      };
    } catch (error) {
      this.options.onError(error);
      return unknown;
    }
  }

  /**
   * Seeds the baseline for a first push: first sight is quiet, and only what arrives after it
   * counts as arrived.
   */
  private seed(cursor: number, shown: Shown): SeenBaseline {
    const now = this.options.ctx.clock.now().getTime();
    this.seen().acknowledge(this.options.fleet, cursor, shown.items, now, shown.observedAt, {
      pullsAt: shown.pullsAt,
    });
    return { cursor, at: new Date(now).toISOString(), items: shown.items };
  }

  /** Keeps what acknowledging the snapshot needs, before the window can see its cursor. */
  private show(latest: Persisted): Shown {
    const shown = {
      items: baselineItems(latest.view.briefing),
      ...this.observed(latest),
    };
    this.store ??= createSnapshotStore(this.options.db());
    this.store.recordShown(
      this.options.fleet,
      latest.view.cursor,
      shown,
      this.options.ctx.clock.now().getTime(),
    );
    return shown;
  }

  /**
   * Records the briefing the window showed at `cursor` as the seen baseline. It writes only the
   * baseline: stations, the count and the stored snapshots are untouched. Unknown, expired or
   * older cursors are ignored.
   */
  private acknowledge(cursor: number): void {
    this.store ??= createSnapshotStore(this.options.db());
    const now = this.options.ctx.clock.now().getTime();
    const shown = this.store.shownAt(this.options.fleet, cursor, now);
    const items = parseSeenItems(shown?.items);
    if (!shown || !items) return;
    const earlier = earlierLook(this.baseline(), new Date(now), this.options.ctx.timeZone);
    this.seen().acknowledge(this.options.fleet, cursor, items, now, shown.observedAt, {
      pullsAt: shown.pullsAt,
      earlierAt: earlier === undefined ? null : Date.parse(earlier),
    });
  }

  /** The since pips rebuilt from the persisted sweep from `at`; undefined keeps the stored ones. */
  private sinceFrom(latest: Persisted, at: string): ReturnType<typeof sinceFromSweep> {
    try {
      return sinceFromSweep(latest.view, latest.state, this.options.ctx, at);
    } catch (error) {
      this.options.onError(error);
      return undefined;
    }
  }

  /** True when it sent a snapshot and its sweep.status. */
  private flush(beforeStatus?: () => void): boolean {
    const subscriber = this.subscriber;
    if (!subscriber) return false;
    const latest = this.latest();
    if (!latest || latest.view.cursor <= subscriber.cursor) return false;
    const cursor = latest.view.cursor;
    const shown = this.show(latest);
    const prior = this.baseline();
    const baseline = prior ?? this.seed(cursor, shown);
    const newFrom = earlierLook(prior, this.options.ctx.clock.now(), this.options.ctx.timeZone);
    let since: ReturnType<typeof sinceFromSweep>;
    const apply = (view: ViewSnapshot) => ({
      ...view,
      briefing: seenBriefing(
        view.briefing,
        prior,
        (at) => (since ??= this.sinceFrom(latest, at)),
        newFrom,
      ),
      seen: seenSince(baseline, view.briefing),
    });
    this.marked = { cursor, apply };
    const view = this.polled?.cursor === cursor ? this.polled : latest.view;
    this.sendView(subscriber.send, `snapshot-${cursor}`, apply(view));
    beforeStatus?.();
    subscriber.send({
      version: PROTOCOL_VERSION,
      id: `sweep-status-${cursor}`,
      kind: "event",
      type: "sweep.status",
      payload: {
        ...latest.status,
        nextSweepAt: this.nextSweepAt,
        forceCooldownUntil: this.activeForceCooldown,
        schedule: SWEEP_SCHEDULE,
        lastSweep: this.lastSweep,
      },
    });
    subscriber.cursor = cursor;
    return true;
  }

  private sendView(send: HostSend, id: string, view: ViewSnapshot): void {
    const rolloutPage = this.options.rolloutPage?.();
    const payload = rolloutPage ? { ...view, rolloutPage } : view;
    send({ version: PROTOCOL_VERSION, id, kind: "event", type: "view.snapshot", payload });
  }

  private async inspect(message: Message, send: HostSend): Promise<void> {
    if (message.type !== "inspect.request") return;
    const notFound = (text: string) =>
      send({
        version: PROTOCOL_VERSION,
        id: message.id,
        kind: "response",
        type: "error",
        payload: { code: "not_found", message: text },
      });
    const latest = this.latest();
    const facts = latest?.facts;
    if (!latest || !facts) {
      notFound("No sweep has been persisted for this fleet");
      return;
    }
    const result = await resolveInspect(
      {
        view: latest.view,
        facts,
        releases: latest.releases,
        resolvedServices: latest.resolvedServices,
        resolvedRollout: latest.resolvedRollout,
        reads: this.savedSweep()?.reads ?? {},
      },
      message.payload.id,
      this.options,
    );
    if (!result) {
      notFound("Nothing in the latest sweep has this id");
      return;
    }
    send({
      version: PROTOCOL_VERSION,
      id: message.id,
      kind: "response",
      type: "inspect.result",
      payload: result,
    });
  }
}
