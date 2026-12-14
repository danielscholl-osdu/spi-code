// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SMOKE_TIMEOUT_MS, smokeElapsed } from "./smoke-report.js";

export function launchSmoke(
  executable: string,
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): void {
  const directory = mkdtempSync(join(tmpdir(), "spi-code-electron-smoke-"));
  const inherited = Object.fromEntries(
    Object.entries(env).filter(([key]) => key.toUpperCase() !== "ELECTRON_RUN_AS_NODE"),
  );
  // Synthetic begin frames keep Chromium 156 from throttling the hidden macOS smoke window.
  const frameFlags = process.platform === "darwin" ? ["--disable-frame-rate-limit"] : [];
  const launchArgs = [...frameFlags, ...args, "--smoke", `--user-data-dir=${directory}`];
  const launched = performance.now();
  try {
    execFileSync(executable, launchArgs, {
      env: inherited,
      stdio: "inherit",
      timeout: SMOKE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    // The app's report can end mid-line when it exits, so the verdict starts its own line.
    console.log(`\nPackaged smoke passed in ${smokeElapsed(performance.now() - launched)}`);
  } catch (error) {
    console.log(`\nPackaged smoke failed after ${smokeElapsed(performance.now() - launched)}`);
    throw error;
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export function defaultSmokeReportPath(moduleUrl: string = import.meta.url): string {
  return fileURLToPath(new URL("../build/smoke-local/smoke.json", moduleUrl));
}

export function unbundledSmokeArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  moduleUrl: string = import.meta.url,
): string[] {
  const hasFlag = argv.some((arg) => arg === "--smoke-report" || arg.startsWith("--smoke-report="));
  const hasEnv = Object.entries(env).some(
    ([key, value]) => key.toUpperCase() === "SPI_CODE_SMOKE_REPORT" && value !== undefined,
  );
  if (hasFlag || hasEnv) return [".", ...argv];
  return [".", "--smoke-report", defaultSmokeReportPath(moduleUrl), ...argv];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { default: electron } = await import("electron");
  launchSmoke(String(electron), unbundledSmokeArgs(process.argv.slice(2)));
}
