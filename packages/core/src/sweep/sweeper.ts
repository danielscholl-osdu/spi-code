// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { countsForSweepSource, readFailed, saysThrottled } from "@spi-code/contracts";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { servicesSchema } from "../collect/fleet.js";
import type { Fleet, ServiceDef } from "../config.js";
import type { CoreContext } from "../context.js";
import { envelopeOf, type ReadCompleteness, type ReadRecord } from "../evidence/index.js";
import type { Exec } from "../exec/port.js";
import { AREAS, type AreaName, emptyFacts, type Facts, type Measured } from "../facts.js";
import { failureOf, ForgeError, ForgeSigninError, keepFailures } from "../forge.js";
import { buildModel, type Model } from "../model/index.js";
import { keepStops } from "../model/rollout-stop.js";
import { type Rollout, rolloutSchema } from "../rollout.js";
import { readsPutOff } from "../upstream/source-read.js";
import { errorText } from "../util.js";
import { readRecordSchema } from "./record.js";

export type SweepReads = Partial<Record<AreaName | "persist", readonly ReadRecord[]>>;

/** The areas, then the reads that follow them: each is listed with its own time. */
export type SweepSource = AreaName | "history" | "rollout" | "releases" | "ranges";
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
    readonly signinTool?: ForgeSigninError["tool"];
    readonly completeness?: ReadCompleteness;
    readonly resumeAt?: string;
    readonly incomplete?: { readonly count: number; readonly total: number };
    /** Reads that failed in a source that still read; services are fleet ids, empty when a failed read is not a fork's. */
    readonly failed?: { readonly count: number; readonly services: readonly string[] };
    /** How many of a source's reads were carried over from an earlier sweep, out of all it made. */
    readonly reused?: { readonly count: number; readonly total: number };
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
 * failed and the rest read is cut: it carries what it read and which reads failed. One whose
 * failed reads a throttle all put off is throttled.
 */
export function sweepReadProgress(
  source: SweepSource, reads: readonly ReadRecord[], endedAt: string,
  failureCode?: SweepReasonCode, failureReason?: string, fleet?: Fleet,
  judged?: readonly ReadRecord[], signinTool?: ForgeSigninError["tool"],
): Exclude<SweepSourceProgress, { state: "reading" }> {
  const records = source === "auth" ? reads.filter(countsForSweepSource) : reads;
  const { completeness } = envelopeOf(records, { intervalMs: 0, now: Date.parse(endedAt) });
  const failedRecords = records.filter((record) => record.failure !== undefined);
  const failure = failureOf(failedRecords);
  const putOff = readsPutOff(judged ?? records);
  const partial = !putOff && failure !== undefined && failedRecords.length < records.length && failureCode === undefined;
  const state = putOff ? "throttled" : failure !== undefined && !partial ? "failed"
    : completeness.kind === "cut" || partial ? "cut" : "read";
  const reason = putOff ? failure : state === "failed" ? failureReason ?? failure
    : completeness.kind === "cut" ? completeness.reason : undefined;
  const count = records.filter((record) => record.failure === undefined && record.completeness.kind === "cut").length;
  return {
    kind: "source", source, endedAt,
    state,
    completeness,
    ...(reason === undefined ? {} : { reason, code: putOff ? "throttled" : state === "failed" ? failureCode ?? "other" : "limit" }),
    ...(state === "failed" && failureCode === "signin" && signinTool ? { signinTool } : {}),
    ...(state === "cut" ? { incomplete: { count, total: records.length } } : {}),
    ...(partial ? {
      failed: { count: failedRecords.length, services: failedServices(failedRecords, fleet) },
    } : {}),
  };
}

