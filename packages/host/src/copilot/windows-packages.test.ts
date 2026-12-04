// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { realpathSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearStaleWindowsPackages,
  unlinkWindowsPackages,
  windowsPackagesLocal,
} from "./windows-packages.js";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, realpath: vi.fn(actual.realpath), unlink: vi.fn(actual.unlink) };
});

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, realpathSync: vi.fn(actual.realpathSync) };
});

const realpathMock = vi.mocked(realpath);
const realpathSyncMock = vi.mocked(realpathSync);
const unlinkMock = vi.mocked(unlink);

let root: string;
let appDataDir: string;
let link: string;
let target: string;
let canary: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "spicode-windows-packages-"));
  appDataDir = join(root, "thread-runtime");
  link = join(windowsPackagesLocal(appDataDir), "Packages");
  target = join(root, "real-local", "Packages");
  canary = join(target, "app", "canary.txt");
  await mkdir(join(target, "app"), { recursive: true });
  await writeFile(canary, "kept");
  await mkdir(windowsPackagesLocal(appDataDir), { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  realpathMock.mockReset();
  realpathSyncMock.mockReset();
  unlinkMock.mockReset();
  await rm(root, { recursive: true, force: true });
});

const removals = [
  ["unlink on stop", () => unlinkWindowsPackages(appDataDir)],
  ["stale clear on start", async () => clearStaleWindowsPackages(appDataDir)],
] as const;

const isLink = async (path: string) =>
  (await lstat(path).catch(() => undefined))?.isSymbolicLink() === true;

it.each(removals)("%s removes the junction and nothing it leads to", async (_name, remove) => {
  await symlink(target, link, "junction");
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

const linkedParents = [
  ["the app data folder", 0],
  ["copilot", 1],
  ["home", 2],
  ["AppData", 3],
  ["Local", 4],
] as const;

it.each(
  linkedParents.flatMap(([parent, depth]) =>
    removals.map(([name, remove]) => [name, parent, depth, remove] as const),
  ),
)("%s leaves a Packages link alone when %s is a link", async (_name, _parent, depth, remove) => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const parts = ["copilot", "home", "AppData", "Local"];
  const redirected = join(appDataDir, ...parts.slice(0, depth));
  const elsewhere = join(root, "elsewhere");
  const unrelated = join(elsewhere, ...parts.slice(depth), "Packages");
  await mkdir(join(unrelated, ".."), { recursive: true });
  await symlink(target, unrelated, "junction");
  await rm(redirected, { recursive: true });
  await symlink(elsewhere, redirected, "junction");
  await remove().catch(() => {});
  await expect(isLink(unrelated)).resolves.toBe(true);
  await expect(readFile(canary, "utf8")).resolves.toBe("kept");
  await expect(unlinkWindowsPackages(appDataDir)).rejects.toThrow(/Packages link/);
  clearStaleWindowsPackages(appDataDir);
  expect(warning).toHaveBeenCalled();
  await expect(isLink(unrelated)).resolves.toBe(true);
});

it.each(removals)(
  "%s leaves the link alone when Local resolves outside the app data folder",
  async (_name, remove) => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    await symlink(target, link, "junction");
    const privateLocal = windowsPackagesLocal(appDataDir);
    const mounted = join(root, "mounted");
    realpathMock.mockImplementation(async (path) =>
      String(path) === privateLocal ? mounted : fs.promises.realpath(path),
    );
    realpathSyncMock.mockImplementation((path) =>
      String(path) === privateLocal ? mounted : fs.realpathSync(path),
    );
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    await remove().catch(() => {});
    await expect(isLink(link)).resolves.toBe(true);
    await expect(unlinkWindowsPackages(appDataDir)).rejects.toThrow(/Packages link/);
    clearStaleWindowsPackages(appDataDir);
    expect(warning).toHaveBeenCalled();
    await expect(isLink(link)).resolves.toBe(true);
  },
);

it.each(removals)(
  "%s checks the link only after it has checked the folders above it",
  async (_name, remove) => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    await symlink(target, link, "junction");
    let swapped = false;
    const swap = () => {
      if (swapped) return;
      swapped = true;
      fs.unlinkSync(link);
      fs.writeFileSync(link, "a file");
    };
    realpathMock.mockImplementation(async (path) => {
      swap();
      return fs.promises.realpath(path);
    });
    realpathSyncMock.mockImplementation((path) => {
      swap();
      return fs.realpathSync(path);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await remove();
    expect(swapped).toBe(true);
    await expect(readFile(link, "utf8")).resolves.toBe("a file");
  },
);

it("retries a refused unlink and returns once the link is gone", async () => {
  await symlink(target, link, "junction");
  unlinkMock.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EPERM" }));
  await unlinkWindowsPackages(appDataDir);
  expect(unlinkMock).toHaveBeenCalledTimes(2);
  await expect(lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(canary, "utf8")).resolves.toBe("kept");
});

it("rejects when the link outlives every retry, and leaves it as it is", async () => {
  await symlink(target, link, "junction");
  unlinkMock.mockRejectedValue(Object.assign(new Error("busy"), { code: "EPERM" }));
  await expect(unlinkWindowsPackages(appDataDir)).rejects.toThrow(
    "Copilot's Packages link could not be removed.",
  );
  expect(unlinkMock).toHaveBeenCalledTimes(3);
  await expect(isLink(link)).resolves.toBe(true);
  await expect(readFile(canary, "utf8")).resolves.toBe("kept");
});
