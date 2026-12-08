// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { it } from "vitest";

const root = dirname(createRequire(import.meta.url).resolve("electron/package.json"));
const fixture = fileURLToPath(new URL("./fixtures/github-app.mjs", import.meta.url));

it.skipIf(process.platform !== "darwin" && process.platform !== "win32").each([
  ["1", "refuses another check while a download runs"],
  ["2", "keeps a verified download through an unreadable feed"],
  ["3", "withdraws a prior download when there is no newer release"],
  ["4", "holds a verified copy of the same version without transitions"],
  ["5", "bounds stalled requests and declines proxy login"],
  ["6", "cancels checks and downloads during quit without publishing"],
  ["7", "reports an already verified disk copy without downloading"],
  ["8", "reports an update withheld by minimum version or rollout"],
  ["9", "reports no release read for an empty or blocked feed"],
  ["10", "requires a direct latest 404 and a complete prerelease-only Atom feed"],
  ["11", "reports a replacement download and drops the old offer on failure"],
  ["12", "requires SHA-512 and leaves Squirrel.Mac untouched"],
  ["13", "checks disabled reasons in order without contacting the feed"],
  ["14", "allows normal upgrades only without notification or quit installation"],
  ["15", "uses the updater session for the real github.com provider paths"],
  ["overlap", "coalesces in-flight checks and retries on the four-hour timer"],
  ["metadata", "rejects missing, malformed or checksum-less metadata"],
])("row %s %s", async (row) => {
  const directory = await mkdtemp(join(tmpdir(), "spi-update-"));
  try {
    const executable = join(root, "dist", await readFile(join(root, "path.txt"), "utf8"));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "ELECTRON_RUN_AS_NODE"),
    );
    await promisify(execFile)(executable, [fixture, "--fixture-row", row, directory], {
      env,
      timeout: 20_000,
    });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
