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

type QuitMode = "quit" | "session" | "restart";
/** True after the native updater takes over quitting. */
export type InstallUpdate = (restart: boolean, allowNativeQuit: () => void) => Promise<boolean>;

export function createLifecycle(
  app: DesktopApp,
  options: {
    stopHost(): Promise<void>;
    dispose(): void;
    onError(error: unknown): void;
    confirmQuit?(): Promise<boolean>;
    onQuitStart?(): void;
    prepareInstall?(): InstallUpdate | undefined;
    onInstallError?(error: unknown): void;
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
  let ending: QuitMode | undefined;
  // macOS can cancel shutdown without notifying Electron, which also gives before-quit no reason.
  let sessionEndPending = false;
  let stopped = false;
  let shutdown: Promise<void> | undefined;
  let confirming: Promise<boolean> | undefined;
  const noteAppUse = () => {
    sessionEndPending = false;
  };
  const open = () => {
    if (ending) return;
    noteAppUse();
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
  const allowNativeQuit = () => {
    stopped = true;
  };
  const markSessionEnd = () => {
    if (ending) ending = "session";
    else sessionEndPending = true;
  };
  const quit = (mode: QuitMode, update?: InstallUpdate) => {
    if (mode === "session") ending = "session";
    if (shutdown) return shutdown;
    ending ??= mode;
    sessionEndPending = false;
    const install = ending === "quit" ? options.prepareInstall?.() : update;
    options.onQuitStart?.();
    shutdown = Promise.resolve().then(async () => {
      if (options.leave) await leave(options.leave);
      await options.stopHost();
      options.dispose();
      if (install && window && !window.isDestroyed()) window.hide();
      if (install && ending !== "session") {
        try {
          if (await install(mode === "restart", allowNativeQuit)) return;
        } catch (error) {
          options.onInstallError?.(error);
        }
      }
      stopped = true;
      app.quit();
    });
    return shutdown;
  };
  app.on("second-instance", open);
  app.on("activate", open);
  const requestQuit = (mode: "quit" | "restart", update?: InstallUpdate) => {
    if (!options.confirmQuit || ending) return quit(mode, update);
    confirming ??= options
      .confirmQuit()
      .then((confirmed) => {
        if (confirmed && !ending) {
          const shutdown = quit(mode, update);
          if (mode === "quit") return shutdown.then(() => true);
          void shutdown.catch(options.onError);
        }
        return confirmed;
      })
      .finally(() => {
        confirming = undefined;
      });
    return confirming;
  };
  const quitForSession = () => void quit("session").catch(options.onError);
  app.on("before-quit", (event) => {
    if (stopped) return;
    event.preventDefault();
    void (sessionEndPending ? quit("session") : requestQuit("quit")).catch(options.onError);
  });
  return {
    open,
    quit: () => requestQuit("quit"),
    ending: () => ending,
    markSessionEnd,
    noteAppUse,
    restart(install: InstallUpdate) {
      if (ending) return false;
      if (options.confirmQuit)
        return Promise.resolve(requestQuit("restart", install)).then(
          (confirmed) => confirmed === true,
          (error) => {
            options.onError(error);
            return false;
          },
        );
      void requestQuit("restart", install).catch(options.onError);
      return true;
    },
    setWindow(value: DesktopWindow) {
      window = value;
      window.on("close", (event) => {
        if (ending) return;
        noteAppUse();
        event.preventDefault();
        value.hide();
      });
      window.on("query-session-end", quitForSession);
      window.on("session-end", quitForSession);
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
 * SQLite's 5. On Windows a killed host's lock can outlast the release's busy timeout, so quit
 * retries it there too.
 */
export const SQLITE_BUSY = 5;
/**
 * How long quit's lease release may take on Windows, its wait for that mapping (23 to 360 ms
 * measured) and SQLite's busy timeout together, before it keeps the leases. The part of the kill
 * wait the host did not use is added to it, up to quit's absolute deadline.
 */
export const LEASE_RELEASE_WAIT_MS = 1000;
export const LEASE_RELEASE_RETRY_MS = 25;
/**
 * The most SQLite's busy timeout may be for one attempt of the release on Windows. Windows
 * rounds each of SQLite's short busy sleeps up to its 15.6 ms tick, so a 100 ms timeout took
 * 167 to 190 ms; an attempt keeps this much of the wait in hand and does not wait inside it.
 */
export const LEASE_RELEASE_BUSY_STEP_MS = 100;
/** SQLite's busy timeout for the release outside Windows, as it was before the `-shm` wait. */
export const LEASE_RELEASE_BUSY_TIMEOUT_MS = 5000;

/** macOS has no `-shm` wait; its busy timeout stays outside quit's budget, as it was. */
export function leaseReleaseWaitMs(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? LEASE_RELEASE_WAIT_MS : 0;
}

/** One Windows attempt's busy timeout, with `leftMs` of the release's wait to go. */
export function leaseReleaseBusyMs(leftMs: number): number {
  return Math.max(
    0,
    Math.min(LEASE_RELEASE_BUSY_STEP_MS, Math.floor(leftMs) - LEASE_RELEASE_BUSY_STEP_MS),
  );
}

/** One per app on Windows: the first release claims it, and a later stop keeps the leases. */
export interface LeaseReleaseWindow {
  claimed: boolean;
}

/** The part of the kill wait a Windows host did not use, in ms: 0 when no kill ran or it ran out. */
export interface KillWaitCarry {
  ms: number;
}

export interface LeaseReleaseWait {
  platform?: NodeJS.Platform;
  window?: LeaseReleaseWindow;
  waitMs?: number;
  carry?: KillWaitCarry;
  /** The host tree's budget: the release ends by the stop's start plus this and `waitMs`. */
  budgetMs?: number;
  now?(): number;
  delay?(ms: number): Promise<void>;
}

/** How often Windows reads the host's pid while quit waits for it (docs/notes/spicode-agas-windows-capture.md). */
export const HOST_EXIT_POLL_MS = 25;

interface StopBound {
  graceMs?: number;
  killWaitMs?: number;
  /** Reads whether the host's process has gone, for a platform where its exit can be reported late. */
  gone?(): boolean;
  /** Settles at Electron's report of the host's exit, which ends the wait even once its stop has failed. */
  reported?: Promise<void>;
  carry?: KillWaitCarry;
  pollMs?: number;
  now?(): number;
  schedule?(ms: number, callback: () => void): () => void;
  log?(message: string): void;
}

/**
 * Windows only: Electron can report a killed host's exit seconds after its pid has gone, so quit
 * also reads the pid. EPERM means it still runs under another owner.
 */
export function hostGone(
  pid: number | undefined,
  platform: NodeJS.Platform = process.platform,
  kill: (pid: number, signal: 0) => unknown = process.kill,
): (() => boolean) | undefined {
  if (platform !== "win32" || !pid) return undefined;
  return () => {
    try {
      kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ESRCH";
    }
  };
}

function wait(ms: number, schedule: NonNullable<StopBound["schedule"]>) {
  let cancel = () => {};
  const elapsed = new Promise<"timeout">((resolve) => {
    cancel = schedule(ms, () => resolve("timeout"));
  });
  return { elapsed, cancel };
}

function poll(
  gone: (() => boolean) | undefined,
  ms: number,
  schedule: NonNullable<StopBound["schedule"]>,
) {
  let cancel = () => {};
  const exited = new Promise<"exited">((resolve) => {
    if (!gone) return;
    const tick = () => {
      if (gone()) resolve("exited");
      else cancel = schedule(ms, tick);
    };
    cancel = schedule(ms, tick);
  });
  return { exited, cancel: () => cancel() };
}

export async function stopWithin(
  stop: () => Promise<void>,
  hardKill: () => void,
  {
    graceMs = HOST_STOP_GRACE_MS,
    killWaitMs = HOST_KILL_WAIT_MS,
    gone,
    reported,
    carry,
    pollMs = HOST_EXIT_POLL_MS,
    now = () => performance.now(),
    schedule = (ms, callback) => {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
    log = console.warn,
  }: StopBound = {},
): Promise<void> {
  if (carry) carry.ms = 0;
  // Where the pid is read, a stop that fails (Electron's kill() is false once the process has
  // gone but before its exit is reported) leaves the host's exit to the pid's polls and to
  // Electron's report, after which the pid may belong to another process.
  let failed: { error: unknown } | undefined;
  const exited = stop().then(
    () => "exited" as const,
    (error: unknown) => {
      if (!gone) throw error;
      if (gone()) return "exited" as const;
      failed = { error };
      return (reported ?? new Promise<never>(() => {})).then(() => "exited" as const);
    },
  );
  const grace = wait(graceMs, schedule);
  const graceGone = poll(gone, pollMs, schedule);
  try {
    if ((await Promise.race([exited, graceGone.exited, grace.elapsed])) === "exited") return;
  } finally {
    grace.cancel();
    graceGone.cancel();
  }
  log(`Host did not stop within ${graceMs} ms; killing it`);
  const killedAt = now();
  const keep = () => {
    if (carry) carry.ms = Math.min(killWaitMs, Math.max(0, killWaitMs - (now() - killedAt)));
  };
  try {
    hardKill();
  } catch (error) {
    // ESRCH: the host had gone by the kill, whatever process the next read finds on its pid.
    if (gone && ((error as NodeJS.ErrnoException)?.code === "ESRCH" || gone())) return keep();
    throw error;
  }
  const killed = wait(killWaitMs, schedule);
  const killedGone = poll(gone, pollMs, schedule);
  try {
    if ((await Promise.race([exited, killedGone.exited, killed.elapsed])) === "exited")
      return keep();
  } finally {
    killed.cancel();
    killedGone.cancel();
  }
  if (gone?.()) return keep();
  if (failed) throw failed.error;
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
    carry,
    budgetMs,
    now = () => performance.now(),
    delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }: LeaseReleaseWait = {},
): Promise<void> {
  const stopped = now();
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
  const started = now();
  const deadline = Math.min(
    started + waitMs + (carry?.ms ?? 0),
    budgetMs === undefined ? Number.POSITIVE_INFINITY : stopped + budgetMs + waitMs,
  );
  const windowMs = Math.max(0, Math.round(deadline - started));
  for (;;) {
    try {
      releaseLeases(storePath, log, leaseReleaseBusyMs(deadline - now()), () => {
        if (now() > deadline)
          throw new Error(
            `Leases kept: the release took the store's lock after its ${windowMs} ms wait`,
          );
      });
      return;
    } catch (error) {
      const code = (error as { errcode?: unknown })?.errcode;
      if (code !== SQLITE_IOERR_TRUNCATE && code !== SQLITE_BUSY) throw error;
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
