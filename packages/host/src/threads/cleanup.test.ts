// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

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
  vi.clearAllMocks();
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.lstat).mockImplementation(actual.lstat);
  vi.mocked(fs.rm).mockImplementation(actual.rm);
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "spi-thread-cleanup-")));
  db = new DatabaseSync(join(root, "runs.sqlite"));
  db.exec(`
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
  for (const cleanup of cleanups) void cleanup.stop();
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
  return db.prepare("SELECT thread_id FROM thread_pending_cleanup ORDER BY thread_id").all();
}

async function directoryLink(target: string, path: string) {
  await fs.symlink(target, path, process.platform === "win32" ? "junction" : "dir");
}

it("removes real owned directories and unlinks children that point outside", async () => {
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
  queue(threadA, sessionA);

  await start();

  expect(existsSync(session)).toBe(false);
  expect(existsSync(temp)).toBe(false);
  expect(await fs.readFile(outsideFile, "utf8")).toBe("outside");
  expect(records()).toEqual([]);
});

it("completes missing targets and records with no session", async () => {
  queue(threadA, sessionA);
  queue(threadB, null);

  await start();

  expect(records()).toEqual([]);
});

it.each([
  ["thread", "not-a-uuid", sessionA],
  ["session", threadA, "../outside"],
  ["uppercase session", threadB, sessionA.toUpperCase()],
])("completes an invalid %s id without building its path", async (_kind, threadId, sessionId) => {
  const invalidTarget = _kind === "thread" ? tempPath(threadId) : sessionPath(sessionId);
  await fs.mkdir(invalidTarget, { recursive: true });
  if (_kind === "session") await fs.mkdir(sessionPath(), { recursive: true });
  queue(threadId, sessionId);

  await start();

  expect(existsSync(invalidTarget)).toBe(true);
  expect(records()).toEqual([]);
});

it("leaves a target that is a link or not a directory and completes it", async () => {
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
    const outside = join(root, "outside");
    if (kind === "link") {
      await fs.mkdir(outside);
      await directoryLink(outside, join(root, "thread-runtime"));
    } else {
      await fs.writeFile(join(root, "thread-temp"), "not a directory");
    }
    queue(threadA, sessionA);

    await start();

    expect(records()).toEqual([{ thread_id: threadA }]);
  },
);

it("completes a shared session when another live thread links it without regard to case", async () => {
  await fs.mkdir(sessionPath(), { recursive: true });
  db.prepare("INSERT INTO thread_session_ids VALUES (?, ?)").run(threadB, sessionA.toUpperCase());
  queue(threadB, null);
  queue(threadA, sessionA);

  await start();

  expect(existsSync(sessionPath())).toBe(true);
  expect(records()).toEqual([{ thread_id: threadB }]);
});

it("keeps an unlisted null-session state with an existing link", async () => {
  db.prepare("INSERT INTO thread_session_ids VALUES (?, ?)").run(threadA, sessionA);
  queue(threadA, null);
  queue(threadB, null);

  await start();

  expect(records()).toEqual([{ thread_id: threadA }]);
});

it("continues the other target when lstat fails on the target and tries the next record", async () => {
  await fs.mkdir(sessionPath(), { recursive: true });
  await fs.mkdir(tempPath(), { recursive: true });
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
  expect(records()).toEqual([{ thread_id: threadA }]);
});

it("keeps the session target pending after its link read fails and still removes temp", async () => {
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, null);
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (sql.includes("SELECT 1 FROM thread_session_ids")) {
      vi.spyOn(statement, "get").mockImplementationOnce(() => {
        throw new Error("synthetic link read failure");
      });
    }
    return statement;
  });

  await start();

  expect(existsSync(tempPath())).toBe(false);
  expect(records()).toEqual([{ thread_id: threadA }]);
});

it("drops NUL-damaged pending rows without touching prefix targets", async () => {
  await fs.mkdir(sessionPath(), { recursive: true });
  await fs.mkdir(tempPath(), { recursive: true });
  db.prepare("INSERT INTO thread_pending_cleanup VALUES (?, ?)").run(
    `${threadA}\0suffix`,
    `${sessionA}\0suffix`,
  );

  await start();

  expect(existsSync(sessionPath())).toBe(true);
  expect(existsSync(tempPath())).toBe(true);
  expect(vi.mocked(fs.rm).mock.calls).toEqual([]);
  expect(records()).toEqual([]);
});

it("keeps a target after a removal failure while completing the other target", async () => {
  const session = sessionPath();
  const temp = tempPath();
  await fs.mkdir(session, { recursive: true });
  await fs.mkdir(temp, { recursive: true });
  queue(threadA, sessionA);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let failed = false;
  vi.mocked(fs.rm).mockImplementation(async (...args) => {
    if (!failed) {
      failed = true;
      throw Object.assign(new Error("synthetic EIO"), { code: "EIO" });
    }
    return actual.rm(...args);
  });

  await start();

  expect(existsSync(session)).toBe(true);
  expect(existsSync(temp)).toBe(false);
  expect(records()).toEqual([{ thread_id: threadA }]);
});

it("retries a record left after the session target completed before a crash", async () => {
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, sessionA);

  await start();

  expect(existsSync(tempPath())).toBe(false);
  expect(records()).toEqual([]);
});

it("starts no removal after an immediate stop or drops the record", async () => {
  const session = sessionPath();
  const temp = tempPath();
  await fs.mkdir(session, { recursive: true });
  await fs.mkdir(temp, { recursive: true });
  queue(threadA, sessionA);

  const cleanup = startThreadCleanup(db, root);
  cleanups.push(cleanup);
  cleanup.stop();
  await cleanup.done;

  expect(existsSync(session)).toBe(true);
  expect(existsSync(temp)).toBe(true);
  expect(vi.mocked(fs.rm).mock.calls).toEqual([]);
  expect(records()).toEqual([{ thread_id: threadA }]);
});

it("does not remove a target whose ancestor check was in flight when stop began", async () => {
  await fs.mkdir(sessionPath(), { recursive: true });
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, sessionA);
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.lstat).mockImplementationOnce(async (path) => {
    await gate;
    return actual.lstat(path);
  });
  const cleanup = startThreadCleanup(db, root);
  cleanups.push(cleanup);
  await vi.waitFor(() => expect(vi.mocked(fs.lstat).mock.calls.length).toBeGreaterThan(0));
  try {
    cleanup.stop();
    release();
    await cleanup.done;
  } finally {
    release();
  }

  expect(existsSync(sessionPath())).toBe(true);
  expect(existsSync(tempPath())).toBe(true);
  expect(vi.mocked(fs.rm).mock.calls).toEqual([]);
  expect(records()).toEqual([{ thread_id: threadA }]);
});

it("keeps a record when stop begins during its last removal", async () => {
  await fs.mkdir(tempPath(), { recursive: true });
  queue(threadA, null);
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.rm).mockImplementationOnce(async (...args) => {
    await gate;
    return actual.rm(...args);
  });
  const cleanup = startThreadCleanup(db, root);
  cleanups.push(cleanup);
  await vi.waitFor(() => expect(vi.mocked(fs.rm).mock.calls.length).toBeGreaterThan(0));
  try {
    cleanup.stop();
    release();
    await cleanup.done;
  } finally {
    release();
  }

  expect(existsSync(tempPath())).toBe(false);
  expect(records()).toEqual([{ thread_id: threadA }]);
});

it.skipIf(runtimePath === undefined)(
  "removes the synthetic bundled-runtime session layout without a token",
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