/** Reads observed before the sweep began were reused from an earlier one, not read again. */
export function reusedReads(source: SweepSource, records: readonly ReadRecord[], sweptFrom: number) {
  const reads = source === "auth" ? records.filter(countsForSweepSource) : records;
  const count = reads.filter((record) =>
    record.failure === undefined && record.retainedFrom === undefined &&
    Date.parse(record.observedAt) < sweptFrom).length;
  return count === 0 ? {} : { reused: { count, total: reads.length } };
}

export function sweepFailureProgress(
  source: SweepSource, error: unknown, records: readonly ReadRecord[], endedAt: string,
  judged: readonly ReadRecord[] = records,
): Exclude<SweepSourceProgress, { state: "reading" }> {
  // A throw supplies no current read set; retained records cannot count as new reads.
  const { incomplete: _incomplete, failed: _failed, ...outcome } = sweepReadProgress(source, records, endedAt);
  const reason = errorText(error) || "Unknown error";
  const code = sweepErrorCode(error);
  const putOff = (code === "throttled" || saysThrottled(reason)) && !judged.some(readFailed);
  return {
    ...outcome,
    state: putOff ? "throttled" : "failed",
    reason,
    code: putOff ? "throttled" : code === "throttled" ? "other" : code,
    ...(error instanceof ForgeSigninError ? { signinTool: error.tool } : {}),
    ...(putOff && error instanceof ForgeError && error.kind === "throttle" ? { resumeAt: error.resumeAt ?? endedAt } : {}),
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
      signinTool?: ForgeSigninError["tool"];
    }>;
    /** Marks an area a throttle stopped as put off; its last records then stand as they were. */
    readonly putOff?: (cache: C, reason: string) => void;
    /** The finer records the window judges the area by, where it keeps some; its counts stay its own records'. */
    readonly judge?: (records: readonly ReadRecord[]) => readonly ReadRecord[];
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
  readonly afterAreas?: (input: SweepInput<C> & { readonly startedAt: Date }) => Promise<void>;
  readonly inflight?: SweepInflight<C>;
  readonly dispatched?: (facts: Facts, reads: SweepReads) => Record<string, string>;
  readonly progress?: SweepProgressHook;
  /** Called when a poll moved a run, before the sweep a finished one starts; must not throw. */
  readonly polled?: (facts: Facts) => void;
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

export class Sweeper<C> {
  facts = emptyFacts();
  cache: C;
  private stored: SweepReads = {};
  model: Model;
  readonly clock: Clock;
  private readonly schema;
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

  get reads(): Readonly<SweepReads> {
    return this.stored;
  }

  /** The only way read records are stored, so no writer can turn a failure into a put-off. */
  private store(reads: SweepReads): void {
    const kept = AREAS.flatMap((area) => (reads[area] ? [[area, keepFailures(reads[area], this.stored[area])]] : []));
    this.stored = { ...reads, ...Object.fromEntries(kept) };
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
    return !!this.opts.inflight?.has(this.facts, this.context());
  }

  /**
   * Re-read what is in flight without a full sweep. Recomposes when a run moved
   * and sweeps once one settles. A sweep in progress wins: polling yields to it.
   */
  pollInflight(): Promise<void> {
    if (this.running || !this.opts.inflight) return Promise.resolve();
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
    this.store(state.reads);
    this.rebuild(context);
    try {
      await this.opts.persist.save({ ...state, reads: this.reads }, "scoped");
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
    const input: SweepInput<C> = {
      ctx: this.context(), exec: this.opts.exec, clock: this.clock, force: false,
      facts: structuredClone(this.facts), cache: structuredClone(this.cache),
      reads: structuredClone(this.reads),
    };
    const { changed, settled } = await inflight.poll(input);
    // A sweep that started meanwhile reads everything afresh; this poll is stale.
    if (this.sweeps !== generation) return;
    const state = this.schema.parse({ facts: input.facts, cache: input.cache, reads: input.reads });
    this.facts = state.facts;
    this.cache = state.cache;
    this.store(state.reads);
    if (changed) {
      this.rebuild();
      this.opts.polled?.(this.facts);
    }
    if (settled) await this.sweep();
  }

  private failure(object: string, error: unknown): void {
    this.store({ ...this.reads, persist: [{
      source: "persist",
      object,
      observedAt: this.clock.now().toISOString(),
      completeness: { kind: "complete" },
      failure: errorText(error) || "Unknown error",
    }] });
  }

  private clearPersistFailure({ persist: _persist, ...reads }: SweepReads = this.reads): void {
    this.store(reads);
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
      this.clearPersistFailure(parsed.data.reads);
      this.rebuild();
      return;
    }
    const frame = this.schema.extend({ cache: z.unknown() }).safeParse(stored);
    if (frame.success) {
      this.facts = frame.data.facts;
      this.clearPersistFailure(frame.data.reads);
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

  private async area(
    area: SweepArea<C>, exec: Exec, force: boolean, sweptFrom: number,
  ): Promise<boolean> {
    const previous: Measured<unknown> = this.facts[area.name];
    let outcome: SweepSourceProgress | undefined;
    let success = true;
    try {
      const cache = structuredClone(this.cache);
      const input = {
        ctx: this.context(), exec, clock: this.clock, force,
        facts: structuredClone(this.facts), cache, reads: structuredClone(this.reads),
        progress: this.opts.progress ? this.notify : undefined,
      };
      const decision = area.shouldRead?.(input) ?? true;
      if (decision !== true) {
        this.cache = this.opts.cacheSchema.parse(cache);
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
      const facts = this.opts.factsSchema.parse({
        ...this.facts, [area.name]: { at, data: result.data },
      });
      const validatedCache = this.opts.cacheSchema.parse(cache);
      this.facts = facts;
      this.cache = validatedCache;
      this.store({ ...this.reads, [area.name]: records.length ? records : [{
        source: area.name, object: area.name, observedAt: at, completeness: { kind: "complete" },
      }] });
      const currentRecords = this.reads[area.name] ?? [];
      if (this.opts.progress) {
        const read = sweepReadProgress(
          area.name, currentRecords, at, result.code, result.reason, input.ctx.fleet, area.judge?.(currentRecords), result.signinTool,
        );
        outcome = read.state === "read" || read.state === "cut"
          ? { ...read, ...reusedReads(area.name, currentRecords, sweptFrom) }
          : read;
      }
    } catch (error) {
      const at = this.clock.now().toISOString();
      const failure = errorText(error) || "Unknown error";
      previous.error = failure;
      previous.errorAt = at;
      const prior = this.reads[area.name];
      if (area.putOff && error instanceof ForgeError && error.kind === "throttle") {
        area.putOff(this.cache, failure);
        if (this.opts.progress) this.notify(sweepFailureProgress(area.name, error, prior ?? [], at));
        return false;
      }
      const records: readonly ReadRecord[] = prior?.length ? prior : [{
        source: area.name, object: area.name,
        observedAt: at, completeness: { kind: "complete" }, failure,
      }];
      this.store({ ...this.reads, [area.name]: records.map((record) => {
        const retainedFrom = previous.data === undefined
          ? undefined
          : record.retainedFrom ?? (record.failure === undefined ? record.observedAt : undefined);
        return {
          ...record, observedAt: at, failure,
          ...(retainedFrom === undefined ? {} : { retainedFrom }),
        };
      }) });
      const failed = this.reads[area.name] ?? [];
      if (this.opts.progress) outcome = sweepFailureProgress(area.name, error, failed, at, area.judge?.(failed));
      success = false;
    }
    if (outcome) this.notify(outcome);
    return success;
  }

  private async run(force: boolean): Promise<void> {
    const previousPersistFailure = this.reads.persist;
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
      if (!(await this.area(area, exec, force, started.getTime()))) errors++;
    }
    await this.opts.afterAreas?.({
      startedAt: started,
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
      if (this.reads.persist === previousPersistFailure) this.clearPersistFailure();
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
