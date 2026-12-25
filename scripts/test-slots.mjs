// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

// Large local test runs take turns, across every worktree on the machine.

import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { secondsOf } from "./test-shards.mjs";

/** Recorded test seconds from which a run takes a slot; no single file reaches it. */
export const LARGE = 200;
const SLOTS = 2;
// Short of the ten minutes an agent gives a command: past it the run starts anyway.
const WAIT = 3 * 60_000;
const ABANDONED = 60 * 60_000;

// Not TMPDIR outside Windows: harnesses give each agent its own.
const machineDirectory = () =>
  process.platform === "win32"
    ? join(tmpdir(), "spi-code-test-slots")
    : `/tmp/spi-code-test-slots-${process.getuid?.() ?? 0}`;

/** @param {string} path @param {number} pid */
function take(path, pid) {
  try {
    writeFileSync(path, String(pid), { flag: "wx" });
    // Stamped by the clock its age is read with.
    const now = new Date();
    utimesSync(path, now, now);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
    throw error;
  }
}

/** @param {string} path whether its holder has exited, or left it far too long */
function abandoned(path) {
  try {
    const age = Date.now() - statSync(path).mtimeMs;
    const pid = Number(readFileSync(path, "utf8"));
    // Empty while its holder is still writing it.
    if (!pid) return age > 10_000;
    if (age > ABANDONED) return true;
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return code === "ESRCH" || code === "ENOENT";
  }
}

/**
 * Takes a free slot, waiting for one up to `wait` milliseconds.
 * @param {{ directory: string, pid?: number, slots?: number, wait?: number, poll?: number,
 *   log?: (line: string) => void }} options
 * @returns {Promise<() => void>} releases the slot; does nothing when the wait ran out
 */
export async function holdSlot({
  directory,
  pid = process.pid,
  slots = SLOTS,
  wait = WAIT,
  poll = 2_000,
  log = console.warn,
}) {
  mkdirSync(directory, { recursive: true });
  const until = Date.now() + wait;
  let waiting = false;
  for (;;) {
    for (let index = 0; index < slots; index++) {
      const path = join(directory, `slot-${index}`);
      if (abandoned(path)) rmSync(path, { force: true });
      if (!take(path, pid)) continue;
      return () => {
        try {
          if (readFileSync(path, "utf8") === String(pid)) rmSync(path, { force: true });
        } catch {}
      };
    }
    if (Date.now() >= until) {
      log(`test-slots: no slot after ${Math.round(wait / 1000)} s; running anyway`);
      return () => {};
    }
    if (!waiting) {
      log(`test-slots: waiting, ${slots} large test runs are already going on this machine`);
      waiting = true;
    }
    await sleep(poll);
  }
}

/**
 * Holds a slot until this process exits, when the files are a large local run.
 * SPI_TEST_SLOT set to anything skips the queue, and a run that holds a slot sets it so the runs
 * it starts do not wait behind it.
 * @param {string[]} files repository-relative, forward slashes
 * @param {{ watch?: boolean, env?: NodeJS.ProcessEnv, directory?: string }} [options]
 */
export async function takeTurn(
  files,
  { watch = false, env = process.env, directory = machineDirectory() } = {},
) {
  if (env.CI || env.SPI_TEST_SLOT || watch) return;
  if (files.reduce((sum, file) => sum + secondsOf(file), 0) < LARGE) return;
  try {
    const release = await holdSlot({ directory });
    env.SPI_TEST_SLOT = "held";
    process.once("exit", release);
  } catch (error) {
    console.warn(`test-slots: not queueing: ${error instanceof Error ? error.message : error}`);
  }
}
