// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import type { Clock } from "../clock.js";
import { servicesSchema } from "../collect/fleet.js";
import type { Fleet, ServiceDef } from "../config.js";
import type { CoreContext } from "../context.js";
import { envelopeOf, type ReadCompleteness, type ReadRecord } from "../evidence/index.js";
import type { Exec } from "../exec/port.js";
import { AREAS, type AreaName, emptyFacts, type Facts, type Measured } from "../facts.js";
import { ForgeError } from "../forge.js";
import { buildModel, type Model } from "../model/index.js";
import { keepStops } from "../model/rollout-stop.js";
import { type Rollout, rolloutSchema } from "../rollout.js";
import { errorText } from "../util.js";
import { readRecordSchema } from "./record.js";

export type SweepReads = Partial<Record<AreaName | "persist", readonly ReadRecord[]>>;

export type SweepSource = AreaName | "releases";
export type SweepReasonCode = "signin" | "budget" | "throttled" | "cadence" | "limit"
  | "unavailable" | "timeout" | "save" | "other";
export type SweepReadDecision = boolean | {
  readonly state: "deferred" | "skipped" | "throttled";
  readonly reason: string;
  readonly resumeAt?: string;
  readonly code?: SweepReasonCode;
};

export type SweepSourceProgress = {
  readonly kind: "source";
  readonly source: SweepSource;
} & (
  | { readonly state: "reading"; readonly startedAt: string }
  | {
    readonly state: "read" | "cut" | "deferred" | "skipped" | "throttled" | "failed";
    readonly endedAt: string;
    readonly reason?: string;
    readonly code?: SweepReasonCode;
    readonly completeness?: ReadCompleteness;
    readonly resumeAt?: string;
    readonly incomplete?: { readonly count: number; readonly total: number };
    /** Reads that failed in a source that still read; services are fleet ids, empty when a failed read is not a fork's. */
    readonly failed?: { readonly count: number; readonly services: readonly string[] };
    /** Reads a source that read carried over from an earlier sweep, and the oldest one's observation. */
    readonly reused?: { readonly count: number; readonly from: string };
  }
);

export type SweepProgress = SweepSourceProgress | {
  readonly kind: "throttle";
  readonly source: SweepSource;
  readonly reason: string;
  readonly resumeAt: string;
  readonly code: "throttled";
} | {
  readonly kind: "failed";
  readonly endedAt: string;
  readonly reason: string;
  readonly code: SweepReasonCode;
};
/** Ordered boundaries and live waits; only the caller's snapshot commit confirms success. */
export type SweepProgressHook = (event: SweepProgress) => void;

function failedServices(failed: readonly ReadRecord[], fleet: Fleet | undefined): string[] {
  const services = new Set<string>();
  for (const record of failed) {
    const names = [record.source, record.object, record.object.split("@")[0]];
    const fork = fleet?.forks.find((f) => names.includes(f.repo) || names.includes(f.upstream));
    if (!fork) return [];
    services.add(fork.id);
  }
  return [...services];
}

/**
 * A source whose reads all failed, or whose area named a cause, failed. One where some reads
 * failed and the rest read is cut: it carries what it read and which reads failed.
 */
export function sweepReadProgress(
  source: SweepSource, records: readonly ReadRecord[], endedAt: string,
  failureCode?: SweepReasonCode, failureReason?: string, fleet?: Fleet,
): Exclude<SweepSourceProgress, { state: "reading" }> {
  const { completeness } = envelopeOf(records, { intervalMs: 0, now: Date.parse(endedAt) });
  const failedRecords = records.filter((record) => record.failure !== undefined);
  const failure = failedRecords[0]?.failure;
  const partial = failure !== undefined && failedRecords.length < records.length && failureCode === undefined;
  const state = failure !== undefined && !partial ? "failed"
    : completeness.kind === "cut" || partial ? "cut" : "read";
  const reason = state === "failed" ? failureReason ?? failure
    : completeness.kind === "cut" ? completeness.reason : undefined;
  const count = records.filter((record) => record.failure === undefined && record.completeness.kind === "cut").length;
  return {
    kind: "source", source, endedAt,
    state,
    completeness,
    ...(reason === undefined ? {} : { reason, code: state === "failed" ? failureCode ?? "other" : "limit" }),
    ...(state === "cut" ? { incomplete: { count, total: records.length } } : {}),
    ...(partial ? {
      failed: { count: failedRecords.length, services: failedServices(failedRecords, fleet) },
    } : {}),
  };
}

