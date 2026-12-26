// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

// The host's side of quit-gh.test.ts: its reads and a sign-in through HostExec, and a thread's gh.
import { spawn } from "node:child_process";

const { hostExec, appData, node, hung, silent, calls } = JSON.parse(process.argv.at(-1) ?? "");
const { onGhProcess } = await import(new URL("gh-processes.js", hostExec).href);
const { HostExec } = await import(new URL("host-exec.js", hostExec).href);
if (!silent) onGhProcess((message) => process.parentPort.postMessage(message));
for (const { role, bin, env } of calls) {
  if (role === "thread") {
    const gh = `require("node:child_process").spawn("gh", ["api", "user"], { stdio: "inherit", env: { ...process.env, ...${JSON.stringify(env)}, PATH: ${JSON.stringify(bin)} } }); setInterval(() => {}, 1000)`;
    spawn(node, ["-e", gh], { stdio: "ignore", windowsHide: true });
    continue;
  }
  const exec = new HostExec({
    appData,
    capturedPath: bin,
    installer: { binDir: async () => undefined },
  });
  void exec.runText("gh", role === "login" ? ["auth", "login"] : ["api", "user"], { env });
}
process.parentPort.on("message", () => {
  while (hung) {}
});
