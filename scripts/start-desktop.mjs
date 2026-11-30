// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const NAME = "SPI Code";
const ICON = "spi-code.icns";
const EXECUTABLE = join("Contents", "MacOS", "Electron");
/** Raised when what is written into the copy changes, so an older copy is not reused. */
const REVISION = 2;

/** @param {string} command @param {string[]} args */
const execute = (command, args) => execFileSync(command, args, { stdio: "pipe", timeout: 60_000 });

/**
 * A copy of Electron.app with SPI Code's name and icon, made once per Electron version. It is finished
 * beside its place and moved there whole, so a copy that exists is complete.
 * @param {{ source: string, icon: string, version: string, directory: string, run?: (command: string, args: string[]) => unknown }} options
 * @returns {string} the copy's executable
 */
export function namedElectron({ source, icon, version, directory, run = execute }) {
  const home = join(directory, `${version}-${REVISION}`);
  const executable = join(home, `${NAME}.app`, EXECUTABLE);
  if (existsSync(executable)) return executable;
  mkdirSync(directory, { recursive: true });
  const making = mkdtempSync(join(directory, "making-"));
  try {
    const app = join(making, `${NAME}.app`);
    const plist = join(app, "Contents", "Info.plist");
    run("cp", ["-cR", source, app]);
    run("cp", ["-c", icon, join(app, "Contents", "Resources", ICON)]);
    for (const [key, value] of [
      ["CFBundleName", NAME],
      ["CFBundleDisplayName", NAME],
      ["CFBundleIconFile", ICON],
      ["CFBundleIdentifier", "com.danielscholl.spicode.dev"],
    ])
      run("plutil", ["-replace", String(key), "-string", String(value), plist]);
    run("codesign", ["--force", "--deep", "--sign", "-", "--timestamp=none", app]);
    try {
      renameSync(making, home);
    } catch (error) {
      if (!existsSync(executable)) throw error;
    }
  } finally {
    rmSync(making, { recursive: true, force: true });
  }
  return executable;
}

/** @param {string} electron the installed Electron's executable */
function launchable(electron) {
  const source = resolve(electron, "..", "..", "..");
  if (
    process.platform !== "darwin" ||
    process.env.ELECTRON_OVERRIDE_DIST_PATH ||
    electron !== join(source, EXECUTABLE)
  )
    return electron;
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  try {
    const manifest = createRequire(import.meta.url).resolve("electron/package.json");
    return namedElectron({
      source,
      icon: join(root, "assets", "icons", ICON),
      version: JSON.parse(readFileSync(manifest, "utf8")).version,
      directory: join(root, "build", "electron-dev"),
    });
  } catch (error) {
    console.warn(
      "Could not name the Electron copy; macOS will show Electron's name and icon.",
      error,
    );
    return electron;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { default: electron } = await import("electron");
  const child = spawn(launchable(String(electron)), [".", ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  child.on("close", (code, signal) => {
    if (code === null) console.error(`Electron exited with ${signal}`);
    process.exit(code ?? 1);
  });
  for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM", "SIGUSR2"]))
    process.on(signal, () => {
      if (!child.killed) child.kill(signal);
    });
}
