// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { lstatSync, unlinkSync } from "node:fs";
import { lstat, unlink } from "node:fs/promises";
import { join } from "node:path";

// The Packages junction leads into the user's real %LOCALAPPDATA%\Packages, and Electron's
// recursive rmSync follows it. It is only ever unlinked, and only while it is a link.

export function windowsPackagesLocal(appDataDir: string): string {
  return join(appDataDir, "copilot", "home", "AppData", "Local");
}

function warn(error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT")
    console.warn("Copilot's Packages link could not be removed.");
}

export async function unlinkWindowsPackages(privateLocal: string): Promise<void> {
  const link = join(privateLocal, "Packages");
  try {
    if ((await lstat(link)).isSymbolicLink()) await unlink(link);
  } catch (error) {
    warn(error);
  }
}

export function clearStaleWindowsPackages(appDataDir: string): void {
  const link = join(windowsPackagesLocal(appDataDir), "Packages");
  try {
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link);
  } catch (error) {
    warn(error);
  }
}
