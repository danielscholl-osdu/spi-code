// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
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
import { type DeliveryOf, JobLedger } from "./ledger.js";
import {
  lastLineOf,
  lastOutput,
  type RunSpi,
  readJobLog,
  type SpiExit,
  spiResult,
} from "./spi-process.js";

const INLINE_MS = 1500;
const APP_QUIT = Symbol("SPI Code quit");
type Ended = (job: JobEnded) => void;

/** A wait changes nothing, so it runs beside the thread's one command. */
export interface Wait {
  target: NonNullable<JobStatus["wait"]>;
  label: string;
  run: RunSpi;
}

const keyOf = ({ repository, number, head }: Wait["target"]) =>
  `${repository.toLowerCase()}#${number}@${head}`;

export class SpiJobs {
  readonly ledger: JobLedger;
  private readonly active = new Map<
    string,
    { threadId: string; stop: AbortController; done: Promise<JobEnded>; wait?: string }
  >();
  private readonly listeners = new Set<Ended>();
  private closing = false;

  constructor(
    db: DatabaseSync,
    private readonly root: string,
    private readonly run: RunSpi,
    private readonly inlineMs = INLINE_MS,
    private readonly onRunningChanged?: () => void,
    deliveryOf?: DeliveryOf,
  ) {
    this.ledger = new JobLedger(db, deliveryOf);
    this.ledger.recover();
  }

  onEnded(listener: Ended): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Any running job of the thread, a wait included. */
  busy(threadId: string): string | undefined {
    return this.find(threadId, () => true);
  }

  runningCommand(threadId: string): string | undefined {
    return this.find(threadId, (wait) => wait === undefined);
  }

  /** What runs now, by thread, as the thread list and the quit dialog name it. */
  runningWork(): Map<string, RunningWork[]> {
    const work = new Map<string, RunningWork[]>();
    for (const [jobId, { threadId }] of this.active) {
      const job = this.ledger.get(threadId, jobId);
      if (job?.state !== "running") continue;
      const { kind = "command", label = ["spi", ...job.argv].join(" "), wait } = job;
      const entry = { jobId, kind, label, ...(wait ? { head: wait.head } : {}) };
      work.set(threadId, [...(work.get(threadId) ?? []), entry]);
    }
    return work;
  }

  /** The thread's jobs, each running command with the newest line it wrote. */
  list(threadId: string): Promise<JobSummary[]> {
    return Promise.all(
      this.ledger.list(threadId).map(async (job) => {
        if (job.state !== "running" || job.kind === "wait") return job;
        const lastLine = await lastOutput(join(this.root, job.jobId));
        return lastLine ? { ...job, lastLine } : job;
      }),
    );
  }

  async start(threadId: string, argv: string[], wait?: Wait) {
    if (this.closing) throw new Error("The thread host is shutting down.");
    const key = wait && keyOf(wait.target);
    const running = this.find(threadId, (other) => other === key);
    if (running && wait) return { jobId: running, state: "running" as const };
    if (running) throw new Error(`This thread already has a running command (${running}).`);
    const jobId = randomUUID();
    const words = wait?.label ?? ["spi", ...argv.map(liveText)].join(" ");
    this.ledger.start({
      threadId,
      jobId,
      startedAt: Date.now(),
      argv,
      kind: wait ? "wait" : "command",
      wait: wait?.target,
      label: liveText(words.replace(/\s+/gu, " ").trim()),
    });
    const stop = new AbortController();
    let background = wait !== undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = this.execute(threadId, jobId, argv, stop.signal, wait).finally(() => {
      this.active.delete(jobId);
      clearTimeout(timer);
    });
    this.active.set(jobId, { threadId, stop, done, ...(key ? { wait: key } : {}) });
    this.runningChanged();
    const inline = done.then(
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
    if (wait) {
      void inline.catch(() => {});
      return { jobId, state: "running" as const };
    }
    return Promise.race([
      inline,
      new Promise<{ jobId: string; state: "running" }>((resolve) => {
        timer = setTimeout(() => {
          background = true;
          resolve({ jobId, state: "running" });
        }, this.inlineMs);
      }),
    ]);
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
    return readJobLog(join(this.root, jobId), stream, offset);
  }

  private find(threadId: string, matches: (wait?: string) => boolean): string | undefined {
    for (const [jobId, job] of this.active)
      if (job.threadId === threadId && matches(job.wait)) return jobId;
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
    wait: Wait | undefined,
  ): Promise<JobEnded> {
    const directory = join(this.root, jobId);
    let exited: SpiExit | undefined;
    let reason: string | undefined;
    let result: JobEnded["result"] = null;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      signal.throwIfAborted();
      exited = await (wait?.run ?? this.run)(argv, directory, signal);
      reason = exited.reason;
      result = exited.result ?? (await spiResult(directory));
    } catch (error) {
      reason ??= error instanceof Error ? liveText(error.message) : "The job could not finish.";
    }
    const quit = signal.reason === APP_QUIT;
    const ran = exited !== undefined && exited.ending !== "could_not_start";
    let ending: JobEnding;
    if (signal.aborted) {
      ending = !wait && !ran ? "cancelled" : quit ? "quit" : "stopped";
      if (ending === "cancelled")
        reason = quit ? "SPI Code quit before the job ran." : "The job was stopped before it ran.";
      else if (quit) reason = "SPI Code quit while the job was running.";
      else reason = wait ? "The check wait was stopped." : (reason ?? "The job was stopped.");
    } else ending = exited ? (exited.ending ?? "exited") : wait ? "not_read" : "could_not_start";
    const exitCode = ending === "exited" ? (exited?.exitCode ?? null) : null;
    const outcome = outcomeOf(ending, exitCode);
    if (wait && result?.kind === "json")
      result = { kind: "json", value: { ...(result.value as object), wait: ending } };
    const logs =
      result?.kind === "json" && !wait ? await spiResult(directory).catch(() => undefined) : result;
    const lastLine =
      logs?.kind === "text"
        ? (outcome === "failed" && lastLineOf(logs.stderr)) || lastLineOf(logs.stdout)
        : undefined;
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
        lastLine,
      },
      quit,
    );
    const job = this.ledger.get(threadId, jobId);
    if (job?.state !== "ended") throw new Error("The job outcome could not be read.");
    return job;
  }
}
