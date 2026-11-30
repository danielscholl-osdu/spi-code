// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import * as fs from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const lowercaseUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

type CleanupRow = {
  thread_id: string;
  session_id: string | null;
};

export interface ThreadCleanup {
  readonly done: Promise<void>;
  stop(): Promise<void> | undefined;
}

function notFound(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

async function removeDirectory(
  appData: string,
  parts: readonly string[],
  stopping: () => boolean,
  remove: (path: string) => Promise<void>,
): Promise<boolean> {
  if (stopping()) return false;
  let current = appData;
  const leaf = parts.at(-1);
  if (!leaf) return false;
  const parents = parts.slice(0, -1);
  for (const part of parents) {
    if (stopping()) return false;
    current = join(current, part);
    try {
      const stats = await fs.lstat(current);
      if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
    } catch (error) {
      return notFound(error);
    }
  }
  if (stopping()) return false;
  const target = join(current, leaf);
  try {
    const stats = await fs.lstat(target);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return true;
  } catch (error) {
    return notFound(error);
  }
  if (stopping()) return false;
  try {
    await remove(target);
  } catch (error) {
    if (!notFound(error)) return false;
  }
  if (stopping()) return false;
  try {
    await fs.lstat(target);
    return false;
  } catch (error) {
    return notFound(error);
  }
}

export function startThreadCleanup(db: DatabaseSync, appData: string): ThreadCleanup {
  let stopping = false;
  let stopped: Promise<void> | undefined;
  const removals = new Set<Promise<void>>();
  const remove = (path: string) => {
    const removal = fs.rm(path, { recursive: true });
    removals.add(removal);
    void removal.then(
      () => removals.delete(removal),
      () => removals.delete(removal),
    );
    return removal;
  };
  db.prepare(`
    DELETE FROM thread_pending_cleanup
    WHERE instr(CAST(thread_id AS BLOB), x'00') > 0
       OR instr(CAST(session_id AS BLOB), x'00') > 0
  `).run();
  const rows = db
    .prepare(`
      SELECT thread_id, session_id
      FROM thread_pending_cleanup
    `)
    .all() as CleanupRow[];
  const sessionLink = db.prepare("SELECT 1 FROM thread_session_ids WHERE id = ?");
  const activeShare = db.prepare(`
    SELECT 1
    FROM thread_session_ids link
    WHERE link.id <> ? AND lower(link.session_id) = lower(?)
    LIMIT 1
  `);
  const removeRecord = db.prepare("DELETE FROM thread_pending_cleanup WHERE thread_id = ?");

  const cleanRecord = async ({ thread_id: threadId, session_id: sessionId }: CleanupRow) => {
    if (stopping) return;
    let sessionComplete = false;
    try {
      if (sessionId === null) {
        sessionComplete = sessionLink.get(threadId) === undefined;
      } else if (!lowercaseUuid.test(sessionId)) {
        sessionComplete = true;
      } else {
        sessionComplete =
          activeShare.get(threadId, sessionId) !== undefined
            ? true
            : await removeDirectory(
                appData,
                ["thread-runtime", "copilot", "session-state", sessionId],
                () => stopping,
                remove,
              );
      }
    } catch {
      // The other target still gets its independent attempt.
    }
    if (stopping) return;
    const tempComplete = lowercaseUuid.test(threadId)
      ? await removeDirectory(appData, ["thread-temp", threadId], () => stopping, remove)
      : true;
    if (stopping || !sessionComplete || !tempComplete) return;
    try {
      removeRecord.run(threadId);
    } catch {
      // A later open retries a record that could not be dropped.
    }
  };

  const done = Promise.allSettled(rows.map(cleanRecord)).then(() => {});
  return {
    done,
    stop() {
      stopping = true;
      if (removals.size === 0) return undefined;
      stopped ??= Promise.allSettled([...removals]).then(() => {});
      return stopped;
    },
  };
}
