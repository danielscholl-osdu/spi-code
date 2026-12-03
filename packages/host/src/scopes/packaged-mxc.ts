// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { lstatSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
let packaged: ReturnType<typeof packagedPaths> | undefined;

function packagedPaths(resources: string) {
  const arch = process.arch;
  const bin = join(resources, "mxc-sdk", "bin");
  const ffiDir = join(
    resources,
    "app.asar.unpacked",
    "node_modules",
    "@microsoft",
    "mxc-sdk",
    "bin",
    arch,
  );
  return {
    bin,
    ffiDir,
    executor: join(bin, arch, "wxc-exec.exe"),
    ffi: join(ffiDir, "mxc_ffi.dll"),
  };
}

function setResolverEnvironment(paths?: ReturnType<typeof packagedPaths>): void {
  for (const name of Object.keys(process.env)) {
    if (/^MXC_(?:BIN|FFI)_DIR$/iu.test(name)) delete process.env[name];
  }
  if (paths) {
    process.env.MXC_FFI_DIR = paths.ffiDir;
    if (process.platform === "win32") process.env.MXC_BIN_DIR = paths.bin;
  }
}

export function configurePackagedMxc(resources: string): void {
  setResolverEnvironment();
  packaged = packagedPaths(realpathSync.native(resources));
  setResolverEnvironment(packaged);
}

function checkFile(path: string): void {
  if (!lstatSync(path).isFile() || realpathSync.native(path) !== path)
    throw new Error("MXC's native files are not at their packaged paths.");
}

export async function resolvePackagedWindowsMxc() {
  setResolverEnvironment(packaged);
  if (!packaged) throw new Error("The Windows MXC files require a packaged SPI Code host.");
  const { executor, ffi } = packaged;
  checkFile(executor);
  checkFile(ffi);
  // MXC 1.1.0 exposes the actual resolvers from its installed modules, outside the v1 exports.
  const dist = join(dirname(require.resolve("@microsoft/mxc-sdk/package.json")), "dist");
  const [{ findWxcExecutable }, { findMxcFfiLibrary }] = (await Promise.all([
    import(pathToFileURL(join(dist, "v1", "platform.js")).href),
    import(pathToFileURL(join(dist, "native-library.js")).href),
  ])) as [{ findWxcExecutable(): string | null }, { findMxcFfiLibrary(): string | null }];
  const resolvedExecutor = findWxcExecutable();
  const resolvedFfi = findMxcFfiLibrary();
  return {
    executor,
    ffi,
    resolvedExecutor: resolvedExecutor && realpathSync.native(resolvedExecutor),
    resolvedFfi: resolvedFfi && realpathSync.native(resolvedFfi),
  };
}
