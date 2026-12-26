// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { sendThenStop } from "./send-then-stop.js";

it("stops a reply once it streams, and returns both answers", async () => {
  const calls: string[] = [];
  let reads = 0;
  await expect(
    sendThenStop({
      send: async () => calls.push("send"),
      streaming: () => ++reads > 2,
      stop: async () => calls.push("stop"),
      timeoutMs: 10_000,
    }),
  ).resolves.toEqual({ sent: 1, stopped: 2 });
  expect(calls).toEqual(["send", "stop"]);
});

it("reports a send that fails before anything streams, in a process that ends on unhandled rejections", () => {
  const script = `import { sendThenStop } from ${JSON.stringify(new URL("send-then-stop.ts", import.meta.url).href)};
await sendThenStop({
  send: () => Promise.reject(new Error("thread.send timed out")),
  streaming: () => false,
  stop: async () => console.log("stopped"),
  timeoutMs: 50,
}).catch((error) => console.log("failed: " + error.message));`;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    stdio: "pipe",
  });
  expect(output.trim().split(/\r?\n/)).toEqual(["stopped", "failed: thread.send timed out"]);
});
