// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import { UpdateFailure } from "./controller.js";

const FILENAME = "update-install-failure.json";

export function installFailureReason(error: unknown): string {
  return error instanceof UpdateFailure ? error.message : "update install failed";
}

export function recordInstallFailure(dataDir: string, version: string, error: unknown): void {
  try {
    const reason = installFailureReason(error);
    writeFileSync(join(dataDir, FILENAME), JSON.stringify({ version, reason }), { mode: 0o600 });
  } catch {
    console.warn("Updates: install failure could not be saved");
  }
}

export function readInstallFailure(
  dataDir: string,
  runningVersion: string,
): { version: string; reason: string } | undefined {
  const path = join(dataDir, FILENAME);
  try {
    const failure: unknown = JSON.parse(readFileSync(path, "utf8"));
    rmSync(path, { force: true });
    if (
      failure &&
      typeof failure === "object" &&
      "version" in failure &&
      typeof failure.version === "string" &&
      semver.valid(failure.version) === failure.version &&
      "reason" in failure &&
      typeof failure.reason === "string" &&
      failure.reason.length <= 256 &&
      semver.valid(runningVersion) &&
      semver.lt(runningVersion, failure.version)
    )
      return { version: failure.version, reason: failure.reason };
  } catch {
    // An unreadable record cannot establish a previous install failure.
  }
}