/** Reads observed before this read began were reused from an earlier sweep, not read again. */
function reusedReads(records: readonly ReadRecord[], startedAt: string) {
  const start = Date.parse(startedAt);
  const reused = records.filter((record) =>
    record.failure === undefined && record.retainedFrom === undefined &&
    Date.parse(record.observedAt) < start);
  if (reused.length === 0) return {};
  const from = reused.map((record) => record.observedAt)
    .reduce((oldest, at) => (Date.parse(at) < Date.parse(oldest) ? at : oldest));
  return { reused: { count: reused.length, from } };
}

export function sweepFailureProgress(
  source: SweepSource, error: unknown, records: readonly ReadRecord[], endedAt: string,
): Exclude<SweepSourceProgress, { state: "reading" }> {
  // A throw supplies no current read set; retained records cannot count as new reads.
  const { incomplete: _incomplete, failed: _failed, ...outcome } = sweepReadProgress(source, records, endedAt);
  const throttled = error instanceof ForgeError && error.kind === "throttle";
  return {
    ...outcome,
    state: throttled ? "throttled" : "failed",
    reason: errorText(error) || "Unknown error",
    code: sweepErrorCode(error),
    ...(throttled ? { resumeAt: error.resumeAt ?? endedAt } : {}),
  };
}

function sweepErrorCode(error: unknown): SweepReasonCode {
  if (error instanceof ForgeError) {
    if (error.kind === "signin") return "signin";
    if (error.kind === "throttle") return "throttled";
    if (error.kind === "gateway") return "unavailable";
    if (error.kind === "cut") return "limit";
  }
  return "other";
}

export interface SweepState<C> {
  facts: Facts;
  cache: C;
  reads: SweepReads;
  /** The roster resolved for this save, absent in snapshots written by earlier builds. */
  resolvedServices?: readonly ServiceDef[] | undefined;
  /** The rollout resolved for this save; null means the resolved context had no rollout. */
  resolvedRollout?: Rollout | null | undefined;
}

export interface SweepPersist<C> {
  load(): Promise<unknown>;
  save(state: SweepState<C>, kind?: "sweep" | "scoped"): Promise<void>;
}

export interface SweepInput<C> extends SweepState<C> {
  readonly ctx: CoreContext;
  readonly exec: Exec;
  readonly clock: Clock;
  readonly force: boolean;
  readonly progress?: SweepProgressHook;
}

export type SweepArea<C> = {
  [K in AreaName]: {
    readonly name: K;
    readonly shouldRead?: (input: SweepInput<C>) => SweepReadDecision;
    readonly read: (input: SweepInput<C>) => Promise<{
      data: NonNullable<Facts[K]["data"]>;
      reads: readonly ReadRecord[];
      code?: SweepReasonCode;
      reason?: string;
    }>;
  };
}[AreaName];

/** Polls what is in flight between sweeps; the host owns the timer. */
export interface SweepInflight<C> {
  has(facts: Facts, ctx: CoreContext): boolean;
  poll(input: SweepInput<C>): Promise<{ changed: boolean; settled: boolean }>;
}

