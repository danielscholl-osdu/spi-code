// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { resolveRuntimePath } from "./runtime.js";

const require = createRequire(import.meta.url);
const notRead = "not read";

function read<T>(lookup: () => T): T | typeof notRead {
  try {
    return lookup();
  } catch {
    return notRead;
  }
}

function version(value: unknown): string {
  return typeof value === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u.test(value)
    ? value
    : notRead;
}

function probePackage(name: string, entry: string = name) {
  let directory = dirname(require.resolve(entry));
  for (;;) {
    let manifest: { name?: unknown; version?: unknown; copilotRuntime?: { version?: unknown } };
    try {
      manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      manifest = {};
    }
    if (manifest?.name === name) return { directory, manifest };
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Cannot read the ${name} manifest`);
    directory = parent;
  }
}

export function probeReport(
  options: { readonly copilot?: boolean; readonly mxc?: boolean },
  resolvePackage = probePackage,
) {
  const sdk = read(() => resolvePackage("@microsoft/copilot-sdk"));
  const mxc = read(() => resolvePackage("@microsoft/mxc-sdk", "@microsoft/mxc-sdk/v1"));
  const runtimePath = options.copilot ? read(() => realpathSync(resolveRuntimePath())) : undefined;
  const windows = process.platform === "win32";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const ffi = windows ? "mxc_ffi.dll" : "libmxc_ffi.dylib";
  const executor = windows ? "wxc-exec.exe" : "mxc-exec-mac";
  const mxcBinaries = options.mxc && (windows || process.platform === "darwin");
  const mxcBin = mxc === notRead ? undefined : join(mxc.directory, "bin", arch);
  const commit = read(() =>
    execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim(),
  );

  return {
    commit,
    sdk: sdk === notRead ? notRead : version(sdk.manifest.version),
    mxcSdk: mxc === notRead ? notRead : version(mxc.manifest.version),
    copilotRuntime: sdk === notRead ? notRead : version(sdk.manifest.copilotRuntime?.version),
    binaries: {
      ...(runtimePath === undefined ? {} : { copilotRuntime: runtimePath }),
      ...(mxcBinaries
        ? {
            mxcFfi: mxcBin ? read(() => realpathSync(join(mxcBin, ffi))) : notRead,
            mxcExecutor: mxcBin ? read(() => realpathSync(join(mxcBin, executor))) : notRead,
          }
        : {}),
    },
  };
}
