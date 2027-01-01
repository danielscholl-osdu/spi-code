// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  JobEnded,
  JobEnding,
  JobStatus,
  JobStream,
  JobSummary,
  RunningWork,
} from "@spi-code/contracts";
import { liveText } from "../exec/live-redactor.js";
import { outcomeOf } from "./endings.js";
import { JobOutput, JobOutputs, NOT_KEPT } from "./job-output.js";
import { type DeliveryOf, JobLedger, QUIT_BEFORE_RUN } from "./ledger.js";
import type { RunJob, SpiExit } from "./spi-process.js";

const INLINE_MS = 20_000;
/** What every command's output may hold in memory at once. */
const OUTPUT_LIMIT = 256 * 1024 * 1024;
const APP_QUIT = Symbol("SPI Code quit");
const ACCESS_CHANGED = new Error(
  "The access level changed before this command ran. Call it again to ask the operator.",
);
type Ended = (job: JobEnded) => void;

/** A wait changes nothing, so it runs beside the thread's one command. */
export interface Wait {
  target: NonNullable<JobStatus["wait"]>;
  label: string;
  run: RunJob;
}

/** Where a command runs, and the turn whose call waits for it. */
export interface CommandCall {
  cwd: string;
  turn: AbortSignal;
  approved: boolean;
  requiresApproval: () => boolean;
}

interface Active {
  threadId: string;
  stop: AbortController;
  done: Promise<JobEnded>;
  wait?: string;
  command?: (CommandCall & { text: string }) | undefined;
}

const keyOf = ({ repository, number, head }: Wait["target"]) =>
  `${repository.toLowerCase()}#${number}@${head}`;

/** Every job ahead has ended, or this one was stopped first. */
const afterAll = (ahead: readonly Active[], signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
    void Promise.allSettled(ahead.map(({ done }) => done)).then(() => resolve());
  });

export class SpiJobs {
  readonly ledger: JobLedger;
  private readonly active = new Map<string, Active>();
  private readonly listeners = new Set<Ended>();
  private readonly outputs: JobOutputs;
  private closing = false;

  constructor(
    db: DatabaseSync,
    private readonly run: RunJob,
    private readonly inlineMs = INLINE_MS,
    private readonly onRunningChanged?: () => void,
    deliveryOf?: DeliveryOf,
    outputLimit = OUTPUT_LIMIT,
  ) {
    this.outputs = new JobOutputs(outputLimit);
    this.ledger = new JobLedger(db, deliveryOf);
    this.ledger.recover();
  }

  onEnded(listener: Ended): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Any running or queued job of the thread, a wait included. */
  busy(threadId: string): string | undefined {
    return this.find(threadId, () => true);
  }

  /** What runs now, by thread, as the thread list and the quit dialog name it. */
  runningWork(): Map<string, RunningWork[]> {
    const work = new Map<string, RunningWork[]>();
    for (const [jobId, { threadId }] of this.active) {
      const job = this.ledger.get(threadId, jobId);
      if (job?.state !== "running") continue;
      const { kind = "command", label = job.argv.join(" "), wait } = job;
      const entry = { jobId, kind, label, ...(wait ? { head: wait.head } : {}) };
      work.set(threadId, [...(work.get(threadId) ?? []), entry]);
    }
    return work;
  }

  /** The thread's jobs, each command of this session with the newest line it wrote. */
  list(threadId: string): JobSummary[] {
    return this.ledger.list(threadId).map((job) => {
      const failed = job.state === "ended" && job.outcome === "failed";
      const lastLine = this.outputs.get(job.jobId)?.lastLine(failed);
      return lastLine ? { ...job, lastLine } : job;
    });
  }