export interface SweeperOptions<C> {
  readonly ctx: CoreContext;
  readonly exec: Exec;
  readonly persist: SweepPersist<C>;
  readonly clock?: Clock;
  readonly areas: readonly SweepArea<C>[];
  readonly factsSchema: z.ZodType<Facts>;
  readonly cacheSchema: z.ZodType<C>;
  readonly emptyCache: () => C;
  readonly prune?: (facts: Facts, cache: C, now: Date) => void;
  readonly context?: (facts: Facts, cache: C) => CoreContext;
  readonly beforeSweep?: (state: SweepState<C>) => void;
  readonly afterAreas?: (input: SweepInput<C>) => Promise<void>;
  readonly replay?: () => Promise<unknown>;
  readonly inflight?: SweepInflight<C>;
  readonly dispatched?: (facts: Facts, reads: SweepReads) => Record<string, string>;
  readonly progress?: SweepProgressHook;
}

/** Callers supply the collector-owned schemas; core validates both load and save. */
export function sweepStateSchema<C>(factsSchema: z.ZodType<Facts>, cacheSchema: z.ZodType<C>) {
  return z.strictObject({
    facts: factsSchema,
    cache: cacheSchema,
    reads: z.partialRecord(z.enum([...AREAS, "persist"]), z.array(readRecordSchema)),
    resolvedServices: servicesSchema.optional(),
    resolvedRollout: rolloutSchema.nullable().optional(),
  });
}

/** A copy that clones each field when it is first touched, so no write reaches `source`. */
function copyOnTouch<T extends object>(source: T): { copy: T; current: (value?: T) => T } {
  const held: Record<string, unknown> = Object.fromEntries(Object.entries(source));
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(held)) {
    const own = (next: unknown) => {
      Object.defineProperty(copy, key, { value: next, configurable: true, enumerable: true, writable: true });
      return next;
    };
    Object.defineProperty(copy, key, {
      get: () => own(structuredClone(value)), set: own, configurable: true, enumerable: true,
    });
  }
  return {
    copy: copy as T,
    /** What the copy holds now, with each untouched field still the source's own object. */
    current: (value = copy as T) => Object.fromEntries(Object.keys(value).map((key) =>
      [key, Object.getOwnPropertyDescriptor(value, key)?.get ? held[key] : (value as Record<string, unknown>)[key]])) as T,
  };
}

/** Fields a parse already returned, not parsed again until replaced; the save still parses the whole state. */
class ParsedFields {
  private readonly seen = new WeakSet<WeakKey>();

  /** `value` with every field already parsed swapped for its blank one. */
  unparsed<T extends object>(value: T, blank: T): T {
    return Object.fromEntries(Object.entries(value).map(([key, field]) =>
      [key, this.seen.has(field) ? (blank as Record<string, unknown>)[key] : field])) as T;
  }

  /** Puts the fields `unparsed` swapped out back into its parsed result. */
  restore<T extends object>(parsed: T, value: T): T {
    const result = parsed as Record<string, unknown>;
    for (const [key, field] of Object.entries(value)) if (this.seen.has(field)) result[key] = field;
    for (const field of Object.values(result)) if (typeof field === "object" && field !== null) this.seen.add(field);
    return parsed;
  }
}

export class Sweeper<C extends Record<string, unknown>> {
  facts = emptyFacts();
  cache: C;
  reads: SweepReads = {};
  model: Model;
  readonly clock: Clock;
  private readonly schema;
  private readonly parsed = new ParsedFields();
  private running: Promise<void> | undefined;
  private loading: Promise<void> | undefined;
  private polling: Promise<void> | undefined;
  private sweeps = 0;
  private terminalCode: SweepReasonCode | undefined;
  private readonly notify: SweepProgressHook = (event) => {
    try {
      this.opts.progress?.(event.kind === "source" && "reason" in event && event.reason !== undefined
        ? { ...event, code: event.code ?? "other" } : event);
    } catch {
      // An observer must not alter collected facts, persistence or the original rejection.
    }
  };

