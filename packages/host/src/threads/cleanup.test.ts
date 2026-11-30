// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CopilotClient } from "@github/copilot-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildClientOptions, resolveRuntimePath } from "../copilot/runtime.js";
import { startThreadCleanup } from "./cleanup.js";

vi.mock("node:fs/promises", { spy: true });

const threadA = "11111111-1111-4111-8111-111111111111";
const threadB = "22222222-2222-4222-8222-222222222222";
const sessionA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sessionB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const runtimePath = (() => {
  try {
    return resolveRuntimePath();
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return undefined;
    throw error;
  }
})();

let root: string;
let db: DatabaseSync;
let cleanups: ReturnType<typeof startThreadCleanup>[];

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.lstat).mockImplementation(actual.lstat);
  vi.mocked(fs.readdir).mockImplementation(actual.readdir);
  vi.mocked(fs.unlink).mockImplementation(actual.unlink);
  vi.mocked(fs.rmdir).mockImplementation(actual.rmdir);
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "spi-thread-cleanup-")));
  db = new DatabaseSync(join(root, "runs.sqlite"));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE thread_engine_journal (
      thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      at INTEGER NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (thread_id, sequence)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE thread_session_ids (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL
    ) STRICT;
    CREATE TABLE thread_pending_cleanup (
      thread_id TEXT PRIMARY KEY,
      session_id TEXT
    ) STRICT
  `);
  cleanups = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups) cleanup.stop();
  await Promise.all(cleanups.map(({ done }) => done));
  db.close();
  await fs.rm(root, { recursive: true, force: true });
});

const sessionPath = (id = sessionA) => join(root, "thread-runtime", "copilot", "session-state", id);
const tempPath = (id = threadA) => join(root, "thread-temp", id);

function queue(threadId: string, sessionId: string | null) {
  db.prepare("INSERT INTO thread_pending_cleanup (thread_id, session_id) VALUES (?, ?)").run(
    threadId,
    sessionId,
  );
}

async function start() {
  const cleanup = startThreadCleanup(db, root);
  cleanups.push(cleanup);
  await cleanup.done;
  return cleanup;
}

function records() {
  return db.prepare("SELECT rowid, thread_id FROM thread_pending_cleanup ORDER BY rowid").all();
}

async function directoryLink(target: string, path: string) {
  await fs.symlink(target, path, process.platform === "win32" ? "junction" : "dir");
}

it("removes real owned directories and unlinks links inside them without following", async () => {
  const outside = join(root, "outside");
  const outsideFile = join(outside, "keep.txt");
  const session = sessionPath();
  const temp = tempPath();
  await Promise.all([
    fs.mkdir(join(session, "files"), { recursive: true }),
    fs.mkdir(join(temp, "files"), { recursive: true }),
    fs.mkdir(outside, { recursive: true }),
  ]);
  await fs.writeFile(outsideFile, "outside");
  await directoryLink(outside, join(temp, "outside"));
  await directoryLink(outside, join(session, "outside"));
  await fs.symlink(join(outside, "missing"), join(temp, "dangling"));
  queue(threadA, sessionA);

  await start();

  expect(existsSync(session)).toBe(false);
  expect(existsSync(temp)).toBe(false);
  expect(await fs.readFile(outsideFile, "utf8")).toBe("outside");
  expect(records()).toEqual([]);
});

it("keeps both targets and the record while the thread still has journal rows", async () => {
  await fs.mkdir(sessionPath(), { recursive: true });
  await fs.mkdir(tempPath(), { recursive: true });
  db.prepare("INSERT INTO thread_engine_journal VALUES (?, 1, 1, '{}')").run(threadA);
  queue(threadA, sessionA);

  await start();

  expect(existsSync(sessionPath())).toBe(true);
  expect(existsSync(tempPath())).toBe(true);
  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
  expect(vi.mocked(fs.lstat).mock.calls).toEqual([]);
});

it("judges NUL-damaged thread and session ids independently without aliasing prefix paths", async () => {
  const damagedThread = `${threadA}\0suffix`;
  const damagedSession = `${sessionB}\0suffix`;
  await fs.mkdir(sessionPath(), { recursive: true });
  await fs.mkdir(tempPath(), { recursive: true });
  await fs.mkdir(sessionPath(sessionB), { recursive: true });
  await fs.mkdir(tempPath(threadB), { recursive: true });
  queue(damagedThread, sessionA);
  queue(threadB, damagedSession);

  await start();

  expect(existsSync(sessionPath())).toBe(false);
  expect(existsSync(tempPath())).toBe(true);
  expect(existsSync(sessionPath(sessionB))).toBe(true);
  expect(existsSync(tempPath(threadB))).toBe(false);
  expect(records()).toEqual([]);
});

it("handles a pending row whose rowid cannot be represented as a JavaScript number", async () => {
  db.prepare(
    "INSERT INTO thread_pending_cleanup (rowid, thread_id, session_id) VALUES (?, ?, NULL)",
  ).run(BigInt("9007199254740992"), threadA);

  await start();

  expect(db.prepare("SELECT thread_id FROM thread_pending_cleanup").all()).toEqual([]);
});

it("keeps pending records when the initial snapshot fails", async () => {
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, null);
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((source) => {
    if (source.includes("FROM thread_pending_cleanup pending"))
      throw new Error("synthetic snapshot failure");
    return prepare(source);
  });

  await expect(start()).resolves.toBeDefined();

  expect(existsSync(tempPath())).toBe(true);
  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
  expect(vi.mocked(fs.lstat).mock.calls).toEqual([]);
});

it.each([
  ["thread", `${threadA}\n`, sessionA],
  ["thread traversal", "../outside", sessionA],
  ["session", threadA, `./${sessionA}`],
  ["uppercase session", threadA, sessionA.toUpperCase()],
  ["session traversal", threadA, "../outside"],
  ["absolute session", threadA, "/etc"],
  ["empty session", threadA, ""],
])(
  "completes an invalid %s id without building its target path",
  async (_kind, threadId, sessionId) => {
    await fs.mkdir(join(root, "thread-temp"), { recursive: true });
    await fs.mkdir(sessionPath(), { recursive: true });
    queue(threadId, sessionId);

    await start();

    expect(records()).toEqual([]);
    const invalidThread = _kind.startsWith("thread");
    const invalidTarget = invalidThread
      ? join(root, "thread-temp", threadId)
      : join(root, "thread-runtime", "copilot", "session-state", sessionId);
    expect(existsSync(sessionPath())).toBe(!invalidThread);
    expect(vi.mocked(fs.lstat).mock.calls.some(([path]) => String(path) === invalidTarget)).toBe(
      false,
    );
  },
);

it("completes missing targets and a null-session record without a link", async () => {
  queue(threadA, sessionA);
  queue(threadB, null);

  await start();

  expect(records()).toEqual([]);
});

it("touches only the two owned targets beneath app data", async () => {
  const kept = [
    join(root, "copilot"),
    join(root, "repos", "service"),
    join(root, "worktrees", "thread"),
    join(root, "thread-temp", "33333333-3333-4333-8333-333333333333"),
    join(
      root,
      "thread-runtime",
      "copilot",
      "session-state",
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    ),
  ];
  await Promise.all(kept.map((path) => fs.mkdir(path, { recursive: true })));
  queue(threadA, null);

  await start();

  expect(kept.every(existsSync)).toBe(true);
  expect(existsSync(tempPath())).toBe(false);
  expect(records()).toEqual([]);
});

it("keeps a null-session record with its own link and still completes temp", async () => {
  db.prepare("INSERT INTO thread_session_ids VALUES (?, ?)").run(threadA, sessionA);
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, null);

  await start();

  expect(existsSync(tempPath())).toBe(false);
  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
});

it("leaves a case-insensitively shared session and ignores the deleted thread's own stale link", async () => {
  await fs.mkdir(sessionPath(), { recursive: true });
  await fs.mkdir(tempPath(), { recursive: true });
  await fs.mkdir(tempPath(threadB), { recursive: true });
  db.prepare("INSERT INTO thread_session_ids VALUES (?, ?)").run(threadA, sessionA);
  queue(threadA, sessionA);
  db.prepare("INSERT INTO thread_session_ids VALUES (?, ?)").run(threadB, sessionA.toUpperCase());

  await start();

  expect(existsSync(sessionPath())).toBe(true);
  expect(existsSync(tempPath())).toBe(false);
  expect(records()).toEqual([]);

  db.prepare("DELETE FROM thread_session_ids").run();
  db.prepare("INSERT INTO thread_session_ids VALUES (?, ?)").run(threadB, sessionA);
  queue(threadB, sessionA);
  await start();
  expect(existsSync(sessionPath())).toBe(false);
  expect(records()).toEqual([]);
});

it("completes target links and non-directories without removing them", async () => {
  const outside = join(root, "outside");
  await fs.mkdir(outside);
  await fs.mkdir(join(sessionPath(), ".."), { recursive: true });
  await directoryLink(outside, sessionPath());
  await fs.mkdir(join(root, "thread-temp"), { recursive: true });
  await fs.writeFile(tempPath(), "not a directory");
  queue(threadA, sessionA);

  await start();

  expect((await fs.lstat(sessionPath())).isSymbolicLink()).toBe(true);
  expect(await fs.readFile(tempPath(), "utf8")).toBe("not a directory");
  expect(records()).toEqual([]);
});

it.each(["link", "file"] as const)(
  "keeps the record when a folder above a target is a %s",
  async (kind) => {
    if (kind === "link") {
      const outside = join(root, "outside");
      await fs.mkdir(outside);
      await directoryLink(outside, join(root, "thread-runtime"));
    } else {
      await fs.writeFile(join(root, "thread-temp"), "not a directory");
    }
    queue(threadA, sessionA);

    await start();

    expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
  },
);

it("continues the other target and later records after an lstat failure", async () => {
  await fs.mkdir(sessionPath(), { recursive: true });
  await fs.mkdir(tempPath(), { recursive: true });
  await fs.mkdir(sessionPath(sessionB), { recursive: true });
  await fs.mkdir(tempPath(threadB), { recursive: true });
  queue(threadA, sessionA);
  queue(threadB, sessionB);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.lstat).mockImplementation(async (path) => {
    if (String(path) === sessionPath())
      throw Object.assign(new Error("synthetic EACCES"), { code: "EACCES" });
    return actual.lstat(path);
  });

  await start();

  expect(existsSync(sessionPath())).toBe(true);
  expect(existsSync(tempPath())).toBe(false);
  expect(existsSync(sessionPath(sessionB))).toBe(false);
  expect(existsSync(tempPath(threadB))).toBe(false);
  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
});

it("keeps a record when lstat of a folder above the target fails", async () => {
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, null);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.lstat).mockImplementation(async (path) => {
    if (String(path) === join(root, "thread-temp"))
      throw Object.assign(new Error("synthetic EACCES"), { code: "EACCES" });
    return actual.lstat(path);
  });

  await start();

  expect(existsSync(tempPath())).toBe(true);
  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
});

it("leaves partial progress after a removal failure and completes the other target and next record", async () => {
  await fs.mkdir(join(tempPath(), "locked"), { recursive: true });
  await fs.writeFile(join(tempPath(), "locked", "keep"), "keep");
  await fs.mkdir(sessionPath(), { recursive: true });
  await fs.mkdir(tempPath(threadB), { recursive: true });
  await fs.mkdir(sessionPath(sessionB), { recursive: true });
  queue(threadA, sessionA);
  queue(threadB, sessionB);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.unlink).mockImplementation(async (path) => {
    if (String(path) === join(tempPath(), "locked", "keep"))
      throw Object.assign(new Error("synthetic EACCES"), { code: "EACCES" });
    return actual.unlink(path);
  });

  await start();

  expect(existsSync(sessionPath())).toBe(false);
  expect(existsSync(join(tempPath(), "locked", "keep"))).toBe(true);
  expect(existsSync(sessionPath(sessionB))).toBe(false);
  expect(existsSync(tempPath(threadB))).toBe(false);
  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
});

it("keeps the record after a directory read fails and still removes its other target", async () => {
  await fs.mkdir(sessionPath(), { recursive: true });
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, sessionA);
  vi.mocked(fs.readdir).mockImplementationOnce(async () => {
    throw Object.assign(new Error("synthetic EIO"), { code: "EIO" });
  });

  await start();

  expect(existsSync(sessionPath())).toBe(true);
  expect(existsSync(tempPath())).toBe(false);
  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "keeps a real non-writable child and continues the other target and record",
  async () => {
    await fs.mkdir(join(tempPath(), "locked"), { recursive: true });
    await fs.writeFile(join(tempPath(), "locked", "keep"), "keep");
    await fs.chmod(join(tempPath(), "locked"), 0o500);
    await fs.mkdir(sessionPath(), { recursive: true });
    await fs.mkdir(tempPath(threadB), { recursive: true });
    queue(threadA, sessionA);
    queue(threadB, null);
    try {
      await start();
      expect(existsSync(join(tempPath(), "locked", "keep"))).toBe(true);
      expect(existsSync(sessionPath())).toBe(false);
      expect(existsSync(tempPath(threadB))).toBe(false);
      expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
    } finally {
      await fs.chmod(join(tempPath(), "locked"), 0o700);
    }
  },
);

it("keeps a record when an entry appears after the directory was read", async () => {
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, null);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.readdir).mockImplementationOnce(async (path, options) => {
    const entries = await actual.readdir(path, options);
    await actual.writeFile(join(tempPath(), "appeared"), "new");
    return entries;
  });

  await start();

  expect(await fs.readFile(join(tempPath(), "appeared"), "utf8")).toBe("new");
  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
});

it("keeps a record when removal reports success but the target is still there", async () => {
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, null);
  vi.mocked(fs.rmdir).mockResolvedValueOnce();

  await start();

  expect(existsSync(tempPath())).toBe(true);
  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
});

it("keeps a record when its pre-removal lstat fails", async () => {
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, null);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let targetLooks = 0;
  vi.mocked(fs.lstat).mockImplementation(async (path) => {
    if (String(path) === tempPath() && ++targetLooks === 2)
      throw Object.assign(new Error("synthetic EIO"), { code: "EIO" });
    return actual.lstat(path);
  });

  await start();

  expect(existsSync(tempPath())).toBe(true);
  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
});

it.each(["link", "file"] as const)(
  "keeps a target changed to a %s after its directory was read",
  async (kind) => {
    const outside = join(root, "outside");
    await fs.mkdir(outside);
    await fs.mkdir(tempPath(), { recursive: true });
    queue(threadA, null);
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(fs.readdir).mockImplementationOnce(async (path, options) => {
      const entries = await actual.readdir(path, options);
      await actual.rmdir(tempPath());
      if (kind === "link")
        await fs.symlink(outside, tempPath(), process.platform === "win32" ? "junction" : "dir");
      else await fs.writeFile(tempPath(), "replacement");
      return entries;
    });

    await start();

    const target = await fs.lstat(tempPath());
    expect(target.isSymbolicLink()).toBe(kind === "link");
    expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
  },
);

it("keeps a record when a child failed and the target vanished before removal", async () => {
  const child = join(tempPath(), "child");
  await fs.mkdir(child, { recursive: true });
  queue(threadA, null);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let targetLooks = 0;
  vi.mocked(fs.lstat).mockImplementation(async (path) => {
    if (String(path) === child) throw Object.assign(new Error("synthetic EIO"), { code: "EIO" });
    if (String(path) === tempPath() && ++targetLooks === 2) {
      await actual.rm(tempPath(), { recursive: true });
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    }
    return actual.lstat(path);
  });

  await start();

  expect(existsSync(tempPath())).toBe(false);
  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
});

it("accepts an entry that vanishes between read and lstat", async () => {
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, null);
  vi.mocked(fs.readdir).mockResolvedValueOnce(["vanished"] as never);

  await start();

  expect(existsSync(tempPath())).toBe(false);
  expect(records()).toEqual([]);
});

it("issues only one filesystem operation at a time across the whole walk", async () => {
  await fs.mkdir(join(sessionPath(), "a", "b"), { recursive: true });
  await fs.mkdir(join(tempPath(), "c"), { recursive: true });
  await fs.mkdir(sessionPath(sessionB), { recursive: true });
  await fs.mkdir(tempPath(threadB), { recursive: true });
  await fs.writeFile(join(sessionPath(), "a", "file"), "x");
  await fs.writeFile(join(tempPath(), "file"), "x");
  queue(threadA, sessionA);
  queue(threadB, sessionB);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let active = 0;
  let maximum = 0;
  const oneAtATime =
    <Args extends unknown[], Result>(operation: (...args: Args) => Promise<Result>) =>
    async (...args: Args) => {
      active++;
      maximum = Math.max(maximum, active);
      try {
        await Promise.resolve();
        return await operation(...args);
      } finally {
        active--;
      }
    };
  vi.mocked(fs.lstat).mockImplementation(oneAtATime(actual.lstat) as never);
  vi.mocked(fs.readdir).mockImplementation(oneAtATime(actual.readdir) as never);
  vi.mocked(fs.unlink).mockImplementation(oneAtATime(actual.unlink));
  vi.mocked(fs.rmdir).mockImplementation(oneAtATime(actual.rmdir));

  await start();

  expect(maximum).toBe(1);
  expect(vi.mocked(fs.rm).mock.calls).toEqual([]);
  expect(records()).toEqual([]);
});

it("stops between every filesystem operation without starting another or dropping another row", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const operations = ["lstat", "readdir", "unlink", "rmdir"] as const;
  const makeTree = async (cutRoot: string) => {
    const cutDb = new DatabaseSync(join(cutRoot, "runs.sqlite"));
    cutDb.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE thread_engine_journal (
        thread_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        at INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (thread_id, sequence)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE thread_session_ids (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL
      ) STRICT;
      CREATE TABLE thread_pending_cleanup (
        thread_id TEXT PRIMARY KEY,
        session_id TEXT
      ) STRICT
    `);
    await actual.mkdir(join(cutRoot, "thread-runtime", "copilot", "session-state", sessionA, "a"), {
      recursive: true,
    });
    await actual.mkdir(join(cutRoot, "thread-temp", threadA, "b"), { recursive: true });
    await actual.writeFile(
      join(cutRoot, "thread-runtime", "copilot", "session-state", sessionA, "a", "x"),
      "x",
    );
    await actual.writeFile(
      join(cutRoot, "thread-runtime", "copilot", "session-state", sessionA, "a", "two"),
      "two",
    );
    await actual.writeFile(join(cutRoot, "thread-temp", threadA, "b", "y"), "y");
    await actual.writeFile(join(cutRoot, "thread-temp", threadA, "b", "two"), "two");
    cutDb.prepare("INSERT INTO thread_pending_cleanup VALUES (?, ?)").run(threadA, sessionA);
    cutDb.prepare("INSERT INTO thread_pending_cleanup VALUES (?, NULL)").run(threadB);
    return cutDb;
  };
  const run = (name: (typeof operations)[number], args: never[]) =>
    (actual[name] as (...input: never[]) => Promise<unknown>)(...args) as never;
  const mockOperations = (
    operation: (name: (typeof operations)[number], args: never[]) => Promise<unknown>,
  ) => {
    vi.mocked(fs.lstat).mockImplementation(((...args: never[]) =>
      operation("lstat", args)) as never);
    vi.mocked(fs.readdir).mockImplementation(((...args: never[]) =>
      operation("readdir", args)) as never);
    vi.mocked(fs.unlink).mockImplementation(((...args: never[]) =>
      operation("unlink", args)) as never);
    vi.mocked(fs.rmdir).mockImplementation(((...args: never[]) =>
      operation("rmdir", args)) as never);
  };

  const countingRoot = await fs.realpath(
    await fs.mkdtemp(join(tmpdir(), "spi-thread-cleanup-cut-count-")),
  );
  const countingDb = await makeTree(countingRoot);
  let total = 0;
  mockOperations(async (name, args) => {
    total++;
    return run(name, args);
  });
  await startThreadCleanup(countingDb, countingRoot).done;
  countingDb.close();
  await actual.rm(countingRoot, { recursive: true, force: true });
  expect(total).toBeGreaterThan(20);

  for (let cut = 0; cut < total; cut++) {
    const cutRoot = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "spi-thread-cleanup-cut-")));
    const cutDb = await makeTree(cutRoot);
    let calls = 0;
    let startedAfterStop = 0;
    let stopped = false;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockOperations(async (name, args) => {
      if (stopped) startedAfterStop++;
      const at = calls++;
      if (at === cut) await gate;
      return run(name, args);
    });
    const cleanup = startThreadCleanup(cutDb, cutRoot);
    await vi.waitFor(() => expect(calls).toBeGreaterThan(cut));
    const before = cutDb.prepare("SELECT count(*) AS count FROM thread_pending_cleanup").get();
    stopped = true;
    expect(cleanup.stop()).toBe(cleanup.done);
    release();
    await cleanup.done;
    expect(startedAfterStop).toBe(0);
    expect(cutDb.prepare("SELECT count(*) AS count FROM thread_pending_cleanup").get()).toEqual(
      before,
    );
    cutDb.close();
    await actual.rm(cutRoot, { recursive: true, force: true });
  }

  let idleStops = 0;
  for (let cut = 0; cut < total; cut++) {
    const cutRoot = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "spi-thread-cleanup-gap-")));
    const cutDb = await makeTree(cutRoot);
    let calls = 0;
    let startedAfterStop = 0;
    let stopped = false;
    let stopResult: Promise<void> | undefined;
    let observedStop = () => {};
    const attemptedStop = new Promise<void>((resolve) => {
      observedStop = resolve;
    });
    let cleanup: ReturnType<typeof startThreadCleanup>;
    let before = 0;
    mockOperations(async (name, args) => {
      if (stopped) startedAfterStop++;
      const at = calls++;
      const pending = run(name, args);
      if (at === cut) {
        let hop = pending.then(
          () => undefined,
          () => undefined,
        );
        for (let depth = 0; depth < cut % 8; depth++) hop = hop.then(() => undefined);
        void hop.then(() => {
          before = (
            cutDb.prepare("SELECT count(*) AS count FROM thread_pending_cleanup").get() as {
              count: number;
            }
          ).count;
          stopResult = cleanup.stop();
          if (stopResult === undefined) {
            stopped = true;
            idleStops++;
          }
          observedStop();
        });
      }
      return pending;
    });
    cleanup = startThreadCleanup(cutDb, cutRoot);
    await cleanup.done;
    await attemptedStop;
    expect(stopResult === undefined || stopResult === cleanup.done).toBe(true);
    expect(startedAfterStop).toBe(0);
    if (stopped) {
      expect(
        (
          cutDb.prepare("SELECT count(*) AS count FROM thread_pending_cleanup").get() as {
            count: number;
          }
        ).count,
      ).toBe(before);
    }
    cutDb.close();
    await actual.rm(cutRoot, { recursive: true, force: true });
  }
  expect(idleStops).toBeGreaterThan(0);
});

