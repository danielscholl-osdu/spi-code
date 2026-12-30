// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { DatabaseSync } from "node:sqlite";
import { ACCESS_MODES } from "./access.js";
import type { JournalEntry, ThreadEvent } from "./types.js";

type Row = {
  thread_id: string;
  sequence: number;
  at: number;
  payload: string;
  thread_id_has_nul?: number;
  payload_has_nul?: number;
};

function strictKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  const allowed = new Set([...required, ...optional]);
  if (
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !allowed.has(key))
  )
    throw new Error("Invalid thread journal event");
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function nonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid card journal event");
  return value as Record<string, unknown>;
}

function validateCard(value: unknown): void {
  const card = object(value);
  strictKeys(
    card,
    ["id", "threadId", "tool", "tier", "target", "args", "bindings", "state"],
    ["outcome", "approvedAt"],
  );
  const target = object(card.target);
  strictKeys(target, ["repo", "label"]);
  if (
    ![card.id, card.threadId, card.tool, target.repo, target.label].every(nonemptyString) ||
    !/^[\w.-]+\/[\w.-]+$/u.test(String(target.repo)) ||
    (card.tier !== "change" && card.tier !== "consequential") ||
    ![
      "pending",
      "approved",
      "waiting",
      "binding failed",
      "executing",
      "applied",
      "not applied",
      "unknown",
      "declined",
      "invalidated",
    ].includes(String(card.state)) ||
    typeof card.state !== "string" ||
    (card.approvedAt !== undefined &&
      (typeof card.approvedAt !== "number" ||
        !Number.isSafeInteger(card.approvedAt) ||
        card.approvedAt < 0)) ||
    !Array.isArray(card.bindings)
  )
    throw new Error("Invalid card journal event");
  for (const value of card.bindings) {
    const binding = object(value);
    strictKeys(binding, ["name", "value"]);
    if (!nonemptyString(binding.name)) throw new Error("Invalid card binding");
  }
  if (card.outcome === undefined) return;
  const outcome = object(card.outcome);
  strictKeys(
    outcome,
    [],
    ["runUrl", "mergeSha", "mergedAt", "merge", "reason", "lookup", "workflowResult"],
  );
  if (
    (outcome.runUrl !== undefined &&
      (!nonemptyString(outcome.runUrl) || URL.parse(outcome.runUrl)?.protocol !== "https:")) ||
    (outcome.mergeSha !== undefined &&
      (typeof outcome.mergeSha !== "string" ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(outcome.mergeSha))) ||
    (outcome.mergedAt !== undefined &&
      (typeof outcome.mergedAt !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/u.test(outcome.mergedAt) ||
        !Number.isFinite(Date.parse(outcome.mergedAt)))) ||
    (outcome.reason !== undefined && !nonemptyString(outcome.reason)) ||
    (outcome.workflowResult !== undefined && !nonemptyString(outcome.workflowResult))
  )
    throw new Error("Invalid card outcome");
  if (outcome.merge !== undefined) {
    const merge = object(outcome.merge);
    strictKeys(merge, ["source", "mergedBy"]);
    const actor = object(merge.mergedBy);
    strictKeys(actor, ["id", "login"]);
    if (
      (merge.source !== "receipt" && merge.source !== "observed" && merge.source !== "outside") ||
      !nonnegativeInteger(actor.id) ||
      actor.id === 0 ||
      !nonemptyString(actor.login)
    )
      throw new Error("Invalid merge outcome");
  }
}

function validateAgent(value: unknown): void {
  const agent = object(value);
  strictKeys(
    agent,
    ["id", "name", "state", "startedAt"],
    ["brief", "note", "model", "steps", "answer", "endedAt"],
  );
  if (
    !nonemptyString(agent.id) ||
    !nonemptyString(agent.name) ||
    !["running", "waiting", "done", "failed"].includes(String(agent.state)) ||
    !nonnegativeInteger(agent.startedAt) ||
    (agent.endedAt !== undefined && !nonnegativeInteger(agent.endedAt)) ||
    [agent.brief, agent.note, agent.model, agent.answer].some(
      (text) => text !== undefined && typeof text !== "string",
    ) ||
    (agent.steps !== undefined &&
      !(Array.isArray(agent.steps) && agent.steps.every(nonemptyString)))
  )
    throw new Error("Invalid thread agent event");
}

