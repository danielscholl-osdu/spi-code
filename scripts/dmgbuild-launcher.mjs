#!/usr/bin/env node
// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { downloadBuilderToolset } = require("app-builder-lib/out/util/electronGet");

const releaseName = "dmg-builder@1.2.5";
const checksums = {
  "dmgbuild-bundle-arm64-75c8a6c.tar.gz":
    "793404d0c96687e27d5ee40a668d498c92e36a64d6c2906df511031adb33cbeb",
  "dmgbuild-bundle-x86_64-75c8a6c.tar.gz":
    "1664972f9cc2d6e8fce3b63e42cd30078aff602669c5856939c4519921200433",
};
const ejectBackoffMs = [2_000, 4_000, 8_000, 16_000];

/**
 * @typedef {{status: number | null, error?: Error, stdout?: string, stderr?: string}} CommandResult
 * @typedef {(file: string, args: string[]) => CommandResult} RunCommand
 */

/** @param {CommandResult} result */
function commandOutput(result) {
  return [result.error?.message, result.stdout, result.stderr].filter(Boolean).join("\n").trim();
}

/** @param {CommandResult} result @param {string} command */
function assertSucceeded(result, command) {
  if (result.status === 0) return;
  throw new Error(`${command} failed${commandOutput(result) ? `: ${commandOutput(result)}` : ""}`);
}

/** @param {string} message */
function recordDetach(message) {
  console.error(message);
  const log = process.env.SPI_CODE_DMGBUILD_DETACH_LOG;
  if (log) appendFileSync(log, `${message}\n`);
}

/**
 * @param {string} device
 * @param {{run?: RunCommand, wait?: (ms: number) => Promise<void>, backoffMs?: number[]}} [options]
 */
export async function detachDevice(device, options = {}) {
  if (!/^\/dev\/disk\d+(?:s\d+)?$/u.test(device)) throw new Error(`Unsafe DMG device: ${device}`);
  const run =
    options.run ??
    ((file, args) =>
      spawnSync(file, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }));
  const wait = options.wait ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const backoffMs = options.backoffMs ?? ejectBackoffMs;

  assertSucceeded(run("/bin/sync", []), "sync");
  let lastEject = /** @type {CommandResult} */ ({ status: null });
  for (let attempt = 0; attempt <= backoffMs.length; attempt++) {
    lastEject = run("/usr/sbin/diskutil", ["eject", device]);
    if (lastEject.status === 0) {
      recordDetach(`dmgbuild detach: diskutil eject succeeded for ${device}`);
      return;
    }
    if (attempt < backoffMs.length) {
      recordDetach(
        `dmgbuild detach: diskutil eject refused ${device}; retrying after ${backoffMs[attempt]}ms`,
      );
      await wait(backoffMs[attempt] ?? 0);
    }
  }
  const forced = run("/usr/bin/hdiutil", ["detach", "-force", device]);
  if (forced.status === 0) {
    recordDetach(`dmgbuild detach: forced detach succeeded for ${device}`);
    return;
  }
  throw new Error(
    `Unable to detach ${device}; diskutil eject and hdiutil force detach failed:\n${[
      commandOutput(lastEject),
      commandOutput(forced),
    ]
      .filter(Boolean)
      .join("\n")}`,
  );
}

async function dmgbuildBundle() {
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const filenameWithExt = `dmgbuild-bundle-${arch}-75c8a6c.tar.gz`;
  return downloadBuilderToolset({ releaseName, filenameWithExt, checksums });
}

const pythonPatch = `
import os
import runpy
import subprocess
import sys

from dmgbuild import core

original_hdiutil = core.hdiutil
launcher = os.environ["SPI_CODE_DMGBUILD_LAUNCHER"]

def hdiutil(cmd, *args, **kwargs):
    if cmd == "detach" and len(args) == 1 and args[0].startswith("/dev/"):
        result = subprocess.run(
            [launcher, "--detach-device", args[0]],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        output = result.stdout + result.stderr
        if output:
            print(output, end="", file=sys.stderr)
        return result.returncode, output
    return original_hdiutil(cmd, *args, **kwargs)

core.hdiutil = hdiutil
sys.argv.extend(["--detach-retries", "1"])
runpy.run_module("dmgbuild", run_name="__main__")
`;

/** @param {string[]} args */
async function runDmgbuild(args) {
  const bundle = await dmgbuildBundle();
  const result = spawnSync(join(bundle, "python/bin/python3"), ["-c", pythonPatch, ...args], {
    env: {
      ...process.env,
      PYTHONPATH: join(bundle, "python/lib"),
      SPI_CODE_DMGBUILD_LAUNCHER: fileURLToPath(import.meta.url),
    },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--detach-device") {
    try {
      assert(process.argv[3], "Missing DMG device");
      await detachDevice(process.argv[3]);
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  } else {
    await runDmgbuild(process.argv.slice(2));
  }
}

/** @param {unknown} value @param {string} message @returns {asserts value} */
function assert(value, message) {
  if (!value) throw new Error(message);
}
