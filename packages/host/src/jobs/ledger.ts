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
type JobRow = { id: string; created_at: string; started: string; ended: string | null };

const jobRows = `
  SELECT r.id, r.created_at, s.data_json AS started, e.data_json AS ended
    FROM runs r
    JOIN run_events s ON s.run_id = r.id AND s.seq = 1 AND s.kind = 'started'
    LEFT JOIN run_events e ON e.run_id = r.id AND e.seq = 2 AND e.kind = 'ended'
   WHERE r.kind = 'spi' `;

function status({ id, created_at, started, ended }: JobRow): JobStatus {
  const startedAt = Date.parse(created_at);
  const base = { ...JSON.parse(started), jobId: id, startedAt };
  if (!ended)
    return JobStatusSchema.parse({
      ...base,
      state: "running",
      elapsedMs: Math.max(0, Date.now() - startedAt),
    });
  const end: End = JSON.parse(ended);
  return legacyWait(
    JobStatusSchema.parse({
      ...base,
      ...end,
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
  private readonly notices;

  constructor(db: DatabaseSync) {
    this.store = createRunStore(db);
    const owner = "json_extract(s.data_json, '$.threadId') = ?";
    this.threadJobs = db.prepare(`${jobRows} AND ${owner} ORDER BY r.created_at, r.rowid`);
    this.byId = db.prepare(`${jobRows} AND ${owner} AND r.id = ?`);
    this.running = db.prepare(`${jobRows} AND e.run_id IS NULL`);
    this.notices = db.prepare(`
      SELECT r.id FROM runs r
        JOIN run_events s ON s.run_id = r.id AND s.seq = 1
        JOIN run_events e ON e.run_id = r.id AND e.seq = 2 AND e.message = 'restart'
        LEFT JOIN run_events n ON n.run_id = r.id AND n.seq = 3 AND n.kind = 'restart-notified'
       WHERE r.kind = 'spi' AND ${owner} AND n.run_id IS NULL ORDER BY r.created_at, r.rowid`);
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
        data,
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

  restartNotices(threadId: string): string[] {
    return this.notices.all(threadId).map(({ id }) => String(id));
  }

  markNotified(ids: readonly string[]) {
    for (const id of ids)
      this.store.appendEvent(id, { kind: "restart-notified" }, new Date().toISOString());
  }

  get(threadId: string, jobId: string): JobStatus | undefined {
    const row = this.byId.get(threadId, jobId) as JobRow | undefined;
    return row && status(row);
  }

  list(threadId: string): JobSummary[] {
    return (this.threadJobs.all(threadId) as JobRow[]).map((row) => {
      const job = status(row);
      if (job.state !== "ended") return job;
      const { result: _, ...summary } = job;
      return summary;
    });
  }
}
