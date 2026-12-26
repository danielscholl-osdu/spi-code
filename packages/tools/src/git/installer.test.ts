// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import {
  createWindowsGitInstaller,
  type GitPin,
  MacGitInstaller,
  type Runner,
  WindowsGitInstaller,
} from "../index.js";

const homes: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "spi-git-"));
  homes.push(home);
  const data = Buffer.from("fake SFX");
  const asset = async (name: string) => {
    const path = join(home, name);
    await writeFile(path, data);
    return {
      url: pathToFileURL(path).href,
      sha256: createHash("sha256").update(data).digest("hex"),
    };
  };
  const pin: GitPin = {
    version: "2.56.0-windows.4",
    portable: await asset("portable.7z.exe"),
    minimal: await asset("minimal.zip"),
  };
  const runner = vi.fn<Runner>(async (_cmd, args) => {
    const payload = args[0] === "-y" ? args[1]?.slice(2) : args[3];
    if (!payload) throw new Error("Missing extraction destination");
    await mkdir(join(payload, "cmd"), { recursive: true });
    await mkdir(join(payload, "mingw64", "bin"), { recursive: true });
    await writeFile(join(payload, "cmd", "git.exe"), "shim");
    await writeFile(join(payload, "mingw64", "bin", "runtime.dll"), "runtime");
    return { code: 0, stdout: "" };
  });
  return { home, pin, runner };
}

test("fake SFX gets exact switches; full runtime is published and damaged files are repaired", async () => {
  const { home, pin, runner } = await fixture();
  const app = join(home, "app");
  const installer = new WindowsGitInstaller(app, pin, runner);
  expect(await installer.readiness()).toEqual({ state: "missing" });
  const work = installer.install();
  expect(await installer.readiness()).toEqual({ state: "installing" });
  await expect(installer.install()).rejects.toThrow("already running");
  await work;
  expect(runner.mock.calls[0]?.[0]).toMatch(/archive\.exe$/);
  expect(runner.mock.calls[0]?.[1]).toEqual(["-y", expect.stringContaining("-o")]);
  const bin = await installer.binDir();
  if (!bin) throw new Error("Git was not published");
  expect(await readFile(join(bin, "git.exe"), "utf8")).toBe("shim");
  const dll = join(bin, "..", "mingw64", "bin", "runtime.dll");
  await writeFile(dll, "damaged");
  await installer.install();
  expect(await readFile(dll, "utf8")).toBe("runtime");
  expect(await readFile(join(app, "tools", "git", "current"), "utf8")).toBe(pin.version);
  expect(await readdir(app)).toEqual(["tools"]);
});

test("SFX failure falls back to MinGit; bad checksums never execute an archive", async () => {
  const { home, pin, runner } = await fixture();
  runner.mockResolvedValueOnce({ code: 1, stdout: "" });
  const installer = new WindowsGitInstaller(join(home, "app"), pin, runner);
  await installer.install();
  expect(runner.mock.calls[1]?.[1][0]).toBe("-xf");
  expect(await installer.readiness()).toEqual({ state: "ready", version: pin.version });
  runner.mockClear();
  pin.portable.sha256 = pin.minimal.sha256 = "0".repeat(64);
  const bad = new WindowsGitInstaller(join(home, "bad"), pin, runner);
  await expect(bad.install()).rejects.toThrow("PortableGit and MinGit");
  expect(runner).not.toHaveBeenCalled();
  expect((await bad.readiness()).state).toBe("failed");
  expect(await readdir(join(home, "bad"))).toEqual([]);
});

test.each([
  ["", String.raw`C:\Windows\System32\tar.exe`],
  [String.raw`\WinNT`, String.raw`C:\Windows\System32\tar.exe`],
  ["C:", String.raw`C:\Windows\System32\tar.exe`],
  [String.raw`\\server\share`, String.raw`C:\Windows\System32\tar.exe`],
  [String.raw`C:\Windows`, String.raw`C:\Windows\System32\tar.exe`],
  ["d:/WinNT", String.raw`d:\WinNT\System32\tar.exe`],
])("MinGit accepts only drive-rooted SystemRoot %j", async (SystemRoot, command) => {
  const { home, pin, runner } = await fixture();
  runner.mockResolvedValueOnce({ code: 1, stdout: "" });
  const installer = new WindowsGitInstaller(join(home, "app"), pin, runner, { SystemRoot });
  await installer.install();
  expect(runner.mock.calls[1]?.[0]).toBe(command);
});

