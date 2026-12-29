// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  type LastSweep,
  LastSweepSchema,
  type SweepProgress,
  type SweepReasonCode,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import {
  BudgetPacer,
  type CollectorCache,
  type CollectorOptions,
  cacheSchema,
  createSweeper,
  type DoctorView,
  type Exec,
  type ExecOptions,
  GraphqlBudget,
  INFLIGHT_POLL_MS,
  LEAD_TIME_MS,
  polledFacts,
  ROLLOUT_READ_MS,
  type RolloutScopeResult,
  readRolloutPage,
  SWEEP_MS,
  type SweepInput,
  sweepStateSchema,
  unreadRolloutScope,
} from "@spi-code/core";
import { z } from "zod";
import type { CommittedSweepCoverage } from "../cards/sync-template-reconcile.js";
import { createLeaseStore, type LeaseIdentity } from "../store/leases.js";
import { createSnapshotStore } from "../store/snapshots.js";
import { type AttentionInput, previousAttention, projectedAttention } from "../watch/attention.js";
import { snapshotContext } from "../watch/context.js";
import { projectWatch, type WatchInput } from "../watch/project.js";
import { deferral, sweepEvidence } from "./evidence.js";
import { SweepProgressFeed } from "./progress.js";
import type { SweepSchedulerStatus } from "./status.js";
import {
  type MergeSweepCoverage,
  mergeRunCoverage,
  templateRunCoverage,
} from "./template-dispatch.js";

export const DAY_MS = 24 * 60 * 60_000;
/** A forced request this soon after a forced sweep ended runs at cadence, so Sweep now cannot drain the budget. */
export const FORCE_COOLDOWN_MS = 60_000;
const persistedDuration = z.object({
  facts: z.object({ sweep: z.object({ ms: z.int().positive() }).optional() }),
});

export interface SweepTimers {
  after(ms: number, callback: () => void): () => void;
}

