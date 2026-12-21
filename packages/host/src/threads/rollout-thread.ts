// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { DatabaseSync } from "node:sqlite";
import {
  type RolloutProgress,
  RolloutProgressSchema,
  type ViewSnapshot,
} from "@spi-code/contracts";
import type { ThreadEngine, ThreadSummary } from "@spi-code/threads";

export const ROLLOUT_SCOPE = "template";

export const rolloutTitle = (sha: string) => `Rollout ${sha.slice(0, 7)}`;

type Engine = Pick<ThreadEngine<unknown>, "list" | "create">;

/** Whether this is an open thread for the rollout commit. */
export function isOpenRolloutThread(
  { id, thread, status }: ThreadSummary,
  sha: string,
  excluding?: string,
) {
  return (
    id !== excluding && thread.rollout === sha && status !== "Settled" && status !== "Can't be read"
  );
}

/** The rollout's one open thread for a template commit; settled history stays filed. */
export function rolloutThread(engine: Engine, sha: string): string {
  const found = engine.list().find((thread) => isOpenRolloutThread(thread, sha));
  return (
    found?.id ?? engine.create({ scope: ROLLOUT_SCOPE, title: rolloutTitle(sha), rollout: sha })
  );
}

export interface RolloutCommit {
  sha: string;
  label: string;
  provedAt: string;
  progress: RolloutProgress;
}

/** The rollout the sweep's rollout model proved; none when core built no model for it. */
export function provedRollout(
  view: ViewSnapshot | undefined,
): Omit<RolloutCommit, "provedAt"> | undefined {
  const visual = view?.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (visual?.kind !== "rollout") return undefined;
  const { progress, target } = visual.projection ?? {};
  if (!progress || !target) return undefined;
  return { sha: target.sha, label: target.label, progress };
}

const KEPT = 20;

/** The newest proof of each commit across both lists, newest first. */
export function newestFirst(...lists: (readonly RolloutCommit[])[]): RolloutCommit[] {
  const by = new Map<string, RolloutCommit>();
  for (const commit of lists.flat()) {
    const known = by.get(commit.sha);
    if (!known || known.provedAt < commit.provedAt) by.set(commit.sha, commit);
  }
  return [...by.values()].sort((a, b) => b.provedAt.localeCompare(a.provedAt));
}

/** Every template commit whose rollout a sweep proved, kept apart from thread records. */
export class RolloutLedger {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS rollout_commits (
      sha TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      proved_at TEXT NOT NULL,
      progress TEXT NOT NULL,
      settled INTEGER NOT NULL DEFAULT 0
    ) STRICT`);
  }

  record(commit: RolloutCommit) {
    this.db
      .prepare(
        `INSERT INTO rollout_commits (sha, label, proved_at, progress) VALUES (?, ?, ?, ?)
         ON CONFLICT(sha) DO UPDATE SET label = excluded.label, proved_at = excluded.proved_at,
           progress = excluded.progress`,
      )
      .run(commit.sha, commit.label, commit.provedAt, JSON.stringify(commit.progress));
  }

  /** Newest proof first; a row that no longer parses is left out. */
  list(): RolloutCommit[] {
    return this.read(
      "SELECT sha, label, proved_at, progress FROM rollout_commits ORDER BY proved_at DESC LIMIT ?",
      KEPT,
    );
  }

  /** Every proof whose commit starts with the prefix, however far back it was recorded. */
  search(prefix: string): RolloutCommit[] {
    return this.read(
      `SELECT sha, label, proved_at, progress FROM rollout_commits
       WHERE substr(sha, 1, ?) = ? ORDER BY proved_at DESC LIMIT ?`,
      prefix.length,
      prefix,
      KEPT,
    );
  }

  private read(sql: string, ...values: (string | number)[]): RolloutCommit[] {
    const rows = this.db.prepare(sql).all(...values) as {
      sha: string;
      label: string;
      proved_at: string;
      progress: string;
    }[];
    return rows.flatMap(({ sha, label, proved_at, progress }) => {
      try {
        const parsed = RolloutProgressSchema.safeParse(JSON.parse(progress));
        return parsed.success ? [{ sha, label, provedAt: proved_at, progress: parsed.data }] : [];
      } catch {
        return [];
      }
    });
  }

  settled(sha: string): boolean {
    const row = this.db.prepare("SELECT settled FROM rollout_commits WHERE sha = ?").get(sha) as
      | { settled: number }
      | undefined;
    return row?.settled === 1;
  }

  markSettled(sha: string) {
    this.db.prepare("UPDATE rollout_commits SET settled = 1 WHERE sha = ?").run(sha);
  }
}
