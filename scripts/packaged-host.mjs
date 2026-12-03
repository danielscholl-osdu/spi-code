// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CopilotClient } from "@microsoft/copilot-sdk";
import { assertNoProcessListeners } from "../apps/desktop/dist/smoke-listeners.js";
import { publishRuntimeProbe } from "../apps/desktop/dist/smoke-runtime-report.js";
import { buildClientOptions, resolveRuntimePath } from "../packages/host/dist/copilot/runtime.js";
import {
  sandboxHostSupport,
  sandboxToolList,
  sandboxUnavailable,
  windowsSandboxHostRefusal,
} from "../packages/host/dist/copilot/sandbox.js";
import { windowsConfinementSwitch } from "../packages/host/dist/scopes/windows-confinement.js";
import { configurePackagedMxc, probePackagedMxc } from "./packaged-mxc.mjs";

await configurePackagedMxc(fileURLToPath(new URL("../../", import.meta.url)));

/**
 * @param {CopilotClient} client
 * @param {unknown} failure
 */
async function stopProbe(client, failure) {
  const errors = await client.stop();
  if (failure || errors.length)
    throw new AggregateError(
      failure ? [failure, ...errors] : errors,
      "Packaged runtime probe failed",
    );
}

/**
 * @param {CopilotClient} client
 * @param {string} runtimePath
 * @param {string} appData
 */
async function probeWindowsThread(client, runtimePath, appData) {
  const binaryFolder = dirname(dirname(dirname(runtimePath)));
  await access(join(binaryFolder, "ripgrep", "bin", "win32-x64", "rg.exe"));
  const original = process.env[windowsConfinementSwitch];
  const custom = ["spi_brief"];
  const workspace = { clonePath: join(appData, "clone"), tempPath: join(appData, "thread-temp") };
  try {
    delete process.env[windowsConfinementSwitch];
    const switchedOff = await windowsSandboxHostRefusal(client, "", process.platform);
    assert.equal(switchedOff?.reason, "unsupported-platform");
    process.env[windowsConfinementSwitch] = "1";
    const support = await sandboxHostSupport(client, 3000);
    assert(
      support &&
        typeof support === "object" &&
        "supported" in support &&
        typeof support.supported === "boolean",
    );
    const switchedOn =
      (await windowsSandboxHostRefusal(client, "", process.platform)) ??
      sandboxUnavailable("preflight-not-run");
    if (process.env.CI || support.supported === false) {
      assert.equal(support.supported, false);
      assert.equal(switchedOn.reason, "unsupported-windows-host");
      assert(
        "detail" in switchedOn &&
          typeof switchedOn.detail === "string" &&
          switchedOn.detail.trim() &&
          !switchedOn.detail.startsWith("Sandbox capability unavailable:"),
      );
    }
    const tools = sandboxToolList(custom, switchedOn, workspace);
    assert.deepEqual(tools, ["custom:spi_brief"]);
    return {
      switch: windowsConfinementSwitch,
      switchedOn: {
        supported: support.supported,
        state: switchedOn,
        tools,
        listing: "listing" in switchedOn ? switchedOn.listing : "not-read",
      },
      switchedOff: { state: switchedOff, tools: sandboxToolList(custom, switchedOff, workspace) },
    };
  } finally {
    if (original === undefined) delete process.env[windowsConfinementSwitch];
    else process.env[windowsConfinementSwitch] = original;
  }
}

if (process.argv.includes("--stub-model") && process.argv[3] === "write") {
  const storePath = process.argv[2];
  assert(storePath, "Packaged host requires a store path");
  const reportPath =
    process.env.SPI_CODE_RUNTIME_REPORT || join(dirname(storePath), "runtime-report.json");
  const runtimePath = resolveRuntimePath();
  assert(/[/\\]app\.asar\.unpacked[/\\]/.test(runtimePath), "Runtime must be outside app.asar");
  const client = new CopilotClient(
    buildClientOptions({
      appDataDir: dirname(storePath),
      capturedPath: process.env.PATH || (process.platform === "win32" ? "" : "/usr/bin:/bin"),
      cliPath: runtimePath,
    }),
  );
  // Stays under the desktop's 10s wait for host.hello so a slow start reports this error.
  const timeout = setTimeout(() => {
    console.error("Packaged runtime handshake timed out");
    process.exit(1);
  }, 8000);
  let handshake;
  try {
    const started = performance.now();
    await client.start();
    const ping = await client.ping("spi-code-packaged-smoke");
    const status = await client.getStatus();
    assert.equal(ping.message, "pong: spi-code-packaged-smoke");
    assert(Number.isSafeInteger(status.protocolVersion) && status.protocolVersion > 0);
    handshake = {
      hostPid: process.pid,
      nodeVersion: process.versions.node,
      runtimePath,
      transport: "stdio",
      handshakeMs: performance.now() - started,
      ping,
      status,
    };
  } catch (error) {
    await stopProbe(client, error);
  } finally {
    clearTimeout(timeout);
  }
  assert(handshake, "Packaged runtime produced no evidence");
  // Scanned after host.hello is sent; the desktop waits for this report, pass or fail, before
  // killing the host, and the replacement host never writes it.
  publishRuntimeProbe(reportPath, handshake, async () => {
    let listenerCheck;
    let failure;
    let windowsThreadSandbox;
    try {
      listenerCheck = await assertNoProcessListeners(process.ppid, process.pid, { runtimePath });
      if (process.platform === "win32")
        windowsThreadSandbox = await probeWindowsThread(client, runtimePath, dirname(storePath));
    } catch (error) {
      failure = error;
    }
    await stopProbe(client, failure);
    return {
      listenerCheck,
      mxc: await probePackagedMxc(dirname(storePath)),
      ...(windowsThreadSandbox ? { windowsThreadSandbox } : {}),
    };
  }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

await import("../packages/host/dist/main.js");
