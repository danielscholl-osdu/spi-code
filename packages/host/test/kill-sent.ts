// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { existsSync, readFileSync } from "node:fs";
import { expect, vi } from "vitest";

/** Kills the fake gh that wrote its pid to `file`. Windows holds the folder it ran in until it is gone. */
export async function killSent(file: string) {
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  // A pid of 0 would kill this process's own group.
  if (!/^[1-9]\d*$/u.test(text)) throw new Error(`Not a process id: ${JSON.stringify(text)}`);
  const pid = Number(text);
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
  }
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow("ESRCH"), { timeout: 15_000 });
}
