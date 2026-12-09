// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { UpdateFailure } from "./controller.js";
import { installMacUpdate, installWindowsUpdate } from "./install.js";
import { readInstallFailure, recordInstallFailure } from "./install-failure.js";

const version = "1.2.0";
const bytes = Buffer.from("verified update bytes");
const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

function downloaded() {
  const dir = mkdtempSync(join(tmpdir(), "spi-install-"));
  directories.push(dir);
  const path = join(dir, "staged installer.zip");
  writeFileSync(path, bytes);
  return {
    dir,
    update: { version, path, sha512: createHash("sha512").update(bytes).digest("base64") },
  };
}

function mac() {
  const app = new EventEmitter();
  const native = Object.assign(new EventEmitter(), {
    setFeedURL: vi.fn<(options: Electron.FeedURLOptions) => void>(),
    checkForUpdates: vi.fn(),
    quitAndInstall: vi.fn(() => {
      app.emit("will-quit");
    }),
  });
  const allow = vi.fn();
  function reportReady(name: string, url: string) {
    native.emit("update-downloaded", {}, "", name, new Date(), url);
  }
  async function fetchStaged() {
    await vi.waitFor(() => expect(native.checkForUpdates).toHaveBeenCalledOnce());
    const feed = native.setFeedURL.mock.lastCall?.[0].url;
    if (!feed) throw new Error("Missing Squirrel feed");
    expect(new URL(feed).hostname).toBe("127.0.0.1");
    expect((await fetch(new URL("/", feed))).status).toBe(404);
    const { name, url, size, sha256 } = (await (await fetch(feed)).json()) as {
      name: string;
      url: string;
      size: number;
      sha256: string;
    };
    expect(name).toBe(version);
    expect(size).toBe(bytes.length);
    expect(sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(Buffer.from(await (await fetch(url)).arrayBuffer())).toEqual(bytes);
    return { name, url, feed };
  }
  return { app, native, allow, reportReady, fetchStaged };
}

it.each([false, true])(
  "stages from a fresh macOS feed and waits for its exact readiness (restart %s)",
  async (restart) => {
    const { update } = downloaded();
    const { app, native, allow, reportReady, fetchStaged } = mac();
    const install = installMacUpdate(update, restart, allow, native, app, 5_000);
    const settled = vi.fn();
    void install.then(settled, settled);
    const { name, url, feed } = await fetchStaged();
    reportReady("1.1.0", url);
    reportReady(name, new URL("/other.zip", url).href);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    expect(native.quitAndInstall).not.toHaveBeenCalled();
    reportReady(name, url);
    await expect(install).resolves.toBe(restart);
    expect(native.quitAndInstall).toHaveBeenCalledTimes(Number(restart));
    expect(allow).toHaveBeenCalledTimes(Number(restart));
    await expect(fetch(feed)).rejects.toThrow();
  },
);

it.each([
  ["The application is on a read-only volume", "app is on a read-only volume"],
  ["Code signature did not satisfy designated requirement", "code signature check failed"],
  ["Network error on the local server", "macOS update staging failed"],
])("does not relaunch after a native staging error (%s)", async (message, reason) => {
  const { update } = downloaded();
  const { app, native, allow } = mac();
  native.checkForUpdates.mockImplementation(() => native.emit("error", new Error(message)));
  await expect(installMacUpdate(update, true, allow, native, app)).rejects.toThrow(reason);
  expect(native.quitAndInstall).not.toHaveBeenCalled();
  expect(allow).not.toHaveBeenCalled();
});

it("closes the macOS feed at the deadline and disregards a later native readiness event", async () => {
  const { update } = downloaded();
  const { app, native, allow, reportReady, fetchStaged } = mac();
  const outcome = expect(installMacUpdate(update, true, allow, native, app, 1000)).rejects.toThrow(
    "macOS update staging timed out",
  );
  const { name, url, feed } = await fetchStaged();
  await outcome;
  reportReady(name, url);
  expect(native.quitAndInstall).not.toHaveBeenCalled();
  expect(allow).not.toHaveBeenCalled();
  await expect(fetch(feed)).rejects.toThrow();
});

it("fails if native quit-and-install reports an error after staging", async () => {
  const { update } = downloaded();
  const { app, native, allow, reportReady, fetchStaged } = mac();
  native.quitAndInstall.mockImplementation(() => {
    native.emit("error", new Error("native refused"));
  });
  const outcome = expect(installMacUpdate(update, true, allow, native, app, 5_000)).rejects.toThrow(
    "macOS update could not relaunch",
  );
  const { name, url } = await fetchStaged();
  reportReady(name, url);
  await outcome;
  expect(allow).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "launches the verified per-user Windows installer and waits for spawn (restart %s)",
  async (restart) => {
    const { update } = downloaded();
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const launch = vi.fn(() => child);
    const install = installWindowsUpdate(update, restart, launch as unknown as typeof spawn);
    await vi.waitFor(() =>
      expect(launch).toHaveBeenCalledExactlyOnceWith(
        update.path,
        ["--updated", "/S", ...(restart ? ["--force-run"] : [])],
        { detached: true, stdio: "ignore", windowsHide: true },
      ),
    );
    expect(child.unref).not.toHaveBeenCalled();
    child.emit("spawn");
    await expect(install).resolves.toBe(false);
    expect(child.unref).toHaveBeenCalledOnce();
  },
);

it("rejects a failed Windows spawn without falling back to another installer", async () => {
  const { update } = downloaded();
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
  const launch = vi.fn(() => child);
  const install = expect(
    installWindowsUpdate(update, true, launch as unknown as typeof spawn),
  ).rejects.toThrow("installer could not start");
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  child.emit("error", new Error("spawn ENOENT"));
  await install;
  expect(child.unref).not.toHaveBeenCalled();
});

it("does not stage or execute a cached update whose verified bytes changed", async () => {
  const { update } = downloaded();
  writeFileSync(update.path, Buffer.alloc(bytes.length));
  const { app, native, allow } = mac();
  const launch = vi.fn();
  await expect(installMacUpdate(update, false, allow, native, app)).rejects.toThrow(
    "checksum mismatch",
  );
  await expect(installWindowsUpdate(update, false, launch)).rejects.toThrow("checksum mismatch");
  expect(native.setFeedURL).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});

it.each([
  ["1.1.0", { version, reason: "macOS update staging timed out" }],
  ["1.2.0", undefined],
  ["2.0.0", undefined],
])("reconciles the version of a saved install failure on launch of %s", (running, expected) => {
  const { dir } = downloaded();
  recordInstallFailure(dir, version, new UpdateFailure("macOS update staging timed out"));
  expect(readInstallFailure(dir, running)).toEqual(expected);
  expect(existsSync(join(dir, "update-install-failure.json"))).toBe(false);
});
