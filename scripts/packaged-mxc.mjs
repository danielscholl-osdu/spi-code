// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";

const marker = "spi-code-packaged-mxc";

/** @param {string} resources */
export async function configurePackagedMxc(resources) {
  const host = await import("../packages/host/dist/scopes/packaged-mxc.js");
  host.configurePackagedMxc(resources);
}

/** @param {string} appDataDir */
export async function probePackagedMxc(appDataDir) {
  const { runConfined } = await import("../packages/host/dist/scopes/confined.js");
  const scratch = await mkdtemp(join(await realpath(appDataDir), "mxc-smoke-"));
  try {
    const clone = join(scratch, "clone");
    const worktree = join(scratch, "worktree");
    await Promise.all([mkdir(join(clone, ".git"), { recursive: true }), mkdir(worktree)]);
    const command = { clone, worktree, scratch, readonlyPaths: [], timeoutMs: 4000 };
    if (process.platform === "darwin") {
      return {
        confined: await runConfined({
          ...command,
          binary: "/bin/echo",
          args: [marker],
          env: { HOME: clone, PATH: "/usr/bin:/bin", LC_ALL: "C" },
        }),
      };
    }
    await writeFile(join(clone, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
    const SystemRoot = process.env.SystemRoot ?? String.raw`C:\Windows`;
    const system32 = join(SystemRoot, "System32");
    // The container denies the drive root, which where.exe and cmd's dir touch on any lookup.
    const binary = join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
    const windowsCommand = {
      ...command,
      binary,
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `'${marker}'`],
      env: { SystemRoot, PATH: system32, HOME: clone },
      timeoutMs: 15_000,
    };
    const { resolvePackagedWindowsMxc } = await import(
      "../packages/host/dist/scopes/packaged-mxc.js"
    );
    const { windowsConfinementSwitch } = await import(
      "../packages/host/dist/scopes/windows-confinement.js"
    );
    const binaries = await resolvePackagedWindowsMxc();
    const prior = process.env[windowsConfinementSwitch];
    try {
      delete process.env[windowsConfinementSwitch];
      const off = await runConfined(windowsCommand);
      process.env[windowsConfinementSwitch] = "1";
      const on = await runConfined(windowsCommand);
      return { switch: windowsConfinementSwitch, binaries, off, on };
    } finally {
      if (prior === undefined) delete process.env[windowsConfinementSwitch];
      else process.env[windowsConfinementSwitch] = prior;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** @param {unknown} value */
function object(value) {
  assert(
    value && typeof value === "object" && !Array.isArray(value),
    "Missing packaged MXC evidence",
  );
  return /** @type {Record<string, unknown>} */ (value);
}

/**
 * @param {unknown} value @param {string} resources @param {NodeJS.Platform} platform
 * @param {string} arch @param {boolean} [ci]
 */
export function assertMxcEvidence(
  value,
  resources,
  platform,
  arch,
  ci = process.env.CI === "true",
) {
  const evidence = object(value);
  if (platform === "darwin") {
    assert.deepEqual(
      evidence.confined,
      { ok: true, data: `${marker}\n`, afterExit: "not-known" },
      "The packaged host must run a proven confined command",
    );
    return;
  }
  const binaries = object(evidence.binaries);
  const executor = win32.join(resources, "mxc-sdk", "bin", arch, "wxc-exec.exe");
  const ffi = win32.join(
    resources,
    "app.asar.unpacked",
    "node_modules",
    "@microsoft",
    "mxc-sdk",
    "bin",
    arch,
    "mxc_ffi.dll",
  );
  assert.deepEqual(binaries, { executor, ffi, resolvedExecutor: executor, resolvedFfi: ffi });
  const { error: offError, ...off } = object(evidence.off);
  assert.deepEqual(off, { ok: false, refused: "unsupported-platform", code: null });
  assert(typeof offError === "string" && offError.length > 0, "Missing switch-off reason");
  const { error, ...on } = object(evidence.on);
  if (!ci && on.ok === true) {
    assert.deepEqual(
      on,
      { ok: true, data: `${marker}\r\n`, afterExit: "not-known" },
      "The packaged host must run a proven confined command",
    );
  } else {
    assert.deepEqual(on, { ok: false, refused: "mxc-unavailable", code: null });
    assert(
      typeof error === "string" && /PSEC is not enabled/iu.test(error),
      `Missing MXC PSEC reason: ${JSON.stringify(error)}`,
    );
  }
}
