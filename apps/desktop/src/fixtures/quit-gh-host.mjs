// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

// The host's side of quit-gh.test.ts: its reads and sign-ins through HostExec, and a thread's gh.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const { host, appData, node, silent, calls, late } = JSON.parse(process.argv.at(-1) ?? "");
const { onGhProcess } = await import(new URL("exec/gh-processes.js", host).href);
const { HostExec } = await import(new URL("exec/host-exec.js", host).href);
const { SetupService } = await import(new URL("setup/service.js", host).href);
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
const services = late.map(({ bin, env }) => {
  const exec = new HostExec({
    appData,
    capturedPath: bin,
    installer: { binDir: async () => undefined },
    env: { ...process.env, ...env },
  });
  return new SetupService({ exec, onError: console.error });
});
process.parentPort.on("message", ({ data }) => {
  while (data === "hang") {}
  for (const service of services) {
    const payload = { tool: "glab", token: "glpat-MadeUpToken0123456789" };
    void service.routes["setup.signin"]({ id: "late", type: "setup.signin", payload }, () => {});
  }
});
process.once("SIGTERM", () => {
  writeFileSync(join(appData, "stopping"), "");
  void Promise.all(services.map((service) => service.stop())).then(() => process.exit(0));
});
