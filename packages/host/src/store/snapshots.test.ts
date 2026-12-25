// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLeaseStore } from "./leases.js";
import { openStore } from "./open.js";
import { createSnapshotStore, SHOWN_RETENTION_MS } from "./snapshots.js";
import { openRunStore } from "./store.js";

let directory: string;
let path: string;
let db: DatabaseSync;
const first = { fleet: "a", owner: "first", fence: 1 };

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "spi-code-snapshots-"));
  path = join(directory, "store.sqlite");
  openRunStore(path).close();
  db = new DatabaseSync(path);
  createLeaseStore(db).acquire("a", "first", 100, 1000);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

it("persists JSON and a global increasing cursor across reopen, deletion and fleets", () => {
  let snapshots = createSnapshotStore(db);
  expect(snapshots.latestSnapshot("a")).toBeUndefined();
  expect(snapshots.writeSnapshot(first, { repos: ["a"] }, { complete: true }, 1001)).toBe(1);
  db.close();
  db = new DatabaseSync(path);
  snapshots = createSnapshotStore(db);
  expect(snapshots.latestSnapshot("a")).toEqual({
    cursor: 1,
    fleet: "a",
    at: 1001,
    facts: { repos: ["a"] },
    envelope: { complete: true },
    fence: 1,
  });
  expect(snapshots.writeSnapshot(first, {}, {}, 1002)).toBe(2);
  createLeaseStore(db).acquire("b", "second", 100, 1000);
  expect(snapshots.writeSnapshot({ fleet: "b", owner: "second", fence: 1 }, {}, {}, 1003)).toBe(3);
  expect(snapshots.snapshotsSince(1).map((row) => row.cursor)).toEqual([2, 3]);
  expect(snapshots.latestSnapshot("a")?.cursor).toBe(2);
  expect(snapshots.snapshotsSince(3)).toEqual([]);
  db.exec("DELETE FROM facts_snapshots");
  db.close();
  db = new DatabaseSync(path);
  expect(createSnapshotStore(db).writeSnapshot(first, {}, {}, 1004)).toBe(4);
});

it("rejects missing, non-owner, expired, superseded and released leases", () => {
  const snapshots = createSnapshotStore(db);
  for (const lease of [
    { ...first, fleet: "missing" },
    { ...first, owner: "other" },
    { ...first, fence: 2 },
  ]) {
    expect(() => snapshots.writeSnapshot(lease, {}, {}, 1001)).toThrow("Stale lease");
  }
  expect(() => snapshots.writeSnapshot(first, {}, {}, 1100)).toThrow("Stale lease");
  const leases = createLeaseStore(db);
  expect(leases.acquire("a", "second", 100, 1100)).toBe(2);
  expect(() => snapshots.writeSnapshot(first, {}, {}, 1101)).toThrow("Stale lease");
  const second = { fleet: "a", owner: "second", fence: 2 };
  expect(snapshots.writeSnapshot(second, {}, {}, 1101)).toBe(1);
  expect(leases.release("a", "second", 2)).toBe(true);
  expect(() => snapshots.writeSnapshot(second, {}, {}, 1102)).toThrow("Stale lease");
});

it.each(["ABORT", "ROLLBACK"])("rolls back both row and allocated cursor on %s", (action) => {
  const snapshots = createSnapshotStore(db);
  expect(snapshots.writeSnapshot(first, {}, {}, 1001)).toBe(1);
  db.exec(`CREATE TRIGGER fail_snapshot AFTER INSERT ON facts_snapshots
    BEGIN SELECT RAISE(${action}, 'injected snapshot failure'); END;`);
  expect(() => snapshots.writeSnapshot(first, {}, {}, 1002)).toThrow("injected snapshot failure");
  expect(db.isTransaction).toBe(false);
  expect(snapshots.snapshotsSince(0).map((row) => row.cursor)).toEqual([1]);
  expect(
    db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'facts_snapshots'").get()?.seq,
  ).toBe(1);
  db.exec("DROP TRIGGER fail_snapshot");
  db.close();
  db = new DatabaseSync(path);
  expect(createSnapshotStore(db).writeSnapshot(first, {}, {}, 1003)).toBe(2);
});