  constructor(private readonly opts: SweeperOptions<C>) {
    const names = opts.areas.map((area) => area.name);
    if (new Set(names).size !== names.length) throw new RangeError("Duplicate sweep area");
    this.clock = opts.clock ?? opts.ctx.clock;
    this.schema = sweepStateSchema(opts.factsSchema, opts.cacheSchema);
    this.cache = opts.cacheSchema.parse(opts.emptyCache());
    this.model = buildModel(this.facts, this.clock.now(), { reads: this.reads }, opts.ctx);
  }

  get sweeping(): boolean {
    return this.running !== undefined;
  }

  sweep({ force = false }: { force?: boolean } = {}): Promise<void> {
    if (!this.running) {
      this.sweeps++;
      this.terminalCode = undefined;
      this.running = this.run(force).catch((error: unknown) => {
        if (this.opts.progress) this.notify({
          kind: "failed", endedAt: this.clock.now().toISOString(),
          reason: errorText(error) || "Unknown error",
          code: this.terminalCode ?? sweepErrorCode(error),
        });
        throw error;
      }).finally(() => {
        this.running = undefined;
      });
    }
    return this.running;
  }

  /** Whether a run is in flight that pollInflight would follow. */
  hasInflight(): boolean {
    return !this.opts.replay && !!this.opts.inflight?.has(this.facts, this.context());
  }