  /** The job, with what its command printed while that is held. */
  get(threadId: string, jobId: string): JobStatus | undefined {
    const job = this.ledger.get(threadId, jobId);
    const output = this.outputs.get(jobId);
    if (job?.state !== "ended" || !job.result || !output) return job;
    const lastLine = output.lastLine(job.outcome === "failed");
    return { ...job, result: output.result(), ...(lastLine ? { lastLine } : {}) };
  }

  /** The job as it is once it ends, the inline limit passes or the turn stops. */
  async settle(threadId: string, jobId: string, turn: AbortSignal): Promise<JobStatus | undefined> {
    const active = this.active.get(jobId);
    if (active?.threadId === threadId) await this.inline(active.done, turn);
    return this.get(threadId, jobId);
  }

  /** Starts a wait, or a command that runs once the thread's earlier commands have ended. */
  async start(threadId: string, argv: string[], work: Wait | CommandCall) {
    if (this.closing) throw new Error("The thread host is shutting down.");
    const wait = "run" in work ? work : undefined;
    const key = wait && keyOf(wait.target);
    const command = "cwd" in work ? { ...work, text: argv.join(" ") } : undefined;
    // A turn that Copilot drafts twice repeats its calls, and an unfinished one is not run again.
    const same = this.find(threadId, (other) =>
      command
        ? other.command?.text === command.text &&
          other.command.cwd === command.cwd &&
          other.command.turn === command.turn
        : other.wait === key,
    );
    if (same && wait) return { jobId: same, state: "running" as const };
    if (same && command) {
      const joined = this.active.get(same)?.command;
      if (joined) joined.approved ||= command.approved;
      return this.receipt(threadId, same, command.turn);
    }
    const ahead = command
      ? [...this.active.values()].filter((job) => job.threadId === threadId && job.command)
      : [];
    const jobId = randomUUID();
    const startedAt = Date.now();
    this.ledger.start({
      threadId,
      jobId,
      startedAt,
      argv,
      kind: wait ? "wait" : "command",
      wait: wait?.target,
      label: wait?.label ?? argv.join(" "),
      ...(ahead.length ? { queuedAt: startedAt } : {}),
    });
    const stop = new AbortController();
    const done = this.execute(threadId, jobId, argv, stop.signal, command ?? work, ahead).finally(
      () => this.active.delete(jobId),
    );
    this.active.set(jobId, {
      threadId,
      stop,
      done,
      command,
      ...(key ? { wait: key } : {}),
    });
    this.runningChanged();
    let background = wait !== undefined;
    const ended = done.then(
      (job) => {
        if (background && stop.signal.reason !== APP_QUIT) {
          for (const listener of this.listeners) {
            try {
              listener(job);
            } catch {
              console.error("Could not notify a listener that a job ended.");
            }
          }
        }
        this.runningChanged();
        return job;
      },
      (error: unknown) => {
        this.runningChanged();
        if (background) console.error("Could not record the job outcome.");
        throw error;
      },
    );
    if (!command) {
      void ended.catch(() => {});
      return { jobId, state: "running" as const };
    }
    const job = await this.inline(ended, command.turn);
    if (job) return job;
    background = true;
    return this.pending(threadId, jobId);
  }

  private async receipt(threadId: string, jobId: string, turn: AbortSignal) {
    const job = await this.settle(threadId, jobId, turn);
    return job?.state === "ended" ? job : this.pending(threadId, jobId);
  }

  private pending(threadId: string, jobId: string) {
    const queued = this.ledger.get(threadId, jobId)?.state === "queued";
    return { jobId, state: queued ? ("queued" as const) : ("running" as const) };
  }

  /** What the work gives within the inline limit; undefined once that passes or the turn stops. */
  private async inline<T>(work: Promise<T>, turn: AbortSignal): Promise<T | undefined> {
    let release = () => {};
    const released = new Promise<undefined>((resolve) => {
      release = () => resolve(undefined);
    });
    const timer = setTimeout(release, this.inlineMs);
    turn.addEventListener("abort", release, { once: true });
    if (turn.aborted) release();
    try {
      return await Promise.race([work, released]);
    } finally {
      clearTimeout(timer);
      turn.removeEventListener("abort", release);
    }
  }

