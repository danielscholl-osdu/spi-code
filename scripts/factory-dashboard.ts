#!/usr/bin/env node
// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { modelTracker, report } from "./factory-dashboard/model.ts";
import { readTracker } from "./factory-dashboard/read.ts";
import { serve } from "./factory-dashboard/serve.ts";

const usage = `Usage: node scripts/factory-dashboard.ts [--no-open | --insights]
Serves the factory dashboard on loopback and opens it in the browser, until stopped.
  --no-open    print the address without opening it
  --insights   print the numbers as JSON and exit`;

function open(url: string) {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["explorer.exe", [url]]
        : ["xdg-open", [url]];
  const child = spawn(command as string, args as string[], { stdio: "ignore", detached: true });
  child.once("error", () => console.error("factory-dashboard: could not open a browser"));
  child.unref();
}

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log(usage);
} else if (args.length > 1 || args.some((arg) => arg !== "--no-open" && arg !== "--insights")) {
  console.error(usage);
  process.exitCode = 2;
} else {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const load = async () => modelTracker(await readTracker(here));
  try {
    const model = await load();
    if (args[0] === "--insights") {
      console.log(JSON.stringify(report(model), null, 2));
    } else {
      const server = await serve(model, load);
      const count = Object.keys(model.beads).length;
      console.log(`Factory dashboard: ${count} beads read. Serving until stopped at ${server.url}`);
      if (args[0] !== "--no-open") open(server.url);
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.once(signal, () => server.close().then(() => process.exit(0)));
      }
    }
  } catch (error) {
    console.error(`factory-dashboard: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