const timers: SweepTimers = {
  after(ms, callback) {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export interface SweepServiceOptions extends Omit<CollectorOptions, "persist" | "polled"> {
  /** Migrated file-backed connection; also used for leases, snapshots and pruning. */
  readonly db: DatabaseSync;
  readonly fleet: string;
  readonly appData: string;
  readonly doctor: () => DoctorView;
  readonly ttlMs?: number;
  readonly intervalMs?: number;
  /** How long before its due time an unowned item interrupts; two hours by default. */
  readonly leadTimeMs?: number;
  readonly timers?: SweepTimers;
  readonly onError: (error: unknown) => void;
  readonly onProgress?: (progress: SweepProgress) => void;
  /** Called when a timer is armed, a sweep starts or finishes, cooldown expires, and on stop. */
  readonly onStatus?: (status: SweepSchedulerStatus) => void;
  readonly createSweeper?: typeof createSweeper;
  /** Whether the rollout wants its one-minute read, or the forks that do; absence keeps it off. */
  readonly needsRolloutRead?: () => boolean | readonly string[];
  readonly readRollout?: (
    input: SweepInput<CollectorCache>,
    budget: GraphqlBudget,
    repos: readonly string[],
  ) => Promise<RolloutScopeResult>;
  readonly onCommitted?: (
    covered: CommittedSweepCoverage,
    coveredMerge: MergeSweepCoverage,
  ) => void;
  readonly onScopedCommitted?: () => void;
  /** The last saved view with what a poll read of its runs; it keeps that view's cursor and is never stored. */
  readonly onPolled?: (view: ViewSnapshot) => void;
}

interface Holder {
  identity: LeaseIdentity;
  expiresAt: number;
  abort: AbortController;
  cancelRenew?: () => void;
  sweeper: ReturnType<typeof createSweeper>;
  saves: number;
  cursor: number;
  /** What the view at `cursor` was projected from; undefined until this holder saves. */
  shown?: WatchInput;
  budget: GraphqlBudget;
  seen: Pick<AttentionInput, "previous" | "previousThemes">;
}

interface QueuedSweep {
  force: boolean;
  requested: boolean;
  promise: Promise<boolean>;
}

function resetBudget(cache: CollectorCache): void {
  cache.budget = { ...cache.budget, cost: 0, calls: 0 };
}

async function readRolloutForks(
  input: SweepInput<CollectorCache>,
  budget: GraphqlBudget,
  repos: readonly string[],
): Promise<RolloutScopeResult> {
  await readRolloutPage(input, { repos, budget });
  const { rolloutPage } = input.facts;
  return { failed: !rolloutPage || repos.every((repo) => rolloutPage.failing?.[repo]) };
}

/** One owner per service lifetime, never a reusable PID or configured fleet id. */
export class SweepService {
  readonly owner = randomUUID();
  readonly pacer: BudgetPacer;
  private readonly leases;
  private readonly snapshots;
  private readonly ttl;
  private readonly interval;
  readonly leadTime: number;
  private readonly timers;
  /** The sweep duration the snapshot at `cursor` holds. */
  private usual: { cursor: number; ms: number | undefined } | undefined;
  private holder: Holder | undefined;
  private running: Promise<boolean> | undefined;
  private polling = false;
  private queuedSweep: QueuedSweep | undefined;
  private scopedRunning = false;
  private scopedFailures = 0;
  private scopedRetryAt = 0;
  private scopedEndedAt: number | undefined;
  private started = false;
  private generation = 0;
  private readonly stopReason = new Error("Sweep service stopped");
  private cancellations: (() => void)[] = [];
  private readonly progressFeed: SweepProgressFeed;
  private progressActive = false;
  private requested = false;
  /** A person asked for this sweep, so the timer restarts from its end. */
  private restart = false;
  private forcedEndedAt: number | undefined;
  private cancelForceCooldown: (() => void) | undefined;
  private finished: LastSweep | undefined;
  private nextSweepAt: number | undefined;
  private cancelSweep: (() => void) | undefined;

  constructor(private readonly options: SweepServiceOptions) {
    this.pacer = options.pacer ?? new BudgetPacer({ floor: 100, resetBudget: 5000 });
    this.ttl = options.ttlMs ?? 60_000;
    this.interval = options.intervalMs ?? SWEEP_MS;
    this.leadTime = options.leadTimeMs ?? LEAD_TIME_MS;
    if (!Number.isSafeInteger(this.leadTime) || this.leadTime < 0) {
      throw new RangeError("The attention lead time must be non-negative integer milliseconds");
    }
    for (const ms of [this.ttl, this.interval]) {
      if (!Number.isSafeInteger(ms) || ms < 3 || ms > 2_147_483_647) {
        throw new RangeError(
          "Sweep and lease intervals must be integer milliseconds from 3 to 2147483647",
        );
      }
    }
    this.timers = options.timers ?? timers;
    this.progressFeed = new SweepProgressFeed({
      now: () => this.now(),
      timers: this.timers,
      send: options.onProgress,
      onError: options.onError,
    });
    const db = options.db;
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") {
      throw new Error("Sweep service requires a WAL store");
    }
    this.leases = createLeaseStore(db);
    this.snapshots = createSnapshotStore(db);
  }

  get progress(): SweepProgress | undefined {
    return this.progressFeed.latest;
  }

  latest(): ViewSnapshot | undefined {
    const record = this.snapshots.latestSnapshot(this.options.fleet);
    if (!record) return undefined;
    if (
      typeof record.envelope !== "object" ||
      record.envelope === null ||
      Array.isArray(record.envelope)
    ) {
      throw new TypeError("Invalid stored Watch envelope");
    }
    return ViewSnapshotSchema.parse({ ...record.envelope, cursor: record.cursor });
  }

  start(): Promise<boolean> {
    if (!this.started) {
      try {
        try {
          this.trimBudgetLog();
        } catch (error) {
          this.options.onError(error);
        }
      } catch (error) {
        return Promise.reject(error);
      }
      this.started = true;
      this.generation++;
      this.scheduleSweep();
      this.scheduleForceCooldown();
      this.repeat(INFLIGHT_POLL_MS, () => this.poll());
      this.repeat(ROLLOUT_READ_MS, () => this.scopedRead(false));
      this.repeat(DAY_MS, async () => this.trimBudgetLog());
    }
    return this.sweep();
  }

  /**
   * False means another owner holds the fleet; concurrent requests coalesce, so a forced request
   * that joins a running sweep does not force it. Requested marks a sweep a person asked for,
   * including one it joins, and restarts the timer from that sweep's end. Force within
   * FORCE_COOLDOWN_MS of a forced sweep's end is dropped.
   */
  sweep(force = false, requested = false): Promise<boolean> {
    if (!this.started) return Promise.reject(this.stopReason);
    if ((this.polling || this.scopedRunning) && this.running) {
      if (this.queuedSweep) {
        this.queuedSweep.force ||= force;
        this.queuedSweep.requested ||= requested;
      } else {
        const queued: QueuedSweep = {
          force,
          requested,
          promise: this.running
            .catch(() => {})
            .then(() => this.sweep(queued.force, queued.requested))
            .finally(() => {
              if (this.queuedSweep === queued) this.queuedSweep = undefined;
            }),
        };
        this.queuedSweep = queued;
      }
      return this.queuedSweep.promise;
    }
    if (this.running) {
      this.requested ||= requested;
      this.restart ||= requested;
      return this.running;
    }
    if (force && this.forceCooldownUntil !== null) force = false;
    this.requested = requested;
    this.restart = requested;
    this.running = this.run(false, force).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  async stop(): Promise<void> {
    this.started = false;
    this.generation++;
    this.cancelSweep?.();
    this.cancelSweep = undefined;
    this.cancelForceCooldown?.();
    this.cancelForceCooldown = undefined;
    this.nextSweepAt = undefined;
    this.restart = false;
    this.publishStatus();
    for (const cancel of this.cancellations.splice(0)) cancel();
    const holder = this.holder;
    if (holder) {
      holder.cancelRenew?.();
      holder.abort.abort(this.stopReason);
      this.holder = undefined;
    }
    try {
      await this.running;
    } catch (error) {
      if (
        error !== this.stopReason &&
        (!holder?.abort.signal.aborted || error !== holder.abort.signal.reason)
      ) {
        throw error;
      }
    } finally {
      if (holder) this.leases.release(holder.identity.fleet, this.owner, holder.identity.fence);
    }
  }

  private now(): number {
    return this.options.ctx.clock.now().getTime();
  }

  private scheduleSweep(): void {
    if (!this.started) return;
    if (this.restart) {
      this.restart = false;
      this.cancelSweep?.();
      this.cancelSweep = undefined;
      this.nextSweepAt = undefined;
    }
    if (this.nextSweepAt !== undefined) {
      if (this.nextSweepAt > this.now()) return;
      // A deadline that passed while its timer had not fired would promise an expired time.
      this.cancelSweep?.();
      this.cancelSweep = undefined;
      this.nextSweepAt = undefined;
    }
    const generation = this.generation;
    this.nextSweepAt = this.now() + this.interval;
    this.cancelSweep = this.timers.after(this.interval, () => {
      this.cancelSweep = undefined;
      this.nextSweepAt = undefined;
      void this.sweep()
        .catch((error: unknown) => {
          if (error !== this.stopReason) this.options.onError(error);
        })
        .finally(() => {
          if (generation === this.generation) this.scheduleSweep();
        });
      if (!this.sweepRunning) this.publishStatus();
    });
    if (!this.sweepRunning) this.publishStatus();
  }

  /** A sweep has begun and not yet reached its outcome. */
  private get sweepRunning(): boolean {
    return this.progressActive && this.progressFeed.latest?.outcome === "running";
  }

  private get forceCooldownUntil(): number | null {
    const until =
      this.forcedEndedAt === undefined ? undefined : this.forcedEndedAt + FORCE_COOLDOWN_MS;
    return until !== undefined && until > this.now() ? until : null;
  }

  private scheduleForceCooldown(): void {
    this.cancelForceCooldown?.();
    this.cancelForceCooldown = undefined;
    const until = this.forceCooldownUntil;
    if (!this.started || until === null) return;
    this.cancelForceCooldown = this.timers.after(until - this.now(), () => {
      this.cancelForceCooldown = undefined;
      this.scheduleForceCooldown();
      this.publishStatus();
    });
  }

  private publishStatus(lastSweep?: LastSweep): void {
    if (!this.options.onStatus) return;
    const status = {
      nextSweepAt: this.sweepRunning ? null : this.nextAttemptAt(),
      forceCooldownUntil: this.forceCooldownUntil,
    };
    try {
      this.options.onStatus(lastSweep ? { ...status, lastSweep } : status);
    } catch (error) {
      this.options.onError(error);
    }
  }

  private finishProgress(
    outcome: "committed" | "cancelled" | "failed",
    code: unknown,
    requested: boolean,
  ): void {
    this.progressFeed.finish(outcome, this.nextAttemptAt(), code);
    const latest = this.progressFeed.latest;
    if (!latest || latest.outcome === "running") return;
    if (this.finished?.sweep !== latest.sweep) {
      const parsed = LastSweepSchema.safeParse({
        sweep: latest.sweep,
        startedAt: latest.startedAt,
        endedAt: new Date(Math.max(this.now(), Date.parse(latest.startedAt))).toISOString(),
        outcome: latest.outcome,
        requested,
        ...(latest.outcome === "failed" ? { code: latest.code } : {}),
      });
      if (parsed.success) this.finished = parsed.data;
      else this.options.onError(new Error("Dropped an invalid last sweep"));
    }
    this.publishStatus(this.finished?.sweep === latest.sweep ? this.finished : undefined);
  }

  private repeat(ms: number, task: () => Promise<unknown>): void {
    const generation = this.generation;
    let cancel = () => {};
    const schedule = () => {
      cancel = this.timers.after(ms, () => {
        void task()
          .catch((error: unknown) => {
            if (error !== this.stopReason) this.options.onError(error);
          })
          .finally(() => {
            if (this.started && generation === this.generation) schedule();
          });
      });
    };
    schedule();
    this.cancellations.push(() => cancel());
  }

  private readBudgetLog(): string {
    const path = join(this.options.appData, "sweep-budget.jsonl");
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
      throw error;
    }
    const text = bytes.toString("utf8");
    if (!bytes.length || bytes.at(-1) === 10) return text;
    const end = bytes.lastIndexOf(10) + 1;
    const fragment = bytes.subarray(end);
    try {
      JSON.parse(fragment.toString("utf8"));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Quarantine exact bytes before repairing, including any partial UTF-8 sequence.
      const quarantine = `${path}.${createHash("sha256").update(fragment).digest("hex")}.torn`;
      const temporary = `${quarantine}.${randomUUID()}.tmp`;
      try {
        this.writeBudgetFile(temporary, fragment);
        try {
          linkSync(temporary, quarantine);
        } catch (error) {
          if (
            !(error instanceof Error && "code" in error) ||
            (error.code !== "EEXIST" &&
              error.code !== "EPERM" &&
              error.code !== "ENOTSUP" &&
              error.code !== "EXDEV")
          ) {
            throw error;
          }
          try {
            this.syncBudgetQuarantine(quarantine, fragment, error);
          } catch (existingError) {
            if (
              error.code === "EEXIST" ||
              !(existingError instanceof Error && "code" in existingError) ||
              existingError.code !== "ENOENT"
            ) {
              throw existingError;
            }
            // Same-digest writers publish identical, fully flushed bytes if links are unavailable.
            renameSync(temporary, quarantine);
          }
        }
      } finally {
        rmSync(temporary, { force: true });
      }
      this.syncBudgetDirectory();
      const prefix = bytes.subarray(0, end);
      this.replaceBudgetLog(prefix);
      this.options.onError(
        new Error(
          `Repaired sweep budget log; quarantined ${fragment.length} bytes at ${quarantine}`,
        ),
      );
      return prefix.toString("utf8");
    }
    appendFileSync(path, "\n");
    return `${text}\n`;
  }

  private syncBudgetQuarantine(path: string, fragment: Buffer, cause: Error): void {
    const fd = openSync(path, "r+");
    try {
      if (!readFileSync(fd).equals(fragment)) {
        throw new Error(`Quarantine contents differ: ${path}`, { cause });
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private trimBudgetLog(): void {
    const text = this.readBudgetLog();
    const cutoff = this.now() - DAY_MS;
    const retained = text.split("\n").filter((line) => {
      if (!line.trim()) return false;
      const record: unknown = JSON.parse(line);
      if (
        typeof record !== "object" ||
        record === null ||
        !("endedAt" in record) ||
        typeof record.endedAt !== "string" ||
        !Number.isFinite(Date.parse(record.endedAt))
      ) {
        throw new TypeError("Invalid sweep budget log timestamp");
      }
      return Date.parse(record.endedAt) >= cutoff;
    });
    if (text) this.replaceBudgetLog(retained.length ? `${retained.join("\n")}\n` : "");
  }

  private replaceBudgetLog(contents: string | Buffer): void {
    const path = join(this.options.appData, "sweep-budget.jsonl");
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      this.writeBudgetFile(temporary, contents);
      renameSync(temporary, path);
      this.syncBudgetDirectory();
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  private writeBudgetFile(path: string, contents: string | Buffer): void {
    const fd = openSync(path, "wx");
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private syncBudgetDirectory(): void {
    let fd: number | undefined;
    try {
      fd = openSync(this.options.appData, "r");
      fsyncSync(fd);
    } catch (error) {
      if (
        process.platform !== "win32" ||
        !(error instanceof Error && "code" in error) ||
        (error.code !== "EPERM" && error.code !== "EISDIR")
      ) {
        throw error;
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private lose(holder: Holder, code: SweepReasonCode = "other"): void {
    holder.cancelRenew?.();
    holder.abort.abort(new Error("Lease lost: sweep aborted"));
    if (this.holder === holder) this.holder = undefined;
    if (this.progressActive) {
      this.scheduleSweep();
      this.finishProgress("failed", code, !this.polling && this.requested);
    }
  }

  private guard(holder: Holder): void {
    if (!holder.abort.signal.aborted && this.now() >= holder.expiresAt) this.lose(holder);
    holder.abort.signal.throwIfAborted();
  }

  private acquire(): Holder | undefined {
    const now = this.now();
    const fence = this.leases.acquire(this.options.fleet, this.owner, this.ttl, now);
    if (fence === undefined) return undefined;
    const identity = { fleet: this.options.fleet, owner: this.owner, fence };
    const abort = new AbortController();
    let holder: Holder;
    const prepare = (opts: ExecOptions = {}) => {
      this.guard(holder);
      return {
        ...opts,
        signal: opts.signal ? AbortSignal.any([opts.signal, abort.signal]) : abort.signal,
      };
    };
    const exec: Exec = {
      runJSON: <T>(cmd: string, args: string[], opts?: ExecOptions) =>
        this.options.exec.runJSON<T>(cmd, args, prepare(opts)),
      runText: (cmd, args, opts) => this.options.exec.runText(cmd, args, prepare(opts)),
    };
    try {
      const budget = this.options.budget?.scope() ?? new GraphqlBudget(this.options.ctx.clock);
      const sweeper = (this.options.createSweeper ?? createSweeper)({
        ...this.options,
        budget,
        pacer: this.pacer,
        exec,
        progress: (event) => {
          if (!this.progressActive) this.beginProgress();
          this.progressFeed.report(event);
          this.options.progress?.(event);
        },
        polled: (facts) => {
          const { shown, cursor } = holder;
          const ended = holder.abort.signal.aborted || this.now() >= holder.expiresAt;
          if (!shown || ended || !this.options.onPolled) return;
          try {
            this.options.onPolled(
              projectWatch({ ...shown, cursor, facts: polledFacts(shown.facts, facts) }),
            );
          } catch (error) {
            this.options.onError(error);
          }
        },
        persist: {
          load: async () => {
            const latest = this.snapshots.latestSnapshot(identity.fleet);
            holder.cursor = latest?.cursor ?? 0;
            holder.seen = previousAttention(latest?.envelope);
            const parsed = sweepStateSchema(this.options.factsSchema, cacheSchema).safeParse(
              latest?.facts,
            );
            if (!parsed.success) return latest?.facts;
            resetBudget(parsed.data.cache);
            return parsed.data;
          },
          save: async (state, kind) => {
            if (kind !== "scoped" && !this.progressActive) this.beginProgress();
            holder.saves++;
            this.guard(holder);
            const { at, ...releases } = state.cache.releases;
            const context = snapshotContext(
              this.options.ctx,
              state.resolvedServices,
              state.resolvedRollout,
            );
            const dispatched = this.options.dispatched?.(state.facts, state.reads);
            const now = this.options.ctx.clock.now();
            const kept = releases.records as WatchInput["releaseRecords"];
            const putOff = deferral(state.cache, "releases", kept, now);
            const input: WatchInput = {
              ...(dispatched ? { dispatched } : {}),
              facts: state.facts,
              ...sweepEvidence(state, this.interval, now),
              releases: { ...releases, ...(at === undefined ? {} : { at }) },
              releaseRecords: releases.records
                .map(({ failure, retainedFrom, inferred, ...record }) => ({
                  ...record,
                  ...(failure === undefined ? {} : { failure }),
                  ...(retainedFrom === undefined ? {} : { retainedFrom }),
                  ...(inferred === undefined ? {} : { inferred }),
                }))
                .concat(putOff),
              doctor: this.options.doctor(),
              context,
              appData: this.options.appData,
              intervalMs: this.interval,
              cursor: 0,
              attention: { leadTimeMs: this.leadTime, ...holder.seen },
            };
            const { cursor: _cursor, ...view } = projectWatch(input);
            this.guard(holder);
            try {
              holder.cursor = this.snapshots.writeSnapshot(
                identity,
                {
                  ...state,
                  cache: {
                    ...state.cache,
                    budget: { ...state.cache.budget, floor: this.pacer.floor },
                  },
                },
                view,
                () => this.now(),
              );
              holder.shown = input;
              this.usual = { cursor: holder.cursor, ms: state.facts.sweep?.ms };
              holder.seen = projectedAttention(view);
            } catch (error) {
              this.lose(holder, "save");
              throw error;
            }
            try {
              if (kind === "scoped") this.options.onScopedCommitted?.();
              else {
                this.options.onCommitted?.(
                  templateRunCoverage(state.facts, state.reads, context),
                  mergeRunCoverage(state.facts, state.reads, context),
                );
              }
            } catch (error) {
              this.options.onError(error);
            }
          },
        },
      });
      holder = {
        identity,
        expiresAt: now + this.ttl,
        abort,
        sweeper,
        saves: 0,
        cursor: 0,
        budget,
        seen: { previous: [] },
      };
      this.holder = holder;
      const renew = () => {
        holder.cancelRenew = this.timers.after(Math.floor(this.ttl / 3), () => {
          const at = this.now();
          let renewed: boolean;
          try {
            renewed = this.leases.renew(identity.fleet, this.owner, fence, this.ttl, at);
          } catch (error) {
            this.lose(holder);
            this.options.onError(error);
            return;
          }
          if (!renewed) {
            this.lose(holder);
            this.options.onError(holder.abort.signal.reason);
            return;
          }
          holder.expiresAt = at + this.ttl;
          renew();
        });
      };
      renew();
      return holder;
    } catch (error) {
      this.leases.release(identity.fleet, this.owner, fence);
      throw error;
    }
  }

  private poll(): Promise<boolean> {
    if (this.running || !this.holder?.sweeper.hasInflight()) return Promise.resolve(false);
    this.polling = true;
    this.running = this.run(true, false).finally(() => {
      this.running = undefined;
      this.polling = false;
    });
    return this.running;
  }

  private async run(poll: boolean, force: boolean): Promise<boolean> {
    let failure: { error: unknown } | undefined;
    let collected = false;
    try {
      collected = await this.collect(poll, force);
      return collected;
    } catch (error) {
      failure = { error };
      throw error;
    } finally {
      if (force && this.progressActive) {
        this.forcedEndedAt = this.now();
        this.scheduleForceCooldown();
      }
      this.scheduleSweep();
      if (this.progressActive) {
        const cancelled = failure?.error === this.stopReason;
        this.finishProgress(
          cancelled ? "cancelled" : failure || !collected ? "failed" : "committed",
          this.progressFeed.latest?.outcome === "failed"
            ? this.progressFeed.latest.code
            : this.progressFeed.failureCode,
          !poll && this.requested,
        );
        this.progressActive = false;
      }
    }
  }

  private nextAttemptAt(): string | null {
    return this.nextSweepAt !== undefined && this.nextSweepAt > this.now()
      ? new Date(this.nextSweepAt).toISOString()
      : null;
  }

  private beginProgress(): void {
    if (this.usual?.cursor !== this.snapshots.latestCursor(this.options.fleet)) {
      const record = this.snapshots.latestSnapshot(this.options.fleet);
      const stored = persistedDuration.safeParse(record?.facts);
      this.usual = record && {
        cursor: record.cursor,
        ms: stored.success ? stored.data.facts.sweep?.ms : undefined,
      };
    }
    const ms = this.usual?.ms;
    this.progressFeed.begin(
      this.usual === undefined,
      ms !== undefined && Number.isSafeInteger(ms) && ms > 0 ? ms : null,
    );
    this.progressActive = true;
    this.publishStatus();
  }

  private async collect(poll: boolean, force: boolean): Promise<boolean> {
    const holder = this.holder ?? (poll ? undefined : this.acquire());
    if (!holder) return false;
    if (!poll) this.beginProgress();
    this.guard(holder);
    resetBudget(holder.sweeper.cache);
    const before = holder.budget.snapshot();
    const startedAt = this.options.ctx.clock.now().toISOString();
    const previousSaves = holder.saves;
    let failure: { error: unknown } | undefined;
    try {
      if (poll) await holder.sweeper.pollInflight();
      else await holder.sweeper.sweep({ force });
      this.guard(holder);
    } catch (error) {
      failure = { error };
    }
    // A settled in-flight run can itself trigger a full sweep in core.
    if (!poll || holder.saves !== previousSaves) {
      try {
        const spent = holder.budget.snapshot();
        const line = {
          fleet: this.options.fleet,
          cursor: holder.cursor,
          startedAt,
          endedAt: this.options.ctx.clock.now().toISOString(),
          ...holder.sweeper.cache.budget,
          ...(spent.calls > before.calls
            ? {
                cost: spent.spent - before.spent,
                calls: spent.calls - before.calls,
                remaining: spent.remaining,
                resetAt: spent.resetAt,
              }
            : {}),
        };
        mkdirSync(this.options.appData, { recursive: true });
        this.readBudgetLog();
        appendFileSync(
          join(this.options.appData, "sweep-budget.jsonl"),
          `${JSON.stringify(line)}\n`,
        );
      } catch (error) {
        if (failure) {
          throw new AggregateError(
            [failure.error, error],
            "Sweep failed and budget logging failed",
            {
              cause: failure.error,
            },
          );
        }
        throw error;
      }
    }
    if (failure) throw failure.error;
    return true;
  }

  /** A focus request gets one read; the timer supplies the one-minute cadence. */
  scopedRead(requested = true): Promise<boolean> {
    let needed: boolean | readonly string[] = false;
    try {
      needed = this.options.needsRolloutRead?.() ?? false;
    } catch (error) {
      this.options.onError(error);
      return Promise.resolve(false);
    }
    const repos = needed === true ? undefined : needed || [];
    if (!this.started || repos?.length === 0 || this.running) return Promise.resolve(false);
    if (
      requested &&
      (this.forceCooldownUntil !== null ||
        (this.scopedEndedAt !== undefined && this.scopedEndedAt + FORCE_COOLDOWN_MS > this.now()))
    ) {
      return Promise.resolve(false);
    }
    if (this.scopedRetryAt > this.now()) return Promise.resolve(false);
    return this.startScoped(repos);
  }

  /** Reads these forks, or all of them, from now: after whatever is running, whenever the last one was. */
  async rolloutRead(repos?: readonly string[]): Promise<boolean> {
    while (this.running) await (this.queuedSweep?.promise ?? this.running).catch(() => {});
    return this.started && (await this.startScoped(repos));
  }

  private startScoped(repos?: readonly string[]): Promise<boolean> {
    const holder = this.holder;
    if (!holder) return Promise.resolve(false);
    this.scopedRunning = true;
    this.running = this.collectScoped(holder, repos).finally(() => {
      this.scopedRunning = false;
      this.running = undefined;
    });
    return this.running;
  }

  private async collectScoped(holder: Holder, repos?: readonly string[]): Promise<boolean> {
    this.guard(holder);
    const before = holder.budget.snapshot();
    const planned = this.pacer.plan({
      ...(before.remaining === null ? {} : { remaining: before.remaining }),
      ...(before.resetAt === null ? {} : { resetAt: before.resetAt }),
      history: holder.sweeper.cache.history.filter(({ area }) => area !== "rollout"),
      areas: [
        {
          area: "rollout",
          core: true,
          estimate: 3 * (repos?.length ?? this.options.ctx.fleet.forks.length) + 1,
        },
      ],
      now: this.now(),
    })[0];
    const startedAt = this.options.ctx.clock.now().toISOString();
    let failed = true;
    let retryAt: string | undefined;
    try {
      const outcome = await holder.sweeper.scoped(async (input) => {
        if (planned?.kind !== "run") {
          input.cache.budget = { ...input.cache.budget, cost: 0, calls: 0 };
          return unreadRolloutScope(
            input,
            planned?.reason ?? "budget unknown",
            planned?.kind === "wait-until-reset" ? planned.until : undefined,
          );
        }
        const reader = this.options.readRollout ?? readRolloutForks;
        const result = await reader(
          input,
          holder.budget,
          repos ?? input.ctx.fleet.forks.map(({ repo }) => repo),
        );
        const spent = holder.budget.snapshot();
        input.cache.budget = {
          ...input.cache.budget,
          cost: Math.max(0, spent.spent - before.spent),
          calls: Math.max(0, spent.calls - before.calls),
          remaining: spent.remaining,
          resetAt: spent.resetAt,
        };
        input.cache.history = [
          ...input.cache.history.filter(({ area }) => area !== "rollout"),
          {
            area: "rollout",
            cost: Math.max(0, spent.spent - before.spent),
          },
        ];
        return result;
      });
      failed = outcome.failed;
      retryAt = outcome.retryAt;
      this.guard(holder);
      const spent = holder.budget.snapshot();
      const line = {
        fleet: this.options.fleet,
        cursor: holder.cursor,
        startedAt,
        endedAt: this.options.ctx.clock.now().toISOString(),
        ...holder.sweeper.cache.budget,
        ...(spent.calls > before.calls
          ? {
              cost: spent.spent - before.spent,
              calls: spent.calls - before.calls,
              remaining: spent.remaining,
              resetAt: spent.resetAt,
            }
          : {}),
      };
      mkdirSync(this.options.appData, { recursive: true });
      this.readBudgetLog();
      appendFileSync(join(this.options.appData, "sweep-budget.jsonl"), `${JSON.stringify(line)}\n`);
      return !failed;
    } finally {
      this.scopedEndedAt = this.now();
      if (failed) {
        this.scopedFailures++;
        const backoff = Math.min(SWEEP_MS, ROLLOUT_READ_MS * 2 ** Math.min(this.scopedFailures, 3));
        this.scopedRetryAt = Math.max(
          this.now() + backoff,
          retryAt === undefined ? 0 : Date.parse(retryAt),
        );
      } else {
        this.scopedFailures = 0;
        this.scopedRetryAt = 0;
      }
    }
  }
}