function validRequest(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  strictKeys(request, ["forge", "repository", "requestNumber", "url"], ["draft"]);
  if (
    (request.forge !== "github" && request.forge !== "gitlab") ||
    !nonemptyString(request.repository) ||
    !nonnegativeInteger(request.requestNumber) ||
    request.requestNumber === 0 ||
    !nonemptyString(request.url) ||
    (request.draft !== undefined && typeof request.draft !== "boolean")
  )
    return false;
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

function validLanding(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const landing = value as Record<string, unknown>;
  if (landing.target === "asking") {
    strictKeys(landing, ["target"]);
    return true;
  }
  const common = ["target", "branch", "baseRef", "worktree", "head"] as const;
  if (
    landing.target !== "fork-main" &&
    landing.target !== "fork-integration" &&
    landing.target !== "upstream" &&
    landing.target !== "request"
  )
    return false;
  if (landing.target === "request")
    strictKeys(landing, [...common, "forge", "repository", "requestNumber", "sourceBranch"]);
  else strictKeys(landing, common);
  return (
    nonemptyString(landing.branch) &&
    nonemptyString(landing.baseRef) &&
    nonemptyString(landing.worktree) &&
    typeof landing.head === "string" &&
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(landing.head) &&
    (landing.target !== "request" ||
      ((landing.forge === "github" || landing.forge === "gitlab") &&
        nonemptyString(landing.repository) &&
        typeof landing.requestNumber === "number" &&
        Number.isSafeInteger(landing.requestNumber) &&
        landing.requestNumber > 0 &&
        nonemptyString(landing.sourceBranch)))
  );
}

function journalEntry(payload: string): JournalEntry {
  const parsed: unknown = JSON.parse(payload);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Invalid thread journal event");
  const entry = parsed as Record<string, unknown>;
  switch (entry.type) {
    case "thread.settled":
      strictKeys(entry, ["type", "reason", "settledAt"], ["held"]);
      if (
        (entry.reason !== "operator" && entry.reason !== "inactivity") ||
        !nonnegativeInteger(entry.settledAt) ||
        (entry.held !== undefined && typeof entry.held !== "boolean")
      )
        throw new Error("Invalid thread settlement event");
      break;
    case "thread.unsettled":
      strictKeys(entry, ["type", "reason"], ["restore"]);
      if (entry.reason !== "operator" || (entry.restore !== undefined && entry.restore !== true))
        throw new Error("Invalid thread un-settlement event");
      break;
    case "thread.seen":
      strictKeys(entry, ["type", "seenSequence"]);
      if (!nonnegativeInteger(entry.seenSequence)) throw new Error("Invalid thread seen event");
      break;
    case "thread.sandbox":
      strictKeys(entry, ["type", "message"], ["report"]);
      if (
        !nonemptyString(entry.message) ||
        (entry.report !== undefined && entry.report !== "confined")
      )
        throw new Error("Invalid sandbox notice");
      break;
    case "thread.note":
      strictKeys(entry, ["type", "text", "kind"]);
      if (
        typeof entry.text !== "string" ||
        !nonemptyString(entry.text.trim()) ||
        !["progress", "stop", "done", "receipt"].includes(String(entry.kind))
      )
        throw new Error("Invalid thread note");
      entry.text = entry.text.trim();
      break;
    case "thread.landed":
      strictKeys(entry, ["type", "landsIn"], ["request"]);
      if (
        !validLanding(entry.landsIn) ||
        (entry.request !== undefined && !validRequest(entry.request))
      )
        throw new Error("Invalid thread landed event");
      break;
    case "thread.pushed":
      strictKeys(entry, ["type", "head"], ["request", "branch", "remote", "opened", "by"]);
      if (
        (entry.by !== undefined && entry.by !== "copilot") ||
        (entry.branch !== undefined && !nonemptyString(entry.branch)) ||
        (entry.remote !== undefined &&
          entry.remote !== "origin" &&
          entry.remote !== "operator-fork") ||
        (entry.opened !== undefined && entry.opened !== true) ||
        !nonemptyString(entry.head) ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(entry.head) ||
        (entry.request !== undefined && !validRequest(entry.request))
      )
        throw new Error("Invalid thread pushed event");
      break;
    case "thread.renamed":
      strictKeys(entry, ["type", "title"]);
      if (typeof entry.title !== "string" || !entry.title.trim())
        throw new Error("Invalid thread rename event");
      break;
    case "thread.access-changed":
      strictKeys(entry, ["type", "accessMode"]);
      if (!ACCESS_MODES.some((mode) => mode === entry.accessMode))
        throw new Error("Invalid thread access event");
      break;
    case "thread.discarded":
      strictKeys(entry, ["type", "branch"]);
      if (!nonemptyString(entry.branch)) throw new Error("Invalid thread discard event");
      break;
    case "agent.state":
      strictKeys(entry, ["type", "agent"]);
      validateAgent(entry.agent);
      break;
    case "message.steered":
      strictKeys(entry, ["type", "turnId", "messageId"]);
      if (!nonemptyString(entry.turnId) || !nonemptyString(entry.messageId))
        throw new Error("Invalid steered message event");
      break;
    case "thread.deleted":
    case "thread.stopped":
      strictKeys(entry, ["type"]);
      break;
    case "job.notice": {
      strictKeys(entry, ["type", "notice"], ["held"]);
      const notice = object(entry.notice);
      strictKeys(notice, ["id", "outcome", "result", "exitCode"], ["reason"]);
      if (
        (entry.held !== undefined && entry.held !== true) ||
        !nonemptyString(notice.id) ||
        (notice.outcome !== "succeeded" &&
          notice.outcome !== "failed" &&
          notice.outcome !== "cancelled") ||
        (notice.exitCode !== null && !Number.isSafeInteger(notice.exitCode)) ||
        (notice.reason !== undefined && typeof notice.reason !== "string")
      )
        throw new Error("Invalid job notice");
      break;
    }
    case "job.given":
      strictKeys(entry, ["type", "turnId", "jobId"]);
      if (!nonemptyString(entry.turnId) || !nonemptyString(entry.jobId))
        throw new Error("Invalid job delivery event");
      break;
    case "card.raised":
    case "card.state":
      strictKeys(entry, ["type", "card"]);
      validateCard(entry.card);
      break;
    case "phase.changed":
      strictKeys(entry, ["type", "phaseId", "action", "by"]);
      if (
        !nonemptyString(entry.phaseId) ||
        !nonemptyString(entry.by) ||
        ![
          "raised",
          "approved",
          "declined",
          "invalidated",
          "pause",
          "resume",
          "hold",
          "keep-waiting",
          "read-again",
          "finish-first",
          "end",
          "supersede",
          "finished",
          "done",
        ].includes(String(entry.action))
      )
        throw new Error("Invalid rollout phase event");
      break;
  }
  return parsed as JournalEntry;
}

function decode(row: Row): ThreadEvent {
  if (!Number.isSafeInteger(row.sequence) || row.sequence <= 0 || !nonnegativeInteger(row.at))
    throw new Error("Invalid thread journal row");
  const entry = journalEntry(row.payload);
  if (
    (entry.type === "card.raised" || entry.type === "card.state") &&
    entry.card.threadId !== row.thread_id
  )
    throw new Error("Card belongs to another thread");
  return {
    ...entry,
    threadId: row.thread_id,
    sequence: row.sequence,
    at: row.at,
  };
}

export class ThreadJournal {
  private readonly insert;
  private readonly after;
  private readonly all;
  private readonly last;
  private readonly removeRows;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS thread_engine_journal (
        thread_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        at INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (thread_id, sequence)
      ) STRICT, WITHOUT ROWID
    `);
    this.insert = db.prepare(`
      INSERT INTO thread_engine_journal (thread_id, sequence, at, payload)
      SELECT ?, coalesce(max(sequence), 0) + 1, ?, ?
      FROM thread_engine_journal WHERE thread_id = ?
      RETURNING thread_id, sequence, at, payload
    `);
    this.after = db.prepare(`
      SELECT * FROM thread_engine_journal WHERE thread_id = ? AND sequence > ? ORDER BY sequence
    `);
    this.all = db.prepare(`
      SELECT *,
        instr(CAST(thread_id AS BLOB), x'00') AS thread_id_has_nul,
        instr(CAST(payload AS BLOB), x'00') AS payload_has_nul
      FROM thread_engine_journal
      ORDER BY thread_id, sequence
    `);
    this.last = db.prepare(`
      SELECT journal.*
      FROM thread_engine_journal journal
      WHERE journal.sequence = (
        SELECT max(last.sequence)
        FROM thread_engine_journal last
        WHERE last.thread_id = journal.thread_id
      )
        AND instr(CAST(journal.thread_id AS BLOB), x'00') = 0
        AND instr(CAST(journal.payload AS BLOB), x'00') = 0
      ORDER BY journal.thread_id
    `);
    this.removeRows = db.prepare("DELETE FROM thread_engine_journal WHERE thread_id = ?");
  }

  *load(): Iterable<{ id: string; sequence: number; at: number; decode(): ThreadEvent }> {
    for (const entry of this.all.iterate()) {
      const row = entry as Row;
      if (row.thread_id_has_nul) continue;
      yield {
        id: row.thread_id,
        sequence: row.sequence,
        at: row.at,
        decode: () => {
          if (row.payload_has_nul) throw new Error("Invalid thread journal row");
          return decode(row);
        },
      };
    }
  }

  since(id: string, sequence: number): ThreadEvent[] {
    return this.after.all(id, sequence).map((row) => decode(row as Row));
  }

  append(id: string, entries: readonly JournalEntry[]): ThreadEvent[] {
    const at = Date.now();
    const payloads = entries.map((entry) => JSON.stringify(entry));
    const [first] = payloads;
    if (first === undefined) return [];
    if (payloads.length === 1) return [this.write(id, at, first)];

    this.db.exec("SAVEPOINT thread_engine_append");
    try {
      const events = payloads.map((payload) => this.write(id, at, payload));
      this.db.exec("RELEASE thread_engine_append");
      return events;
    } catch (error) {
      this.db.exec("ROLLBACK TO thread_engine_append; RELEASE thread_engine_append");
      throw error;
    }
  }

  deletedThreads(): string[] {
    const deleted: string[] = [];
    for (const entry of this.last.iterate()) {
      const row = entry as Row;
      try {
        if (decode(row).type === "thread.deleted") deleted.push(row.thread_id);
      } catch {
        // A damaged last row is not a strict tombstone.
      }
    }
    return deleted;
  }

  remove<T>(id: string, transaction: () => T): T {
    if (this.db.isTransaction)
      throw new Error("Cannot delete a thread while another SQLite transaction is open.");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.removeRows.run(id);
      const result = transaction();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) {
        try {
          this.db.exec("ROLLBACK");
        } catch (rollbackError) {
          const message = error instanceof Error ? error.message : String(error);
          throw new AggregateError([error, rollbackError], message, { cause: error });
        }
      }
      throw error;
    }
  }

  private write(id: string, at: number, payload: string): ThreadEvent {
    return decode(this.insert.get(id, at, payload, id) as Row);
  }
}