test("read-only extracted files can be flushed and published", async () => {
  const { home, pin, runner } = await fixture();
  const installer = new WindowsGitInstaller(home, pin, async (cmd, args, signal) => {
    const result = await runner(cmd, args, signal);
    const payload = args[1]?.slice(2);
    if (!payload) throw new Error("Missing SFX destination");
    await chmod(join(payload, "mingw64", "bin", "runtime.dll"), 0o444);
    return result;
  });
  await installer.install();
  expect((await installer.readiness()).state).toBe("ready");
});

test("a failed or aborted update keeps the existing current", async () => {
  const { home, pin, runner } = await fixture();
  const installer = new WindowsGitInstaller(home, pin, runner);
  await installer.install();
  const update = new WindowsGitInstaller(home, { ...pin, version: "3.0.0" }, async () => {
    throw new Error("killed");
  });
  await expect(update.install()).rejects.toThrow();
  await expect(update.install(AbortSignal.abort())).rejects.toThrow();
  expect(await update.binDir()).toBe(await installer.binDir());
  expect((await readdir(join(home, "tools", "git"))).sort()).toEqual(
    [pin.version, "current"].sort(),
  );
});

test("packaged Git pins parse without changing the existing single-binary manifest", async () => {
  const { home } = await fixture();
  expect(await (await createWindowsGitInstaller(home)).readiness()).toEqual({ state: "missing" });
});

test("Git install reclaims stale repairs from both cmd and nested runtime bins", async () => {
  const { home, pin, runner } = await fixture();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date((await stat(home)).mtimeMs));
  const installer = new WindowsGitInstaller(join(home, "app"), pin, runner);
  await installer.install();
  const bin = await installer.binDir();
  if (!bin) throw new Error("Git was not published");
  const runtime = join(bin, "..", "mingw64", "bin");
  const old = new Date(Date.now() - 48 * 60 * 60_000);
  for (const directory of [bin, runtime]) {
    const repair = join(directory, ".repair-abandoned");
    await writeFile(repair, "partial repair");
    await utimes(repair, old, old);
    await writeFile(join(directory, ".repair-fresh"), "active repair");
  }
  await installer.install();
  expect((await readdir(bin)).sort()).toEqual([".repair-fresh", "git.exe"]);
  expect((await readdir(runtime)).sort()).toEqual([".repair-fresh", "runtime.dll"]);
  expect(await installer.binDir()).toBe(bin);
});

test("macOS probes git, not an xcode-select path, and polls after the fake install prompt", async () => {
  let now = 0;
  let probes = 0;
  const runner = vi.fn<Runner>(async (cmd) => ({
    code: cmd === "xcode-select" || ++probes >= 4 ? 0 : 1,
    stdout: "git version 2.50.0",
  }));
  const installer = new MacGitInstaller(
    runner,
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
    3000,
  );
  expect(await installer.readiness()).toEqual({ state: "missing" });
  await installer.install();
  expect(runner.mock.calls[2]?.slice(0, 2)).toEqual(["xcode-select", ["--install"]]);
  expect(now).toBe(1000);
  expect(await installer.readiness()).toEqual({ state: "ready", version: "2.50.0" });
});

test("macOS late completion recovers after timeout, including a nonzero install prompt", async () => {
  let now = 0;
  let available = false;
  const runner: Runner = async (cmd) => ({
    code: cmd === "git" && available ? 0 : 1,
    stdout: available ? "git version 2.39.5 (Apple Git-154)" : "",
  });
  const installer = new MacGitInstaller(
    runner,
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
    1500,
  );
  await expect(installer.install()).rejects.toThrow("Timed out");
  expect(now).toBe(1500);
  expect((await installer.readiness()).state).toBe("failed");
  available = true;
  expect(await installer.readiness()).toEqual({ state: "ready", version: "2.39.5" });
  available = false;
  expect(await installer.readiness()).toEqual({ state: "missing" });
  await expect(installer.install(AbortSignal.abort())).rejects.toThrow();
});

