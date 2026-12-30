// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { DatabaseSync } from "node:sqlite";
import {
  type JobEnded,
  type JobStatus,
  JobStatusSchema,
  type JobSummary,
} from "@spi-code/contracts";
import { liveText } from "../exec/live-redactor.js";
import { createRunStore } from "../store/store.js";
import { legacyWait } from "./endings.js";

type Started = Pick<
  JobStatus,
  "threadId" | "jobId" | "argv" | "startedAt" | "kind" | "wait" | "label"
>;
type End = Omit<JobEnded, keyof Started | "state" | "elapsedMs" | "queuedAt">;
type Delivery = Pick<JobEnded, "delivery" | "reportedAt">;
/** What the thread's journal says of a job's ending; undefined when it does not hold it. */
export type DeliveryOf = (threadId: string, jobId: string) => Delivery | undefined;
type JobRow = { id: string; created_at: string; started: string; ended: string | null };

const jobRows = `
  SELECT r.id, r.created_at, s.data_json AS started, e.data_json AS ended
    FROM runs r
    JOIN run_events s ON s.run_id = r.id AND s.seq = 1 AND s.kind = 'started'
    LEFT JOIN run_events e ON e.run_id = r.id AND e.seq = 2 AND e.kind = 'ended'
   WHERE r.kind = 'spi' `;

function status({ id, created_at, started, ended }: JobRow, deliveryOf?: DeliveryOf): JobStatus {
  const startedAt = Date.parse(created_at);
  const base = { ...JSON.parse(started), jobId: id, startedAt };
  if (!ended)
    return JobStatusSchema.parse({
      ...base,
      state: "running",
      elapsedMs: Math.max(0, Date.now() - startedAt),
    });
  const end: End = JSON.parse(ended);
  const delivery: Delivery = end.delivery
    ? (deliveryOf?.(base.threadId, id) ?? { delivery: "held" })
    : { delivery: "reported" };
  return legacyWait(
    JobStatusSchema.parse({
      ...base,
      ...end,
      ...delivery,
      state: "ended",
      elapsedMs: Math.max(0, end.endedAt - startedAt),
    }),
  );
}

export class JobLedger {
  private readonly store;
  private readonly threadJobs;
  private readonly running;
  private readonly byId;
  private readonly tracked;

  constructor(
    db: DatabaseSync,
    private readonly deliveryOf?: DeliveryOf,
  ) {
    this.store = createRunStore(db);
    const owner = "json_extract(s.data_json, '$.threadId') = ?";
    this.threadJobs = db.prepare(`${jobRows} AND ${owner} ORDER BY r.created_at, r.rowid`);
    this.byId = db.prepare(`${jobRows} AND ${owner} AND r.id = ?`);
    this.running = db.prepare(`${jobRows} AND e.run_id IS NULL`);
    this.tracked = db.prepare(`
      SELECT r.id, json_extract(s.data_json, '$.threadId') AS threadId FROM runs r
        JOIN run_events s ON s.run_id = r.id AND s.seq = 1
        JOIN run_events e ON e.run_id = r.id AND e.seq = 2 AND e.kind = 'ended'
        LEFT JOIN run_events n ON n.run_id = r.id AND n.seq = 3 AND n.kind = 'restart-notified'
       WHERE r.kind = 'spi' AND n.run_id IS NULL
         AND (e.message = 'restart' OR json_extract(e.data_json, '$.delivery') IS NOT NULL)
       ORDER BY r.created_at, r.rowid`);
  }

  start({ jobId, threadId, argv, startedAt, kind, wait, label }: Started) {
    this.store.create(
      { id: jobId, kind: "spi", createdAt: new Date(startedAt).toISOString() },
      {
        kind: "started",
        data: { threadId, argv: argv.map(liveText), kind, wait, label },
      },
    );
  }

  end(jobId: string, data: End, restart = false) {
    this.store.appendEvent(
      jobId,
      {
        kind: "ended",
        data: { ...data, delivery: "held" },
        ...(restart ? { message: "restart" } : {}),
      },
      new Date(data.endedAt).toISOString(),
    );
  }

  recover() {
    for (const { id } of this.running.all() as JobRow[]) {
      this.end(
        id,
        {
          endedAt: Date.now(),
          outcome: "cancelled",
          exitCode: null,
          reason: "SPI Code restarted while the job was running.",
          result: null,
          ending: "quit",
        },
        true,
      );
    }
  }

  /** Endings the journal should hold, with those an older SPI Code cut off and never told of. */
  undelivered(): { threadId: string; jobId: string }[] {
    return this.tracked
      .all()
      .map(({ id, threadId }) => ({ threadId: String(threadId), jobId: String(id) }))
      .filter(({ threadId, jobId }) => !this.deliveryOf?.(threadId, jobId));
  }

  get(threadId: string, jobId: string): JobStatus | undefined {
    const row = this.byId.get(threadId, jobId) as JobRow | undefined;
    return row && status(row, this.deliveryOf);
  }

  list(threadId: string): JobSummary[] {
    return (this.threadJobs.all(threadId) as JobRow[]).map((row) => {
      const job = status(row, this.deliveryOf);
      if (job.state !== "ended") return job;
      const { result: _, ...summary } = job;
      return summary;
    });
  }
}
