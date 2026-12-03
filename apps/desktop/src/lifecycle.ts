// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT
//
// Copyright (c) 2026 T3 Tools Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

interface QuitEvent {
  preventDefault(): void;
}

interface DesktopApp {
  requestSingleInstanceLock(): boolean;
  quit(): void;
  on(event: "second-instance" | "activate", listener: () => void): unknown;
  on(event: "before-quit", listener: (event: QuitEvent) => void): unknown;
}

interface DesktopWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  hide(): void;
  on(event: "close", listener: (event: QuitEvent) => void): unknown;
  on(event: "query-session-end" | "session-end", listener: () => void): unknown;
}

/** How long quit waits for the window to acknowledge what Today showed before the host stops. */
export const LEAVE_WAIT_MS = 500;

export function createLifecycle(
  app: DesktopApp,
  options: {
    stopHost(): Promise<void>;
    dispose(): void;
    onError(error: unknown): void;
    /** Settles once the window's acknowledgement has reached the host. */
    leave?(): Promise<void>;
    leaveWaitMs?: number;
    schedule?(ms: number, callback: () => void): () => void;
  },
) {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return undefined;
  }
  let window: DesktopWindow | undefined;
  let openRequested = false;
  let quitting = false;
  let stopped = false;
  let shutdown: Promise<void> | undefined;
  const open = () => {
    if (quitting) return;
    if (!window || window.isDestroyed()) {
      openRequested = true;
      return;
    }
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  };
  const leave = async (left: () => Promise<void>) => {
    const bound = wait(
      options.leaveWaitMs ?? LEAVE_WAIT_MS,
      options.schedule ??
        ((ms, callback) => {
          const timer = setTimeout(callback, ms);
          return () => clearTimeout(timer);
        }),
    );
    try {
      await Promise.race([
        // Best effort: an unacknowledged view shows more as new next launch.
        Promise.resolve()
          .then(left)
          .catch((error) => console.warn("Window did not acknowledge before quit", error)),
        bound.elapsed,
      ]);
    } finally {
      bound.cancel();
    }
  };
  const quit = () => {
    quitting = true;
    shutdown ??= Promise.resolve()
      .then(() =>
        options.leave ? leave(options.leave).then(() => options.stopHost()) : options.stopHost(),
      )
      .then(() => {
        options.dispose();
        stopped = true;
        app.quit();
      });
    return shutdown;
  };
  app.on("second-instance", open);
  app.on("activate", open);
  const quitForOs = () => void quit().catch(options.onError);
  app.on("before-quit", (event) => {
    if (stopped) return;
    event.preventDefault();
    quitForOs();
  });
  return {
    open,
    quit,
    setWindow(value: DesktopWindow) {
      window = value;
      window.on("close", (event) => {
        if (quitting) return;
        event.preventDefault();
        value.hide();
      });
      window.on("query-session-end", quitForOs);
      window.on("session-end", quitForOs);
      if (openRequested) {
        openRequested = false;
        open();
      }
    },
  };
}

export const HOST_STOP_GRACE_MS = 2000;
export const HOST_KILL_WAIT_MS = 1000;
/**
 * SQLite's 1546. On Windows, a host that Electron has reported exited can still map the store's
 * `-shm`, and the next opener's truncate of it fails (docs/notes/spicode-rj5b-windows-shm.md).
 * SQLite's unix VFS returns it for any failed truncate, so quit retries it only on Windows.
 */
export const SQLITE_IOERR_TRUNCATE = 1546;
/**
 * How long quit's lease release may take on Windows, its wait for that mapping (23 to 360 ms
 * measured) and SQLite's busy timeout together, before it keeps the leases.
 */
export const LEASE_RELEASE_WAIT_MS = 1000;
export const LEASE_RELEASE_RETRY_MS = 25;
/** SQLite's busy timeout for the release outside Windows, as it was before the `-shm` wait. */
export const LEASE_RELEASE_BUSY_TIMEOUT_MS = 5000;

