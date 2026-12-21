// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openStore } from "./open.js";
import { SHM_MAPPED_ERRCODE, SHM_RELEASE_WAIT_MS, SHM_RETRY_MS } from "./shm.js";
import { createRunStore } from "./store.js";

let directory: string;
let path: string;
const databases: DatabaseSync[] = [];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "spi-open-"));
  path = join(directory, "store.sqlite");
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) if (db.isOpen) db.close();
  rmSync(directory, { recursive: true, force: true });
});

it("returns a migrated connection with every durability pragma set explicitly", () => {
  const execute = DatabaseSync.prototype.exec;
  const initialized = new WeakSet<DatabaseSync>();
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    if (!initialized.has(this)) {
      initialized.add(this);
      execute.call(
        this,
        "PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=OFF; PRAGMA busy_timeout=0",
      );
    }
    execute.call(this, sql);
  });
  const db = openStore(path);
  databases.push(db);
  expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
  expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
  expect(db.prepare("SELECT version FROM schema_version ORDER BY version").all()).toEqual([
    { version: 1 },
    { version: 2 },
    { version: 3 },
    { version: 4 },
    { version: 5 },
    { version: 6 },
    { version: 7 },
    { version: 8 },
    { version: 9 },
    { version: 10 },
    { version: 11 },
    { version: 12 },
  ]);
  const runs = createRunStore(db);
  runs.create({ id: "one", kind: "test", createdAt: "2026-11-12T00:00:00Z" });
  expect(runs.get("one")?.kind).toBe("test");
  expect(runs).not.toHaveProperty("close");
});

it("rejects an inaccessible file rather than returning a store", () => {
  expect(() => openStore(join(directory, "missing", "store.sqlite"))).toThrow(/unable to open/);
});

it("closes a connection that cannot enter WAL instead of returning a weaker store", () => {
  const close = vi.spyOn(DatabaseSync.prototype, "close");
  expect(() => openStore(":memory:")).toThrow("SQLite WAL mode required; received memory");
  expect(close).toHaveBeenCalledOnce();
});

it("preserves the schema error and closes an unsupported store", () => {
  const db = new DatabaseSync(path);
  databases.push(db);
  db.exec(
    "CREATE TABLE schema_version (version INTEGER PRIMARY KEY) STRICT; INSERT INTO schema_version VALUES (99)",
  );
  const close = vi.spyOn(DatabaseSync.prototype, "close");
  expect(() => openStore(path)).toThrow("Unsupported schema version: 99");
  expect(close).toHaveBeenCalledOnce();
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='runs'").get()).toBeUndefined();
});

it("propagates a failed run read rather than claiming an absent record", () => {
  const db = openStore(path);
  databases.push(db);
  const store = createRunStore(db);
  db.close();
  expect(() => store.get("unknown")).toThrow();
});

// The shape node:sqlite threw on the Surface when a killed host still mapped the store's -shm.
function shmMapped() {
  return Object.assign(new Error("disk I/O error"), {
    code: "ERR_SQLITE_ERROR",
    errcode: SHM_MAPPED_ERRCODE,
    errstr: "disk I/O error",
  });
}

function mappedFor(failures: number, at = "PRAGMA journal_mode = WAL") {
  const prepare = DatabaseSync.prototype.prepare;
  let left = failures;
  return vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
    this: DatabaseSync,
    sql,
  ) {
    if (sql === at && left-- > 0) throw shmMapped();
    return prepare.call(this, sql);
  });
}

function syntheticClock(platform: NodeJS.Platform = "win32") {
  let clock = 0;
  const sleep = vi.fn((ms: number) => {
    clock += ms;
  });
  return { platform, now: () => clock, sleep };
}

it("waits for a predecessor's -shm mapping to go before entering WAL", () => {
  mappedFor(3);
  const close = vi.spyOn(DatabaseSync.prototype, "close");
  const clock = syntheticClock();
  const db = openStore(path, clock);
  databases.push(db);
  expect(clock.sleep.mock.calls).toEqual([[SHM_RETRY_MS], [SHM_RETRY_MS], [SHM_RETRY_MS]]);
  expect(close).toHaveBeenCalledTimes(3);
  expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
});

it("gives up with the SQLite error once the mapping outlives the wait", () => {
  mappedFor(Number.POSITIVE_INFINITY);
  const close = vi.spyOn(DatabaseSync.prototype, "close");
  const clock = syntheticClock();
  expect(() => openStore(path, clock)).toThrow(
    expect.objectContaining({ errcode: SHM_MAPPED_ERRCODE }),
  );
  expect(clock.now()).toBe(SHM_RELEASE_WAIT_MS);
  expect(close).toHaveBeenCalledTimes(SHM_RELEASE_WAIT_MS / SHM_RETRY_MS + 1);
});

it("fails the open, once and closed, when the checkpoint after a committed migration hits 1546", () => {
  mappedFor(Number.POSITIVE_INFINITY, "PRAGMA wal_checkpoint(TRUNCATE)");
  const close = vi.spyOn(DatabaseSync.prototype, "close");
  const clock = syntheticClock();
  expect(() => openStore(path, clock)).toThrow(
    expect.objectContaining({ errcode: SHM_MAPPED_ERRCODE }),
  );
  expect(clock.sleep).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("propagates 1546 at once on macOS, where SQLite returns it for any failed truncate", () => {
  mappedFor(1);
  const close = vi.spyOn(DatabaseSync.prototype, "close");
  const clock = syntheticClock("darwin");
  expect(() => openStore(path, clock)).toThrow(
    expect.objectContaining({ errcode: SHM_MAPPED_ERRCODE }),
  );
  expect(clock.sleep).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