it("rejects invalid JSON, clocks and cursors without advancing the cursor", () => {
  const snapshots = createSnapshotStore(db);
  for (const value of [undefined, () => null, 1n]) {
    expect(() => snapshots.writeSnapshot(first, value, {}, 1001)).toThrow();
    expect(() => snapshots.writeSnapshot(first, {}, value, 1001)).toThrow();
  }
  for (const value of [NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => snapshots.writeSnapshot(first, {}, {}, value)).toThrow(RangeError);
    expect(() => snapshots.writeSnapshot(first, {}, {}, () => value)).toThrow(RangeError);
    expect(db.isTransaction).toBe(false);
    expect(() => snapshots.snapshotsSince(value)).toThrow(RangeError);
  }
  expect(() => snapshots.snapshotsSince(-1)).toThrow(RangeError);
  expect(snapshots.writeSnapshot(first, {}, {}, 1001)).toBe(1);
});

it.each([1050, 1100])(
  "samples the clock after acquiring the writer lock (now: %s)",
  (afterLock) => {
    const snapshots = createSnapshotStore(db);
    let now = 1001;
    const execute = db.exec.bind(db);
    const spy = vi.spyOn(db, "exec").mockImplementation((sql) => {
      execute(sql);
      if (sql === "BEGIN IMMEDIATE") now = afterLock;
    });
    const clock = vi.fn(() => {
      expect(db.isTransaction).toBe(true);
      return now;
    });
    try {
      if (afterLock === 1100) {
        expect(() => snapshots.writeSnapshot(first, {}, {}, clock)).toThrow("Stale lease");
        expect(snapshots.latestSnapshot("a")).toBeUndefined();
      } else {
        expect(snapshots.writeSnapshot(first, {}, {}, clock)).toBe(1);
        expect(snapshots.latestSnapshot("a")?.at).toBe(afterLock);
      }
      expect(clock).toHaveBeenCalledOnce();
      expect(db.isTransaction).toBe(false);
    } finally {
      spy.mockRestore();
    }
  },
);

it("replaces each fleet's one snapshot and keeps the cursor increasing across a reopen", () => {
  let snapshots = createSnapshotStore(db);
  createLeaseStore(db).acquire("b", "second", 100, 1000);
  const b = { fleet: "b", owner: "second", fence: 1 };
  expect(snapshots.writeSnapshot(first, { n: 1 }, {}, 1001)).toBe(1);
  expect(snapshots.writeSnapshot(b, { n: 2 }, {}, 1002)).toBe(2);
  expect(snapshots.writeSnapshot(first, { n: 3 }, {}, 1003)).toBe(3);
  expect(snapshots.writeSnapshot(first, { n: 4 }, {}, 1004)).toBe(4);
  const rows = () => db.prepare("SELECT cursor, fleet FROM facts_snapshots ORDER BY cursor").all();
  expect(rows()).toEqual([
    { cursor: 2, fleet: "b" },
    { cursor: 4, fleet: "a" },
  ]);
  expect(snapshots.latestSnapshot("a")).toMatchObject({ cursor: 4, facts: { n: 4 }, at: 1004 });
  expect(["a", "b", "none"].map(snapshots.latestCursor)).toEqual([4, 2, undefined]);
  db.close();
  db = openStore(path);
  snapshots = createSnapshotStore(db);
  expect(snapshots.writeSnapshot(b, { n: 5 }, {}, 1005)).toBe(5);
  expect(rows()).toEqual([
    { cursor: 4, fleet: "a" },
    { cursor: 5, fleet: "b" },
  ]);
});

