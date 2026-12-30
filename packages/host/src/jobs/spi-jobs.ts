// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { JobEnded, JobStream } from "@spi-code/contracts";
import { liveText } from "../exec/live-redactor.js";
import { JobLedger } from "./ledger.js";
import { type RunSpi, readJobLog, spiResult } from "./spi-process.js";

const INLINE_MS = 1500;
const APP_QUIT = Symbol("SPI Code quit");
type Ended = (job: JobEnded) => void;

export class SpiJobs {
  readonly ledger: JobLedger;
  private readonly active = new Map<
    string,
    { jobId: string; stop: AbortController; done: Promise<JobEnded> }
  >();
  private readonly listeners = new Set<Ended>();
  private closing = false;

  constructor(
    db: DatabaseSync,
    private readonly root: string,
    private readonly run: RunSpi,
    private readonly inlineMs = INLINE_MS,
    private readonly onRunningChanged?: () => void,
  ) {
    this.ledger = new JobLedger(db);
    this.ledger.recover();
  }

  onEnded(listener: Ended): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  busy(threadId: string): string | undefined {
    return this.active.get(threadId)?.jobId;
  }

  runningJobs() {
    return [...this.active].flatMap(([threadId, { jobId }]) => {
      const job = this.ledger.get(threadId, jobId);
      return job?.state === "running" ? [{ jobId, argv: job.argv }] : [];
    });
  }

  async start(threadId: string, argv: string[]) {
    if (this.closing) throw new Error("The thread host is shutting down.");
    const running = this.busy(threadId);
    if (running) throw new Error(`This thread already has a running job (${running}).`);
    const jobId = randomUUID();
    this.ledger.start({ threadId, jobId, startedAt: Date.now(), argv });
    const stop = new AbortController();
    let background = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = this.execute(threadId, jobId, argv, stop.signal).finally(() => {
      this.active.delete(threadId);
      clearTimeout(timer);
    });
    this.active.set(threadId, { jobId, stop, done });
    this.runningChanged();
    const inline = done.then(
      (job) => {
        if (background && stop.signal.reason !== APP_QUIT) {
          for (const listener of this.listeners) {
            try {
              listener(job);
            } catch {
              console.error("Could not notify a listener that an SPI job ended.");
            }
          }
        }
        this.runningChanged();
        return job;
      },
      (error: unknown) => {
        this.runningChanged();
        if (background) console.error("Could not record the outcome of an SPI job.");
        throw error;
      },
    );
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
    const active = this.active.get(threadId);
    if (active?.jobId !== jobId) return false;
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

  private runningChanged() {
    try {
      this.onRunningChanged?.();
    } catch {
      console.error("Could not publish the running SPI jobs.");
    }
  }

  private async execute(
    threadId: string,
    jobId: string,
    argv: string[],
    signal: AbortSignal,
  ): Promise<JobEnded> {
    const directory = join(this.root, jobId);
    let exitCode: number | null = null;
    let reason: string | undefined;
    let result: JobEnded["result"] = null;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      signal.throwIfAborted();
      const exited = await this.run(argv, directory, signal);
      ({ exitCode, reason } = exited);
      result = exited.result ?? (await spiResult(directory));
    } catch (error) {
      reason ??=
        error instanceof Error ? liveText(error.message) : "The spi command could not finish.";
    }
    const cancelled = signal.aborted;
    const quit = signal.reason === APP_QUIT;
    if (quit) reason = "SPI Code quit while the job was running.";
    else if (cancelled && !reason) reason = "The spi job was stopped.";
    this.ledger.end(
      jobId,
      {
        endedAt: Date.now(),
        outcome: cancelled ? "cancelled" : exitCode === 0 ? "succeeded" : "failed",
        exitCode: cancelled ? null : exitCode,
        reason,
        result,
      },
      quit,
    );
    const job = this.ledger.get(threadId, jobId);
    if (job?.state !== "ended") throw new Error("The spi job outcome could not be read.");
    return job;
  }
}
