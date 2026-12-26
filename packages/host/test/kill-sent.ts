// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { existsSync, readFileSync } from "node:fs";

/** Kills the fake gh that wrote its pid to `file`. A pid of 0 would kill this process's own group. */
export function killSent(file: string) {
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  if (!/^[1-9]\d*$/u.test(text)) throw new Error(`Not a process id: ${JSON.stringify(text)}`);
  try {
    process.kill(Number(text), "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
  }
}
