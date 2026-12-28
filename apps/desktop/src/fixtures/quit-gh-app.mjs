// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

// The desktop's side of quit-gh.test.ts: Electron's own host process, messages and reap.
import { once } from "node:events";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { app, utilityProcess } from "electron";
import { stopHostTree } from "../../dist/host-tree.js";

const config = process.argv.at(-1) ?? "";
const { appData, hung, calls, late } = JSON.parse(config);
app.setPath("userData", appData);
app.dock?.hide();

async function quit() {
  const host = utilityProcess.fork(
    fileURLToPath(new URL("./quit-gh-host.mjs", import.meta.url)),
    [config],
    { stdio: "inherit" },
  );
  const reported = new Map();
  host.on("message", (value) => reported.set(`${value.pid}:${value.started}`, value));
  const ready = ({ dir }) => readdirSync(dir).some((file) => file.startsWith("exchanged-"));
  const started = async (tools) => {
    const deadline = Date.now() + 60_000;
    while (!tools.every(ready)) {
      if (Date.now() > deadline || !existsSync(appData))
        throw new Error("A fixture gh did not start.");
      await delay(50);
    }
  };
  await started(calls);
  if (hung) host.postMessage("hang");
  await stopHostTree(
    host.pid,
    async () => {
      if (late.length) host.postMessage("check");
      await started(late);
      const stopping = performance.now();
      const exited = once(host, "exit");
      if (hung) process.kill(host.pid ?? 0, "SIGKILL");
      else host.kill();
      await exited;
      const stopMs = performance.now() - stopping;
      writeFileSync(join(appData, "stopped.json"), JSON.stringify({ stopMs }));
    },
    { reported },
  );
}

// Electron is not ready until this module has loaded, so nothing here may await it at the top.
app
  .whenReady()
  .then(quit)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
