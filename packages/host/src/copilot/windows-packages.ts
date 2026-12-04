// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { lstatSync, realpathSync, type Stats, unlinkSync } from "node:fs";
import { lstat, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// The Packages junction leads into the user's real %LOCALAPPDATA%\Packages, and Electron's
// recursive rmSync follows it. It is only ever unlinked, only while it is a link, and only when
// every folder from the app data folder down to it is a real folder inside that folder.

const privateLocalParts = ["copilot", "home", "AppData", "Local"] as const;
const retryMs = [100, 400] as const;

export function windowsPackagesLocal(appDataDir: string): string {
  return join(appDataDir, ...privateLocalParts);
}

class UnsafePackagesPath extends Error {
  constructor() {
    super("Copilot's Packages link was left alone: a folder above it is a link.");
  }
}

function absent(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
  throw error;
}

function parentChecked(stats: Stats | undefined): boolean {
  if (stats?.isSymbolicLink()) throw new UnsafePackagesPath();
  return stats?.isDirectory() === true;
}

function folders(appDataDir: string): string[] {
  return [
    appDataDir,
    ...privateLocalParts.map((_, at) => join(appDataDir, ...privateLocalParts.slice(0, at + 1))),
  ];
}

async function packagesLink(appDataDir: string): Promise<string | undefined> {
  for (const folder of folders(appDataDir))
    if (!parentChecked(await lstat(folder).catch(absent))) return;
  const privateLocal = windowsPackagesLocal(appDataDir);
  if ((await realpath(privateLocal)) !== join(await realpath(appDataDir), ...privateLocalParts))
    throw new UnsafePackagesPath();
  const link = join(privateLocal, "Packages");
  return (await lstat(link).catch(absent))?.isSymbolicLink() ? link : undefined;
}

function packagesLinkSync(appDataDir: string): string | undefined {
  for (const folder of folders(appDataDir))
    if (!parentChecked(lstatSync(folder, { throwIfNoEntry: false }))) return;
  const privateLocal = windowsPackagesLocal(appDataDir);
  if (realpathSync(privateLocal) !== join(realpathSync(appDataDir), ...privateLocalParts))
    throw new UnsafePackagesPath();
  const link = join(privateLocal, "Packages");
  return lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() ? link : undefined;
}

// Resolves once no link is left, within a bounded retry. A link that outlives it, or one under a
// linked folder, rejects, so the caller keeps its cleanup pending.
export async function unlinkWindowsPackages(appDataDir: string): Promise<void> {
  let failure: unknown;
  for (const wait of [0, ...retryMs]) {
    if (wait) await delay(wait);
    try {
      const link = await packagesLink(appDataDir);
      if (link === undefined) return;
      await unlink(link);
    } catch (error) {
      if (error instanceof UnsafePackagesPath) throw error;
      failure = error;
    }
  }
  if ((await packagesLink(appDataDir)) === undefined) return;
  throw new Error("Copilot's Packages link could not be removed.", { cause: failure });
}

export function clearStaleWindowsPackages(appDataDir: string): void {
  try {
    const link = packagesLinkSync(appDataDir);
    if (link !== undefined) unlinkSync(link);
  } catch (error) {
    console.warn(
      error instanceof UnsafePackagesPath
        ? error.message
        : "Copilot's Packages link could not be removed.",
    );
  }
}
