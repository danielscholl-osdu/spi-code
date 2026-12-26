// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";

const windows = process.platform === "win32";
const slashes = (path: string) => path.replaceAll("\\", "/");

// Never the real gh: Node under gh's name, which runs this before it looks at its arguments.
const REFRESH = `
const fs = require("node:fs");
const dir = process.env.GH_FIXTURE;
if (dir) {
  fs.writeFileSync(dir + "/exchanged-" + process.pid, "");
  const end = Date.now() + 90000;
  while (!fs.existsSync(dir + "/go") && Date.now() < end)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  fs.writeFileSync(dir + "/stored-" + process.pid, "");
  process.exit(0);
}
`;

it.skipIf(process.platform !== "darwin" && !windows).each([
  ["the host stops in time", {}],
  ["the host hangs", { hung: true }],
  ["the host's reports are lost", { silent: true }],
])(
  "quit in Electron leaves the host's own gh reads to store a sign-in when %s",
  async (_when, how) => {
    const root = await mkdtemp(join(tmpdir(), "spi-quit-gh-"));
    try {
      const bin = join(root, "bin");
      const wrapped = join(root, "wrapped");
      const appData = join(root, "app");
      for (const dir of [bin, wrapped, appData]) await mkdir(dir);
      await writeFile(join(root, "refresh.cjs"), REFRESH);
      const gh = join(bin, windows ? "gh.exe" : "gh");
      if (windows) await copyFile(process.execPath, gh);
      else await symlink(process.execPath, gh);
      await writeFile(join(wrapped, "gh"), `#!/bin/sh\n'${gh}' "$@"\nexit $?\n`, { mode: 0o700 });
      const spared = ["read", ...(windows || "silent" in how ? [] : ["wrapper"])];
      const ended = ["thread", ...("silent" in how ? [] : ["login"])];
      const calls = [...spared, ...ended].map((role) => ({
        role,
        dir: join(root, role),
        bin: role === "wrapper" ? wrapped : bin,
        env: {
          GH_FIXTURE: slashes(join(root, role)),
          NODE_OPTIONS: `--require "${slashes(join(root, "refresh.cjs"))}"`,
        },
      }));
      for (const { dir } of calls) await mkdir(dir);
      // Electron's entry point installs the pinned binary on first use.
      const executable: string = createRequire(import.meta.url)("electron");
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "ELECTRON_RUN_AS_NODE"),
      );
      const app = fileURLToPath(new URL("./fixtures/quit-gh-app.mjs", import.meta.url));
      const hostExec = new URL("../../../packages/host/dist/exec/", import.meta.url).href;
      const config = JSON.stringify({ hostExec, appData, node: process.execPath, calls, ...how });
      await promisify(execFile)(executable, [app, config], { env, timeout: 120_000 });
      const marked = async (role: string, name: string) =>
        (await readdir(join(root, role)))
          .filter((file) => file.startsWith(`${name}-`))
          .map((file) => Number(file.slice(name.length + 1)));
      for (const role of ended) {
        const [pid = 0] = await marked(role, "exchanged");
        expect(() => process.kill(pid, 0), role).toThrow();
      }
      for (const { dir } of calls) await writeFile(join(dir, "go"), "");
      for (const role of spared) {
        await vi.waitFor(async () => expect(await marked(role, "stored"), role).toHaveLength(1), {
          timeout: 15_000,
        });
      }
      for (const role of ended) expect(await marked(role, "stored"), role).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    }
  },
  180_000,
);