test("a macOS deadline that ends a pending sleep says it timed out, and a cancel does not", async () => {
  const waiting = (deadlineMs: number) =>
    new MacGitInstaller(
      async () => ({ code: 1, stdout: "" }),
      {
        now: Date.now,
        sleep: async (_ms, signal) => {
          await setTimeout(60_000, undefined, { signal });
        },
      },
      deadlineMs,
    );
  const expired = waiting(50);
  const error = "Timed out waiting for Command Line Tools Git";
  await expect(expired.install()).rejects.toThrow(error);
  expect(await expired.readiness()).toEqual({ state: "failed", error });
  await expect(waiting(60_000).install(AbortSignal.timeout(50))).rejects.not.toThrow("Timed out");
});

test("macOS skips the prompt for working git and rejects empty probe output", async () => {
  const runner = vi.fn<Runner>(async () => ({
    code: 0,
    stdout: "git version 2.39.5 (Apple Git-154)",
  }));
  const installer = new MacGitInstaller(runner);
  await installer.install();
  expect(runner.mock.calls.map(([cmd]) => cmd)).toEqual(["git"]);
  runner.mockResolvedValue({ code: 0, stdout: " \n" });
  expect(await installer.readiness()).toEqual({ state: "missing" });
});

test("a readiness probe started before install cannot clear installing", async () => {
  type Result = Awaited<ReturnType<Runner>>;
  let finishReadiness: (value: Result) => void = () => {
    throw new Error("No readiness probe");
  };
  let finishInstall: (value: Result) => void = () => {
    throw new Error("No install probe");
  };
  const runner = vi
    .fn<Runner>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishReadiness = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishInstall = resolve;
        }),
    );
  const installer = new MacGitInstaller(runner);
  const readiness = installer.readiness();
  const install = installer.install();
  finishReadiness({ code: 0, stdout: "git version 2.39.5" });
  expect((await readiness).state).toBe("ready");
  expect(await installer.readiness()).toEqual({ state: "installing" });
  await expect(installer.install()).rejects.toThrow("already running");
  finishInstall({ code: 0, stdout: "git version 2.39.5" });
  await install;
});

test("a successful macOS probe at the deadline is ready, not timed out", async () => {
  let now = 0;
  let probes = 0;
  const installer = new MacGitInstaller(
    async (cmd) => {
      if (cmd === "git" && ++probes === 2) {
        now = 1000;
        return { code: 0, stdout: "git version 2.39.5" };
      }
      return { code: 1, stdout: "" };
    },
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
    1000,
  );
  await expect(installer.install()).resolves.toBeUndefined();
  expect(now).toBe(1000);
});

test("macOS keeps polling after a nonzero prompt until git works", async () => {
  let now = 0;
  const runner = vi.fn<Runner>(async (cmd) => ({
    code: cmd === "git" && now >= 1000 ? 0 : 1,
    stdout: "git version 2.39.5 (Apple Git-154)",
  }));
  const installer = new MacGitInstaller(
    runner,
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
    2000,
  );
  await installer.install();
  expect(now).toBe(1000);
  expect(await installer.readiness()).toEqual({ state: "ready", version: "2.39.5" });
});

test("executes a fake SFX process and publishes its runtime on every platform", async () => {
  const { home, pin } = await fixture();
  const bytes = Buffer.from("fake SFX process input");
  const path = join(home, "fake.7z.exe");
  await writeFile(path, bytes);
  const script = join(home, "extract.cjs");
  await writeFile(
    script,
    `const fs=require('node:fs');const p=require('node:path');
const out=process.argv.find(x=>x.startsWith('-o')).slice(2);
fs.mkdirSync(p.join(out,'cmd'),{recursive:true});fs.writeFileSync(p.join(out,'cmd','git.exe'),'fake');
process.exit(0);`,
  );
  const { run } = await import("./installer.js");
  const runner: Runner = async (cmd, args, signal) => {
    const { promisify } = await import("node:util");
    const { execFile } = await import("node:child_process");
    await promisify(execFile)(process.execPath, ["--require", script, "--", cmd, ...args], {
      signal,
    });
    return { code: 0, stdout: "" };
  };
  pin.portable = {
    url: pathToFileURL(path).href,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const installer = new WindowsGitInstaller(join(home, "app"), pin, runner);
  await installer.install();
  expect((await installer.readiness()).state).toBe("ready");
  expect((await run(join(home, "missing.exe"), [])).code).toBe(127);
});
