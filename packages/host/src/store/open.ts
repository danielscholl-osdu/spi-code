// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { DatabaseSync } from "node:sqlite";
import { migrate } from "./migrations.js";
import { retryWhileShmMapped, type ShmWait } from "./shm.js";

/**
 * Opens and migrates the shared host connection. The caller closes it after all stores stop. A
 * replacement host waits out its predecessor's `-shm` mapping rather than crash-looping on it;
 * only entering WAL waits, and the migrations run once.
 */
export function openStore(path: string, wait?: ShmWait): DatabaseSync {
  const db = retryWhileShmMapped(() => connect(path), wait);
  try {
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function connect(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON");
    const journalMode = db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
    if (journalMode !== "wal") {
      throw new Error(`SQLite WAL mode required; received ${journalMode}`);
    }
    db.exec("PRAGMA synchronous = FULL");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