it("keeps the exact damaged row when another row has the same valid prefix", async () => {
  queue(threadA, null);
  queue(`${threadA}\0suffix`, null);

  await start();

  expect(records()).toEqual([]);
});

it("keeps a valid-prefix row when a NUL-suffixed row is complete", async () => {
  await fs.mkdir(join(tempPath(), "locked"), { recursive: true });
  await fs.writeFile(join(tempPath(), "locked", "keep"), "keep");
  queue(threadA, null);
  queue(`${threadA}\0suffix`, null);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.unlink).mockImplementation(async (path) => {
    if (String(path) === join(tempPath(), "locked", "keep"))
      throw Object.assign(new Error("synthetic EACCES"), { code: "EACCES" });
    return actual.unlink(path);
  });

  await start();

  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
});

it("does not drop a record replaced during the walk", async () => {
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, null);
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(fs.lstat).mockImplementationOnce(async () => {
    await gate;
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  });
  const cleanup = startThreadCleanup(db, root);
  cleanups.push(cleanup);
  await vi.waitFor(() => expect(vi.mocked(fs.lstat).mock.calls.length).toBeGreaterThan(0));
  const writer = new DatabaseSync(join(root, "runs.sqlite"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare("DELETE FROM thread_pending_cleanup").run();
    writer
      .prepare(
        "INSERT INTO thread_pending_cleanup (rowid, thread_id, session_id) VALUES (1, ?, NULL)",
      )
      .run(threadB);
    writer.exec("COMMIT");
    release();
    await cleanup.done;
  } finally {
    release();
    writer.close();
  }

  expect(records()).toEqual([{ rowid: 1, thread_id: threadB }]);
});

