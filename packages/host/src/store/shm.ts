// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

/**
 * SQLITE_IOERR_TRUNCATE. On Windows the first connection to a WAL store truncates its `-shm`
 * file, and that fails while a host that Electron has already reported exited still maps it.
 */
export const SHM_MAPPED_ERRCODE = 1546;
/** How long an opener waits for that mapping to go: 23 to 360 ms measured on Windows. */
export const SHM_RELEASE_WAIT_MS = 2000;
export const SHM_RETRY_MS = 25;

export interface ShmWait {
  waitMs?: number;
  now?(): number;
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

function retryIn(error: unknown, deadline: number, now: () => number): number {
  const left = deadline - now();
  if (!shmStillMapped(error) || left <= 0) throw error;
  return Math.min(SHM_RETRY_MS, left);
}

/** Runs `open` again while an exited host's `-shm` mapping lingers, for at most `waitMs`. */
export function retryWhileShmMapped<T>(
  open: () => T,
  {
    waitMs = SHM_RELEASE_WAIT_MS,
    now = () => performance.now(),
    sleep = (ms) => void Atomics.wait(pause, 0, 0, ms),
  }: ShmWait & { sleep?(ms: number): void } = {},
): T {
  const deadline = now() + waitMs;
  for (;;) {
    try {
      return open();
    } catch (error) {
      sleep(retryIn(error, deadline, now));
    }
  }
}

/** The same wait for a caller that must not block its thread. */
export async function retryWhileShmMappedAsync<T>(
  open: () => T,
  {
    waitMs = SHM_RELEASE_WAIT_MS,
    now = () => performance.now(),
    delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }: ShmWait & { delay?(ms: number): Promise<void> } = {},
): Promise<T> {
  const deadline = now() + waitMs;
  for (;;) {
    try {
      return open();
    } catch (error) {
      await delay(retryIn(error, deadline, now));
    }
  }
}