it("acknowledges a shown cursor for a day after it was last shown, and each fleet's newest always", () => {
  const snapshots = createSnapshotStore(db);
  const t0 = Date.parse("2026-11-24T08:00:00.000Z");
  const shown = (cursor: number) => ({
    items: [{ id: `item-${cursor}` }],
    observedAt: cursor,
    pullsAt: cursor,
  });
  snapshots.recordShown("a", 1, shown(1), t0);
  snapshots.recordShown("a", 2, shown(2), t0 + 60_000);
  snapshots.recordShown("b", 3, shown(3), t0);
  expect(snapshots.shownAt("a", 1, t0 + SHOWN_RETENTION_MS)).toEqual(shown(1));
  expect(snapshots.shownAt("a", 1, t0 + SHOWN_RETENTION_MS + 1)).toBeUndefined();
  expect(snapshots.shownAt("a", 2, t0 + 7 * SHOWN_RETENTION_MS)).toEqual(shown(2));
  expect(snapshots.shownAt("b", 3, t0 + 7 * SHOWN_RETENTION_MS)).toEqual(shown(3));
  for (const cursor of [0, -1, 1.5, 4, Number.NaN]) {
    expect(snapshots.shownAt("a", cursor, t0)).toBeUndefined();
  }
  expect(snapshots.shownAt("b", 1, t0)).toBeUndefined();

  snapshots.recordShown("a", 1, shown(1), t0 + 120_000);
  expect(snapshots.shownAt("a", 1, t0 + SHOWN_RETENTION_MS + 1)).toEqual(shown(1));
  snapshots.recordShown("a", 4, shown(4), t0 + SHOWN_RETENTION_MS + 120_001);
  const kept = () => db.prepare("SELECT fleet, cursor FROM snapshots_shown ORDER BY cursor").all();
  expect(kept()).toEqual([
    { fleet: "b", cursor: 3 },
    { fleet: "a", cursor: 4 },
  ]);
  for (const at of [Number.NaN, 0.5, Number.MIN_SAFE_INTEGER]) {
    expect(() => snapshots.recordShown("a", 5, shown(5), at)).toThrow(RangeError);
  }
  expect(() => snapshots.recordShown("a", 0, shown(5), t0)).toThrow(RangeError);
  expect(() =>
    snapshots.recordShown("a", 5, { items: [], observedAt: 0.5, pullsAt: null }, t0),
  ).toThrow(RangeError);
  expect(() =>
    snapshots.recordShown("a", 5, { items: undefined, observedAt: null, pullsAt: null }, t0),
  ).toThrow(TypeError);
  expect(db.isTransaction).toBe(false);
  expect(kept()).toHaveLength(2);
});

it("stays under 2 MB after 25 hours of five-minute sweeps that are each shown", () => {
  db.close();
  db = openStore(path);
  db.exec("PRAGMA synchronous = OFF");
  const snapshots = createSnapshotStore(db);
  const start = Date.parse("2026-11-17T00:00:00.000Z");
  const duration = SHOWN_RETENTION_MS + 60 * 60 * 1000;
  const sweep = 5 * 60 * 1000;
  const sweeps = duration / sweep;
  const fence = createLeaseStore(db).acquire("week", "sweeper", 2 * duration, start);
  const lease = { fleet: "week", owner: "sweeper", fence: fence ?? 0 };
  const items = Array.from({ length: 40 }, (_, i) => ({
    id: `item-${i}`,
    ids: [`item-${i}`],
    rung: 2,
    attention: "background",
  }));
  let cursor = 0;
  for (let i = 0; i < sweeps; i++) {
    const now = start + i * sweep;
    const facts = { sweep: i, cache: String(i % 10).repeat(96 * 1024) };
    const envelope = { briefing: String(i % 7).repeat(24 * 1024) };
    cursor = snapshots.writeSnapshot(lease, facts, envelope, now);
    snapshots.recordShown("week", cursor, { items, observedAt: now, pullsAt: now }, now + 1000);
  }
  expect(cursor).toBe(sweeps);
  db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  const bytes = statSync(path).size + statSync(`${path}-wal`).size;
  expect(bytes).toBeLessThan(2 * 1024 * 1024);
  expect(db.prepare("SELECT COUNT(*) AS count FROM facts_snapshots").get()?.count).toBe(1);
  expect(db.prepare("SELECT COUNT(*) AS count FROM snapshots_shown").get()?.count).toBe(
    SHOWN_RETENTION_MS / sweep + 1,
  );
});