  async stop(threadId: string, jobId: string): Promise<boolean> {
    const active = this.active.get(jobId);
    if (active?.threadId !== threadId) return false;
    active.stop.abort();
    await active.done;
    return true;
  }

  async close() {
    this.closing = true;
    const active = [...this.active.values()];
    for (const { stop } of active) stop.abort(APP_QUIT);
    const results = await Promise.allSettled(active.map(({ done }) => done));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  log(threadId: string, jobId: string, stream: JobStream, offset: number) {
    if (!this.ledger.get(threadId, jobId)) throw new Error("This thread has no job with that ID.");
    const output = this.outputs.get(jobId);
    return (
      output?.page(stream, offset) ?? { text: "", nextOffset: offset, eof: true, available: false }
    );
  }

  private find(threadId: string, matches: (job: Active) => boolean): string | undefined {
    for (const [jobId, job] of this.active)
      if (job.threadId === threadId && matches(job)) return jobId;
  }

  private runningChanged() {
    try {
      this.onRunningChanged?.();
    } catch {
      console.error("Could not publish the running jobs.");
    }
  }

  private async execute(
    threadId: string,
    jobId: string,
    argv: string[],
    signal: AbortSignal,
    work: Wait | CommandCall,
    ahead: readonly Active[],
  ): Promise<JobEnded> {
    const wait = "run" in work ? work : undefined;
    let exited: SpiExit | undefined;
    let reason: string | undefined;
    let result: JobEnded["result"] = null;
    let ending: JobEnding | undefined;
    try {
      if (ahead.length) {
        await afterAll(ahead, signal);
        signal.throwIfAborted();
      }
      const output = wait ? new JobOutput() : this.outputs.open(jobId);
      exited = await ("cwd" in work
        ? this.run(argv, output, signal, work.cwd, () => {
            if (!work.approved && work.requiresApproval()) throw ACCESS_CHANGED;
            this.ledger.ran(jobId);
            this.runningChanged();
          })
        : work.run(argv, output, signal));
      reason = exited.reason;
      if (!wait) this.outputs.end(jobId, exited.result);
      result = wait ? (exited.result ?? output.result()) : NOT_KEPT;
    } catch (error) {
      if (error === ACCESS_CHANGED) {
        this.outputs.discard(jobId);
        ending = "cancelled";
      }
      reason ??= error instanceof Error ? liveText(error.message) : "The job could not finish.";
    }
    const quit = signal.reason === APP_QUIT;
    const ran = exited !== undefined && exited.ending !== "could_not_start";
    if (signal.aborted) {
      ending = !wait && !ran ? "cancelled" : quit ? "quit" : "stopped";
      if (ending === "cancelled")
        reason = quit ? QUIT_BEFORE_RUN : "The job was stopped before it ran.";
      else if (quit) reason = "SPI Code quit while the job was running.";
      else reason = wait ? "The check wait was stopped." : (reason ?? "The job was stopped.");
    } else ending ??= exited ? (exited.ending ?? "exited") : wait ? "not_read" : "could_not_start";
    const exitCode = ending === "exited" ? (exited?.exitCode ?? null) : null;
    const outcome = outcomeOf(ending, exitCode);
    if (wait && result?.kind === "json")
      result = { kind: "json", value: { ...(result.value as object), wait: ending } };
    this.ledger.end(
      jobId,
      {
        endedAt: Date.now(),
        outcome,
        exitCode,
        reason,
        result,
        ending,
        checks: exited?.checks,
        movedTo: ending === "head_moved" ? exited?.movedTo : undefined,
      },
      quit,
    );
    const job = this.get(threadId, jobId);
    if (job?.state !== "ended") throw new Error("The job outcome could not be read.");
    return job;
  }
}
