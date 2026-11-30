// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import * as fs from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const lowercaseUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

type CleanupRow = {
  thread_id: string | null;
  session_id: string | null;
  thread_id_bytes: string;
  session_id_bytes: string | null;
  thread_id_has_nul: number;
  session_id_has_nul: number | null;
  has_journal_rows: number;
  has_session_link: number;
  session_is_shared: number;
};

export interface ThreadCleanup {
  readonly done: Promise<void>;
  stop(): Promise<void> | undefined;
}

type FileOperation = <Result>(operation: () => Promise<Result>) => Promise<Result>;

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

async function lstat(path: string, operation: FileOperation) {
  try {
    return await operation(() => fs.lstat(path));
  } catch (error) {
    return errorCode(error) === "ENOENT" ? undefined : false;
  }
}

async function unlink(path: string, operation: FileOperation): Promise<boolean> {
  try {
    await operation(() => fs.unlink(path));
    return true;
  } catch (error) {
    return errorCode(error) === "ENOENT";
  }
}

async function walkDirectory(
  path: string,
  stopping: () => boolean,
  target: boolean,
  operation: FileOperation,
): Promise<boolean> {
  if (stopping()) return false;
  const beforeRead = await lstat(path, operation);
  if (stopping()) return false;
  if (beforeRead === undefined) return true;
  if (beforeRead === false) return false;
  if (beforeRead.isSymbolicLink() || !beforeRead.isDirectory()) {
    if (target) return true;
    return unlink(path, operation);
  }

  let entries: string[];
  try {
    entries = await operation(() => fs.readdir(path));
  } catch (error) {
    return errorCode(error) === "ENOENT";
  }
  if (stopping()) return false;

  let complete = true;
  for (const name of entries) {
    if (stopping()) return false;
    const child = join(path, name);
    const beforeChild = await lstat(child, operation);
    if (stopping()) return false;
    if (beforeChild === undefined) continue;
    if (beforeChild === false) {
      complete = false;
      continue;
    }
    if (beforeChild.isDirectory() && !beforeChild.isSymbolicLink()) {
      if (!(await walkDirectory(child, stopping, false, operation))) complete = false;
    } else if (!(await unlink(child, operation))) {
      complete = false;
    }
  }
  if (stopping()) return false;

  const beforeRemove = await lstat(path, operation);
  if (stopping()) return false;
  if (beforeRemove === undefined) return complete;
  if (beforeRemove === false) return false;
  if (beforeRemove.isSymbolicLink() || !beforeRemove.isDirectory()) {
    if (target) return false;
    return unlink(path, operation);
  }
  try {
    await operation(() => fs.rmdir(path));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return false;
  }
  if (stopping()) return false;
  const afterRemove = await lstat(path, operation);
  if (stopping()) return false;
  return complete && afterRemove === undefined;
}

async function removeDirectory(
  appData: string,
  parts: readonly string[],
  stopping: () => boolean,
  operation: FileOperation,
): Promise<boolean> {
  const leaf = parts.at(-1);
  if (!leaf) return false;
  let current = appData;
  const base = await lstat(current, operation);
  if (stopping()) return false;
  if (base === undefined) return true;
  if (base === false || base.isSymbolicLink() || !base.isDirectory()) return false;

  for (const part of parts.slice(0, -1)) {
    if (stopping()) return false;
    current = join(current, part);
    const parent = await lstat(current, operation);
    if (stopping()) return false;
    if (parent === undefined) return true;
    if (parent === false || parent.isSymbolicLink() || !parent.isDirectory()) return false;
  }
  return walkDirectory(join(current, leaf), stopping, true, operation);
}