it("keeps the record when its exact delete fails", async () => {
  queue(threadA, null);
  db.exec(`
    CREATE TRIGGER refuse_cleanup BEFORE DELETE ON thread_pending_cleanup
    BEGIN SELECT RAISE(ABORT, 'drop failed'); END
  `);

  await start();

  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
});

it("does not wait for a writer when dropping a record and restores the busy timeout", async () => {
  queue(threadA, null);
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(fs.lstat).mockImplementationOnce(async () => {
    await gate;
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  });
  const cleanup = startThreadCleanup(db, root);
  cleanups.push(cleanup);
  await vi.waitFor(() => expect(vi.mocked(fs.lstat).mock.calls.length).toBeGreaterThan(0));
  const writer = new DatabaseSync(join(root, "runs.sqlite"));
  writer.exec("PRAGMA busy_timeout = 100; BEGIN IMMEDIATE; CREATE TABLE held (value TEXT)");
  try {
    release();
    const started = Date.now();
    await cleanup.done;
    const waited = Date.now() - started;
    expect(waited).toBeLessThan(300);
    expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
    expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
    release();
  }
});

it("starts nothing and drops nothing after an immediate stop", async () => {
  await fs.mkdir(sessionPath(), { recursive: true });
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, sessionA);
  const cleanup = startThreadCleanup(db, root);
  cleanups.push(cleanup);
  cleanup.stop();
  await cleanup.done;

  expect(existsSync(sessionPath())).toBe(true);
  expect(existsSync(tempPath())).toBe(true);
  expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);
  expect(vi.mocked(fs.readdir).mock.calls).toEqual([]);
});