  /**
   * Re-read what is in flight without a full sweep. Recomposes when a run moved
   * and sweeps once one settles. A sweep in progress wins: polling yields to it.
   */
  pollInflight(): Promise<void> {
    if (this.running || !this.opts.inflight || this.opts.replay) return Promise.resolve();
    this.polling ??= this.poll(this.opts.inflight).finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  async scoped<R>(read: (input: SweepInput<C>) => Promise<R>): Promise<R> {
    if (this.running || this.polling) return Promise.reject(new Error("Sweep already running"));
    let result: R | undefined;
    this.running = this.runScoped(read, (value) => {
      result = value;
    }).finally(() => {
      this.running = undefined;
    });
    await this.running;
    return result as R;
  }

  private async runScoped<R>(
    read: (input: SweepInput<C>) => Promise<R>,
    save: (result: R) => void,
  ): Promise<void> {
    await this.load();
    const input: SweepInput<C> = {
      ctx: this.context(),
      exec: this.opts.exec,
      clock: this.clock,
      force: false,
      facts: structuredClone(this.facts),
      cache: structuredClone(this.cache),
      reads: structuredClone(this.reads),
    };
    const result = await read(input);
    const context = this.context();
    const state = this.schema.parse({
      facts: input.facts,
      cache: input.cache,
      reads: input.reads,
      resolvedServices: context.fleet.services,
      resolvedRollout: context.rollout ?? null,
    });
    this.facts = state.facts;
    this.cache = state.cache;
    this.reads = state.reads;
    this.rebuild(context);
    try {
      await this.opts.persist.save(state, "scoped");
    } catch (error) {
      this.failure("scoped-save", error);
      throw error;
    }
    save(result);
  }

  private async poll(inflight: SweepInflight<C>): Promise<void> {
    await this.load();
    if (this.running || !inflight.has(this.facts, this.context())) return;
    const generation = this.sweeps;
    const facts = copyOnTouch(this.facts);
    const cache = copyOnTouch(this.cache);
    const input: SweepInput<C> = {
      ctx: this.context(), exec: this.opts.exec, clock: this.clock, force: false,
      facts: facts.copy, cache: cache.copy, reads: structuredClone(this.reads),
    };
    const { changed, settled } = await inflight.poll(input);
    // A sweep that started meanwhile reads everything afresh; this poll is stale.
    if (this.sweeps !== generation) return;
    const polledFacts = facts.current(input.facts);
    const polledCache = cache.current(input.cache);
    const state = this.schema.parse({
      facts: this.parsed.unparsed(polledFacts, emptyFacts()),
      cache: this.parsed.unparsed(polledCache, this.opts.emptyCache()),
      reads: input.reads,
    });
    this.facts = this.parsed.restore(state.facts, polledFacts);
    this.cache = this.parsed.restore(state.cache, polledCache);
    this.reads = state.reads;
    if (changed) this.rebuild();
    if (settled) await this.sweep();
  }

  private failure(object: string, error: unknown): void {
    this.reads.persist = [{
      source: "persist",
      object,
      observedAt: this.clock.now().toISOString(),
      completeness: { kind: "complete" },
      failure: errorText(error) || "Unknown error",
    }];
  }

  private load(): Promise<void> {
    this.loading ??= this.restore();
    return this.loading;
  }

  private async restore(): Promise<void> {
    let stored: unknown;
    try {
      stored = await this.opts.persist.load();
    } catch (error) {
      this.failure("load", error);
      return;
    }
    if (stored === undefined || stored === null) return;
    const parsed = this.schema.safeParse(stored);
    if (parsed.success) {
      this.facts = parsed.data.facts;
      this.cache = parsed.data.cache;
      this.reads = parsed.data.reads;
      delete this.reads.persist;
      this.rebuild();
      return;
    }
    const frame = this.schema.extend({ cache: z.unknown() }).safeParse(stored);
    if (frame.success) {
      this.facts = frame.data.facts;
      this.reads = frame.data.reads;
      delete this.reads.persist;
      this.rebuild();
    }
    this.failure(frame.success ? "cache" : "state", `Invalid persisted state: ${parsed.error.message}`);
  }

  /** A source not due this sweep still says when its last read was cut short. */
  private lastCut(source: AreaName, endedAt: string, fleet: Fleet | undefined) {
    const records = this.reads[source] ?? [];
    if (records.length === 0) return {};
    const last = sweepReadProgress(source, records, endedAt, undefined, undefined, fleet);
    if (last.state !== "cut") return {};
    return {
      ...(last.completeness === undefined ? {} : { completeness: last.completeness }),
      ...(last.incomplete === undefined ? {} : { incomplete: last.incomplete }),
      ...(last.failed === undefined ? {} : { failed: last.failed }),
    };
  }

  private parseCache(cache: C): C {
    return this.parsed.restore(
      this.opts.cacheSchema.parse(this.parsed.unparsed(cache, this.opts.emptyCache())), cache,
    );
  }

  private async area(area: SweepArea<C>, exec: Exec, force: boolean): Promise<boolean> {
    const previous: Measured<unknown> = this.facts[area.name];
    let outcome: SweepSourceProgress | undefined;
    let success = true;
    try {
      const cache = copyOnTouch(this.cache);
      const input = {
        ctx: this.context(), exec, clock: this.clock, force,
        facts: copyOnTouch(this.facts).copy, cache: cache.copy, reads: structuredClone(this.reads),
        progress: this.opts.progress ? this.notify : undefined,
      };
      const decision = area.shouldRead?.(input) ?? true;
      if (decision !== true) {
        this.cache = this.parseCache(cache.current());
        if (this.opts.progress) {
          const endedAt = this.clock.now().toISOString();
          const skipped = decision === false || decision.state === "skipped";
          this.notify({
            kind: "source", source: area.name, endedAt,
            ...(decision === false ? { state: "skipped" } : decision),
            ...(skipped ? this.lastCut(area.name, endedAt, input.ctx.fleet) : {}),
          });
        }
        return true;
      }
      const startedAt = this.clock.now().toISOString();
      if (this.opts.progress) this.notify({
        kind: "source", source: area.name, state: "reading", startedAt,
      });
      const result = await area.read(input);
      const records = z.array(readRecordSchema).parse(result.reads);
      const at = this.clock.now().toISOString();
      const next = { ...this.facts, [area.name]: { at, data: result.data } };
      const facts = this.parsed.restore(
        this.opts.factsSchema.parse(this.parsed.unparsed(next, emptyFacts())), next,
      );
      const validatedCache = this.parseCache(cache.current());
      this.facts = facts;
      this.cache = validatedCache;
      const currentRecords: readonly ReadRecord[] = records.length ? records : [{
        source: area.name, object: area.name, observedAt: at, completeness: { kind: "complete" },
      }];
      this.reads[area.name] = currentRecords;
      if (this.opts.progress) {
        const read = sweepReadProgress(
          area.name, currentRecords, at, result.code, result.reason, input.ctx.fleet,
        );
        outcome = read.state === "read" || read.state === "cut"
          ? { ...read, ...reusedReads(currentRecords, startedAt) }
          : read;
      }
    } catch (error) {
      const at = this.clock.now().toISOString();
      const failure = errorText(error) || "Unknown error";
      // Fields are shared with the last model, so a failure replaces its field instead of editing it.
      this.facts = { ...this.facts, [area.name]: { ...previous, error: failure, errorAt: at } };
      const prior = this.reads[area.name];
      const records: readonly ReadRecord[] = prior?.length ? prior : [{
        source: area.name, object: area.name,
        observedAt: at, completeness: { kind: "complete" }, failure,
      }];
      const failedRecords = records.map((record) => {
        const retainedFrom = previous.data === undefined
          ? undefined
          : record.retainedFrom ?? (record.failure === undefined ? record.observedAt : undefined);
        return {
          ...record, observedAt: at, failure,
          ...(retainedFrom === undefined ? {} : { retainedFrom }),
        };
      });
      this.reads[area.name] = failedRecords;
      if (this.opts.progress) outcome = sweepFailureProgress(area.name, error, failedRecords, at);
      success = false;
    }
    if (outcome) this.notify(outcome);
    return success;
  }

  private async run(force: boolean): Promise<void> {
    const previousPersistFailure = this.reads.persist;
    if (this.opts.replay) {
      const state = this.schema.parse(await this.opts.replay());
      this.facts = state.facts;
      this.cache = state.cache;
      this.reads = state.reads;
      this.rebuild();
      return;
    }
    await this.load();
    this.opts.beforeSweep?.({ facts: this.facts, cache: this.cache, reads: this.reads });
    const started = this.clock.now();
    let calls = 0;
    let errors = 0;
    const exec: Exec = {
      runJSON: <T>(...args: Parameters<Exec["runJSON"]>) => {
        calls++;
        return this.opts.exec.runJSON<T>(...args);
      },
      runText: (...args) => {
        calls++;
        return this.opts.exec.runText(...args);
      },
    };
    for (const area of this.opts.areas) {
      if (!(await this.area(area, exec, force))) errors++;
    }
    await this.opts.afterAreas?.({
      ctx: this.context(), exec, clock: this.clock, force,
      facts: this.facts, cache: this.cache, reads: this.reads,
      progress: this.opts.progress ? this.notify : undefined,
    });
    this.facts.sweep = {
      at: started.toISOString(),
      ms: this.clock.now().getTime() - started.getTime(),
      calls, errors,
    };
    this.prune();
    const context = this.context();
    this.rebuild(context);
    try {
      const { persist: _persist, ...reads } = this.reads;
      await this.opts.persist.save(this.schema.parse({
        facts: this.facts, cache: this.cache, reads,
        resolvedServices: context.fleet.services,
        resolvedRollout: context.rollout ?? null,
      }), "sweep");
      if (this.reads.persist === previousPersistFailure) delete this.reads.persist;
    } catch (error) {
      this.failure("save", error);
      this.terminalCode = "save";
      throw error;
    }
  }

  prune(): void {
    this.opts.prune?.(this.facts, this.cache, this.clock.now());
  }

  rebuild(context = this.context()): void {
    this.model = buildModel(this.facts, this.clock.now(), {
      reads: this.reads, dispatched: this.opts.dispatched?.(this.facts, this.reads),
    }, context);
    keepStops(this.facts, this.model);
  }

  private context(): CoreContext {
    return this.opts.context?.(this.facts, this.cache) ?? this.opts.ctx;
  }
}