export function startThreadCleanup(db: DatabaseSync, appData: string): ThreadCleanup {
  let stopping = false;
  let activeOperations = 0;
  const fileOperation: FileOperation = (operation) => {
    activeOperations++;
    let pending: ReturnType<typeof operation>;
    try {
      pending = operation();
    } catch (error) {
      activeOperations--;
      throw error;
    }
    void pending.then(
      () => activeOperations--,
      () => activeOperations--,
    );
    return pending;
  };
  let snapshot: {
    rows: CleanupRow[];
    busyTimeout: ReturnType<DatabaseSync["prepare"]>;
    removeRecord: ReturnType<DatabaseSync["prepare"]>;
  };
  try {
    snapshot = {
      rows: db
        .prepare(`
          SELECT
            CASE
              WHEN instr(CAST(pending.thread_id AS BLOB), x'00') = 0 THEN pending.thread_id
            END AS thread_id,
            CASE
              WHEN instr(CAST(pending.session_id AS BLOB), x'00') = 0 THEN pending.session_id
            END AS session_id,
            hex(CAST(pending.thread_id AS BLOB)) AS thread_id_bytes,
            hex(CAST(pending.session_id AS BLOB)) AS session_id_bytes,
            instr(CAST(pending.thread_id AS BLOB), x'00') AS thread_id_has_nul,
            instr(CAST(pending.session_id AS BLOB), x'00') AS session_id_has_nul,
            EXISTS (
              SELECT 1 FROM thread_engine_journal journal
              WHERE journal.thread_id = pending.thread_id
            ) AS has_journal_rows,
            EXISTS (
              SELECT 1 FROM thread_session_ids link
              WHERE link.id = pending.thread_id
            ) AS has_session_link,
            EXISTS (
              SELECT 1 FROM thread_session_ids link
              WHERE link.id <> pending.thread_id
                AND lower(link.session_id) = lower(pending.session_id)
            ) AS session_is_shared
          FROM thread_pending_cleanup pending
          ORDER BY pending.rowid
        `)
        .all() as CleanupRow[],
      busyTimeout: db.prepare("PRAGMA busy_timeout"),
      removeRecord: db.prepare(`
        DELETE FROM thread_pending_cleanup
        WHERE hex(CAST(thread_id AS BLOB)) = ?
          AND (
            (? IS NULL AND session_id IS NULL)
            OR hex(CAST(session_id AS BLOB)) = ?
          )
      `),
    };
  } catch {
    return {
      done: Promise.resolve(),
      stop: () => undefined,
    };
  }

  function dropRecord(row: CleanupRow): boolean {
    let previous: number | undefined;
    try {
      previous = (snapshot.busyTimeout.get() as { timeout: number } | undefined)?.timeout;
      if (previous === undefined) return false;
      db.exec("PRAGMA busy_timeout = 0");
      try {
        return (
          snapshot.removeRecord.run(row.thread_id_bytes, row.session_id_bytes, row.session_id_bytes)
            .changes === 1
        );
      } finally {
        db.exec(`PRAGMA busy_timeout = ${Math.trunc(previous)}`);
      }
    } catch {
      return false;
    }
  }

  async function cleanRow(row: CleanupRow): Promise<void> {
    if (stopping || row.has_journal_rows) return;

    let sessionComplete: boolean;
    if (row.session_id === null && !row.session_id_has_nul) {
      sessionComplete = !row.has_session_link;
    } else if (row.session_id_has_nul || !row.session_id || !lowercaseUuid.test(row.session_id)) {
      sessionComplete = true;
    } else if (row.session_is_shared) {
      sessionComplete = true;
    } else {
      sessionComplete = await removeDirectory(
        appData,
        ["thread-runtime", "copilot", "session-state", row.session_id],
        () => stopping,
        fileOperation,
      );
    }
    if (stopping) return;

    const tempComplete =
      row.thread_id_has_nul || !row.thread_id || !lowercaseUuid.test(row.thread_id)
        ? true
        : await removeDirectory(
            appData,
            ["thread-temp", row.thread_id],
            () => stopping,
            fileOperation,
          );
    if (stopping || !sessionComplete || !tempComplete) return;
    dropRecord(row);
  }

  const done = (async () => {
    await Promise.resolve();
    for (const row of snapshot.rows) {
      if (stopping) return;
      try {
        await cleanRow(row);
      } catch {
        // One pending record cannot make the next record unavailable for retry.
      }
    }
  })();

  return {
    done,
    stop() {
      stopping = true;
      return activeOperations > 0 ? done : undefined;
    },
  };
}