it("finishes the current operation on stop, retains the record and retries the rest next open", async () => {
  await fs.mkdir(sessionPath(), { recursive: true });
  await fs.mkdir(join(tempPath(), "files"), { recursive: true });
  await fs.writeFile(join(tempPath(), "files", "one"), "one");
  queue(threadA, sessionA);
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.unlink).mockImplementationOnce(async (path) => {
    await gate;
    return actual.unlink(path);
  });
  const cleanup = startThreadCleanup(db, root);
  cleanups.push(cleanup);
  await vi.waitFor(() => expect(vi.mocked(fs.unlink).mock.calls.length).toBeGreaterThan(0));
  try {
    cleanup.stop();
    release();
    await cleanup.done;
  } finally {
    release();
  }

  expect(existsSync(sessionPath())).toBe(false);
  expect(existsSync(tempPath())).toBe(true);
  expect(records()).toHaveLength(1);
  await start();
  expect(existsSync(tempPath())).toBe(false);
  expect(records()).toEqual([]);
});

it.skipIf(process.platform === "win32")(
  "retries both targets after the cleanup process is killed between them",
  async () => {
    await fs.mkdir(sessionPath(), { recursive: true });
    await fs.writeFile(join(sessionPath(), "file"), "session");
    await fs.mkdir(tempPath(), { recursive: true });
    await fs.writeFile(join(tempPath(), "file"), "temp");
    queue(threadA, sessionA);
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
          import { createRequire, syncBuiltinESMExports } from "node:module";
          import { join } from "node:path";
          import { DatabaseSync } from "node:sqlite";
          const require = createRequire(import.meta.url);
          const fs = require("node:fs/promises");
          const rmdir = fs.rmdir;
          const [root, cleanupUrl, between] = process.argv.slice(1);
          fs.rmdir = async (...args) => {
            const result = await rmdir(...args);
            if (String(args[0]) === between) {
              process.stdout.write("between\\n");
              setInterval(() => {}, 1000);
              await new Promise(() => {});
            }
            return result;
          };
          syncBuiltinESMExports();
          const db = new DatabaseSync(join(root, "runs.sqlite"));
          const lock = new DatabaseSync(join(root, "runs.sqlite.threads-lock"));
          lock.exec("BEGIN EXCLUSIVE");
          const { startThreadCleanup } = await import(cleanupUrl);
          await startThreadCleanup(db, root).done;
        `,
        root,
        new URL("./cleanup.ts", import.meta.url).href,
        sessionPath(),
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    await vi.waitFor(() => expect(stdout).toContain("between"));
    child.kill("SIGKILL");
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        if (signal === "SIGKILL") resolve();
        else reject(new Error(`cleanup child exited with ${code ?? signal}`));
      });
    });

    const lock = new DatabaseSync(join(root, "runs.sqlite.threads-lock"));
    try {
      lock.exec("BEGIN EXCLUSIVE");
      lock.exec("ROLLBACK");
    } finally {
      lock.close();
    }
    expect(existsSync(sessionPath())).toBe(false);
    expect(existsSync(tempPath())).toBe(true);
    expect(records()).toEqual([{ rowid: 1, thread_id: threadA }]);

    await start();
    expect(existsSync(tempPath())).toBe(false);
    expect(records()).toEqual([]);
  },
);

it.skipIf(runtimePath === undefined)(
  "runs the bundled runtime against the owned synthetic session layout without a token",
  async () => {
    if (!runtimePath) throw new Error("Bundled runtime is unavailable.");
    const runtime = join(root, "thread-runtime");
    const session = join(runtime, "copilot", "session-state", sessionA);
    for (const folder of ["checkpoints", "files", "policies", "research"])
      await fs.mkdir(join(session, folder), { recursive: true });
    await fs.writeFile(join(session, "workspace.yaml"), "id: synthetic-session\n");
    await fs.writeFile(join(session, "events.jsonl"), '{"kind":"synthetic"}\n');
    const options = buildClientOptions({
      appDataDir: runtime,
      capturedPath: "",
      cliPath: runtimePath,
      env: {},
    });
    const client = new CopilotClient(options);
    try {
      expect(options).not.toHaveProperty("gitHubToken");
      await client.start();
      await client.deleteSession(sessionA);
      expect(existsSync(session)).toBe(false);
    } finally {
      await client.stop();
    }
  },
);
