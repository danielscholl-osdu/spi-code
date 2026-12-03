// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

/**
 * SQLITE_IOERR_TRUNCATE. On Windows the first connection to a WAL store truncates its `-shm`
 * file, and that fails while a host that Electron has already reported exited still maps it.
 * SQLite's unix VFS returns it for any failed truncate, so it is retried only on Windows.
 */
export const SHM_MAPPED_ERRCODE = 1546;
/** How long an opener waits for that mapping to go: 23 to 360 ms measured on Windows. */
export const SHM_RELEASE_WAIT_MS = 2000;
export const SHM_RETRY_MS = 25;

export interface ShmWait {
  platform?: NodeJS.Platform;
  waitMs?: number;
  now?(): number;
  sleep?(ms: number): void;
}

export function shmStillMapped(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "errcode" in error &&
    error.errcode === SHM_MAPPED_ERRCODE
  );
}

const pause = new Int32Array(new SharedArrayBuffer(4));

/** On Windows, runs `open` again while an exited host's `-shm` mapping lingers, for at most `waitMs`. */
export function retryWhileShmMapped<T>(
  open: () => T,
  {
    platform = process.platform,
    waitMs = SHM_RELEASE_WAIT_MS,
    now = () => performance.now(),
    sleep = (ms) => void Atomics.wait(pause, 0, 0, ms),
  }: ShmWait = {},
): T {
  if (platform !== "win32") return open();
  const deadline = now() + waitMs;
  for (;;) {
    try {
      return open();
    } catch (error) {
      const left = deadline - now();
      if (!shmStillMapped(error) || left <= 0) throw error;
      sleep(Math.min(SHM_RETRY_MS, left));
    }
  }
}