/** macOS has no `-shm` wait; its busy timeout stays outside quit's budget, as it was. */
export function leaseReleaseWaitMs(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? LEASE_RELEASE_WAIT_MS : 0;
}

/** One per app on Windows: the first release claims it, and a later stop keeps the leases. */
export interface LeaseReleaseWindow {
  claimed: boolean;
}

export interface LeaseReleaseWait {
  platform?: NodeJS.Platform;
  window?: LeaseReleaseWindow;
  waitMs?: number;
  now?(): number;
  delay?(ms: number): Promise<void>;
}

interface StopBound {
  graceMs?: number;
  killWaitMs?: number;
  schedule?(ms: number, callback: () => void): () => void;
  log?(message: string): void;
}

function wait(ms: number, schedule: NonNullable<StopBound["schedule"]>) {
  let cancel = () => {};
  const elapsed = new Promise<"timeout">((resolve) => {
    cancel = schedule(ms, () => resolve("timeout"));
  });
  return { elapsed, cancel };
}

export async function stopWithin(
  stop: () => Promise<void>,
  hardKill: () => void,
  {
    graceMs = HOST_STOP_GRACE_MS,
    killWaitMs = HOST_KILL_WAIT_MS,
    schedule = (ms, callback) => {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
    log = console.warn,
  }: StopBound = {},
): Promise<void> {
  const exited = stop().then(() => "exited" as const);
  const grace = wait(graceMs, schedule);
  try {
    if ((await Promise.race([exited, grace.elapsed])) === "exited") return;
  } finally {
    grace.cancel();
  }
  log(`Host did not stop within ${graceMs} ms; killing it`);
  hardKill();
  const killed = wait(killWaitMs, schedule);
  try {
    if ((await Promise.race([exited, killed.elapsed])) === "exited") return;
  } finally {
    killed.cancel();
  }
  throw new Error(`Host did not exit within ${killWaitMs} ms of a hard kill`);
}

export async function stopHostAndReleaseLeases(
  stop: () => Promise<void>,
  storePath: string | undefined,
  log: (message: string) => void = console.warn,
  {
    platform = process.platform,
    window = { claimed: false },
    waitMs = leaseReleaseWaitMs(platform),
    now = () => performance.now(),
    delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }: LeaseReleaseWait = {},
): Promise<void> {
  await stop();
  if (!storePath || !existsSync(storePath)) return;
  if (platform !== "win32") {
    releaseLeases(storePath, log, LEASE_RELEASE_BUSY_TIMEOUT_MS);
    return;
  }
  if (window.claimed) {
    log("Leases kept: quit's release already had its one wait");
    return;
  }
  window.claimed = true;
  // The single-instance lock still owns this store. Windows can terminate the
  // utility process without running its SIGTERM lease cleanup.
  const deadline = now() + waitMs;
  for (;;) {
    try {
      releaseLeases(storePath, log, Math.max(0, Math.floor(deadline - now())), () => {
        if (now() > deadline)
          throw new Error(
            `Leases kept: the release took the store's lock after its ${waitMs} ms wait`,
          );
      });
      return;
    } catch (error) {
      if ((error as { errcode?: unknown })?.errcode !== SQLITE_IOERR_TRUNCATE) throw error;
      const left = deadline - now();
      if (left <= 0) throw error;
      await delay(Math.min(LEASE_RELEASE_RETRY_MS, left));
      if (now() > deadline) throw error;
    }
  }
}

/**
 * With `locked`, the release takes the write lock first and calls it holding the lock, so a
 * busy timeout that overshoots the wait cannot clear the leases late.
 */
function releaseLeases(
  storePath: string,
  log: (message: string) => void,
  busyMs: number,
  locked?: () => void,
): void {
  const db = new DatabaseSync(storePath);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyMs}; PRAGMA synchronous = FULL`);
    if (locked) {
      db.exec("BEGIN IMMEDIATE");
      locked();
    }
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'leases'").get()) {
      log("Run store has no leases table; nothing to release");
      return;
    }
    db.exec("UPDATE leases SET owner = NULL, expires_at = 0 WHERE owner IS NOT NULL");
    if (db.isTransaction) db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}
