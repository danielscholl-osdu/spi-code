// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearStaleWindowsPackages,
  unlinkWindowsPackages,
  windowsPackagesLocal,
} from "./windows-packages.js";

let root: string;
let appDataDir: string;
let link: string;
let canary: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "spicode-windows-packages-"));
  appDataDir = join(root, "thread-runtime");
  link = join(windowsPackagesLocal(appDataDir), "Packages");
  const target = join(root, "real-local", "Packages");
  canary = join(target, "app", "canary.txt");
  await mkdir(join(target, "app"), { recursive: true });
  await writeFile(canary, "kept");
  await mkdir(windowsPackagesLocal(appDataDir), { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const removals = [
  ["unlink on stop", () => unlinkWindowsPackages(windowsPackagesLocal(appDataDir))],
  ["stale clear on start", async () => clearStaleWindowsPackages(appDataDir)],
] as const;

it.each(removals)("%s removes the junction and nothing it leads to", async (_name, remove) => {
  await symlink(join(root, "real-local", "Packages"), link, "junction");
  await remove();
  await expect(lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(canary, "utf8")).resolves.toBe("kept");
});

it.each(removals)("%s leaves a folder in the link's place as it is", async (_name, remove) => {
  await mkdir(join(link, "app"), { recursive: true });
  await writeFile(join(link, "app", "own.txt"), "own");
  await remove();
  await expect(readFile(join(link, "app", "own.txt"), "utf8")).resolves.toBe("own");
});

it.each(removals)("%s does nothing and says nothing without a link", async (_name, remove) => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  await remove();
  await rm(join(appDataDir), { recursive: true });
  await remove();
  expect(warning).not.toHaveBeenCalled();
});
