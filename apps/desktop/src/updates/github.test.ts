// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const fixture = fileURLToPath(new URL("./fixtures/github-app.mjs", import.meta.url));
const run = promisify(execFile);

it.skipIf(process.platform !== "darwin" && process.platform !== "win32")(
  "checks and downloads updates against a fixture GitHub in Electron",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "spi-update-"));
    try {
      // Electron 44's entry point installs the pinned binary on first use.
      const executable: string = createRequire(import.meta.url)("electron");
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "ELECTRON_RUN_AS_NODE"),
      );
      await run(executable, [fixture, "--fixture-directory", directory], {
        env,
        timeout: 240_000,
      });
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  },
  300_000,
);

it("rejects a fixture process that exceeds its deadline", async () => {
  await expect(
    run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeout: 500 }),
  ).rejects.toMatchObject({ killed: true, signal: "SIGTERM" });
});
