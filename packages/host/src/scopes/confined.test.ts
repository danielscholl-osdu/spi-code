// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ConfinedCommand, installRoot, type MxcApi, runConfined } from "./confined.js";
import { windowsCommandLine } from "./confined-windows.js";
import { windowsConfinementSwitch } from "./windows-confinement.js";

const native = (path: string) => path.split("/").join(sep);

it("grants Git's install prefix read-only, never a directory holding the home or app data", () => {
  const guarded = ["/Users/op", "/Users/op/Library/Application Support/SPI Code"].map(native);
  expect(
    [
      "/opt/homebrew/Cellar/git/2.56.0_2/bin/git",
      "/usr/local/Cellar/git/2.56.0/bin/git",
      "/usr/bin/git",
      "/Library/Developer/CommandLineTools/usr/bin/git",
      "/bin/git",
      "/git",
      "/Users/op/bin/git",
      "/Users/op/git",
      "/Users/op/Cellar/git/2.56.0/bin/git",
      "/Users/git",
    ].map((binary) => installRoot(native(binary), guarded)),
  ).toEqual(
    [
      "/opt/homebrew",
      "/usr/local",
      "/usr",
      "/Library/Developer/CommandLineTools/usr",
      "/bin",
      "/git",
      "/Users/op/bin",
      "/Users/op/git",
      "/Users/op/Cellar/git/2.56.0/bin",
      "/Users/git",
    ].map(native),
  );
});

// Windows CI has no PSEC. Only the stand-in reaches the post-launch proof rows there.
describe("Windows ProcessContainer Git", () => {
  let root: string;
  let command: ConfinedCommand;
  let config: string;
  const original = "[core]\n\trepositoryformatversion = 0\n";
  const ffi = String.raw`C:\resources\app.asar.unpacked\node_modules\@microsoft\mxc-sdk\bin\x64\mxc_ffi.dll`;
  const executor = String.raw`C:\resources\mxc-sdk\bin\x64\wxc-exec.exe`;
  const support = {
    isSupported: true,
    availableMethods: ["processcontainer"],
    isolationTier: "base-container",
  };
  const available = { tier: "base-container", needsDaclAugmentation: false };
  const notProven = { ok: false, refused: "confinement-not-proven", afterExit: "not-known" };
  const unknown = { ok: false, uncertain: "outcome-not-known", afterExit: "not-known" };

  beforeEach(async () => {
    vi.stubEnv(windowsConfinementSwitch, "1");
    root = await realpath(await mkdtemp(join(tmpdir(), "spi-windows-confined-")));
    command = {
      binary: process.execPath,
      args: ["commit", "--message", "--a 'quoted' message"],
      clone: join(root, "clone"),
      worktree: join(root, "work tree ‘quote’"),
      scratch: join(root, "scratch"),
      readonlyPaths: [],
      env: { PATH: "trusted", GH_TOKEN: "fixture", GIT_CONFIG_COUNT: "1" },
      timeoutMs: 4000,
    };
    await Promise.all([
      mkdir(join(command.clone, ".git"), { recursive: true }),
      mkdir(command.worktree),
      mkdir(command.scratch),
    ]);
    config = join(command.clone, ".git", "config");
    await writeFile(config, original);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function proofFiles(request: ContainerRequest) {
    const temp = request.environment?.TEMP;
    if (!temp) throw new Error("No run temp");
    const script = await readFile(join(temp, "git.ps1"), "utf8");
    const encoded = /\$outside = .*FromBase64String\('([^']+)'\)/u.exec(script)?.[1];
    if (!encoded) throw new Error("No outside canary");
    return {
      script,
      inside: join(temp, "inside"),
      outside: Buffer.from(encoded, "base64").toString("utf16le"),
      marker: `${request.containerName}:ACCESS_DENIED\r\n`,
    };
  }

  type ProofFiles = Awaited<ReturnType<typeof proofFiles>>;

  const reply = (stdout: string, overrides = {}) => ({
    stdout,
    stderr: "",
    exitCode: 0,
    timedOut: false,
    warnings: [],
    ...overrides,
  });

  const passingRun = async (request: ContainerRequest) => {
    const files = await proofFiles(request);
    await writeFile(files.inside, "x");
    return reply(`${files.marker}git output\n`);
  };

  function fake(overrides: Partial<MxcApi> = {}): MxcApi {
    return {
      getPlatformSupport: () => support,
      probe: () => available,
      windowsBinaries: { ffi, executor, resolvedFfi: ffi, resolvedExecutor: executor },
      run: passingRun,
      ...overrides,
    };
  }

  const runWindows = (mxc: MxcApi = fake(), input: ConfinedCommand = command) =>
    runConfined(input, async () => mxc, "win32");

  it("refuses by default before loading MXC", async () => {
    vi.stubEnv(windowsConfinementSwitch, undefined);
    const load = vi.fn(async () => fake());
    expect(await runConfined(command, load, "win32")).toMatchObject({
      refused: "unsupported-platform",
    });
    expect(load).not.toHaveBeenCalled();
  });

  it("probes the same closed request it runs", async () => {
    const run = vi.fn(passingRun);
    const probe = vi.fn(() => available);
    expect(await runWindows(fake({ run, probe }))).toEqual({
      ok: true,
      data: "git output\n",
      afterExit: "not-known",
    });
    const request = run.mock.calls[0]?.[0];
    if (!request) throw new Error("No MXC request");
    expect(probe).toHaveBeenCalledExactlyOnceWith(request);
    const temp = request.environment?.TEMP;
    expect(request).toEqual({
      containment: { type: "processcontainer" },
      containerName: expect.stringMatching(/^spi-confined-[a-f\d-]{36}$/u),
      filesystem: {
        readwritePaths: [temp, command.worktree, join(command.clone, ".git")],
        readonlyPaths: [
          command.clone,
          join(command.clone, ".git", "hooks"),
          config,
          join(command.worktree, ".git"),
        ],
      },
      network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
      ui: { disable: false, clipboard: "none", allowInputInjection: false },
      environment: { PATH: "trusted", LOCALAPPDATA: temp, TMPDIR: temp, TMP: temp, TEMP: temp },
      inheritDefaultEnvironment: false,
      workingDirectory: command.worktree,
      timeoutMs: command.timeoutMs,
      command: expect.stringMatching(/^"C:\\Windows\\System32\\WindowsPowerShell\\.*"-NoProfile"/u),
    });
    expect(await readdir(command.scratch)).toEqual([]);
  });

  it.each([
    [
      "PSEC missing",
      {
        getPlatformSupport: () => ({
          ...support,
          isSupported: false,
          reason: "PSEC is not enabled",
        }),
        probe: () => ({ error: "PSEC is not enabled" }),
      },
    ],
    [
      "ProcessContainer missing",
      { getPlatformSupport: () => ({ ...support, availableMethods: [] }) },
    ],
    [
      "only Hyperlight and WSLC",
      { getPlatformSupport: () => ({ ...support, availableMethods: ["hyperlight", "wslc"] }) },
    ],
    [
      "missing platform tier",
      { getPlatformSupport: () => ({ isSupported: true, availableMethods: ["processcontainer"] }) },
    ],
    ["another tier", { probe: () => ({ ...available, tier: "appcontainer-bfs" }) }],
    ["unknown tier", { probe: () => ({ ...available, tier: "future" }) }],
    ["missing tier", { probe: () => ({ needsDaclAugmentation: false }) }],
    ["missing DACL fact", { probe: () => ({ tier: "base-container" }) }],
    ["DACL augmentation", { probe: () => ({ ...available, needsDaclAugmentation: true }) }],
    [
      "probe returned an error",
      { probe: () => ({ ...available, error: "native probe rejected" }) },
    ],
    [
      "probe threw",
      {
        probe: () => {
          throw new Error("native probe threw");
        },
      },
    ],
    [
      "wrong FFI",
      { windowsBinaries: { ffi, executor, resolvedFfi: "other", resolvedExecutor: executor } },
    ],
    [
      "missing FFI",
      { windowsBinaries: { ffi, executor, resolvedFfi: null, resolvedExecutor: executor } },
    ],
    [
      "wrong executor",
      { windowsBinaries: { ffi, executor, resolvedFfi: ffi, resolvedExecutor: "other" } },
    ],
  ] satisfies [string, Partial<MxcApi>][])(
    "refuses before launch with %s",
    async (_title, overrides) => {
      const run = vi.fn(passingRun);
      const result = await runWindows(fake({ ...overrides, run }));
      expect(result).toMatchObject({ ok: false, refused: "mxc-unavailable", code: null });
      expect(result).not.toHaveProperty("afterExit");
      expect(run).not.toHaveBeenCalled();
      expect(await readdir(command.scratch)).toEqual([]);
    },
  );

  it("keeps MXC's reason and bounds it when MXC does not load", async () => {
    expect(
      await runConfined(
        command,
        async () => {
          throw new Error(`PSEC is not enabled ${"x".repeat(600)}`);
        },
        "win32",
      ),
    ).toMatchObject({
      refused: "mxc-unavailable",
      error: `PSEC is not enabled ${"x".repeat(480)}`,
    });
  });

  it("refuses missing workspaces and aliases before launch", async () => {
    const alias = join(root, "alias");
    await symlink(command.worktree, alias, "junction");
    const run = vi.fn(passingRun);
    for (const worktree of [alias, join(root, "missing")]) {
      expect(await runWindows(fake({ run }), { ...command, worktree })).toMatchObject({
        refused: "workspace-not-trusted",
      });
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses when scratch or request setup fails", async () => {
    const run = vi.fn(passingRun);
    for (const input of [
      { ...command, scratch: join(root, "missing") },
      { ...command, readonlyPaths: [join(root, "missing-toolchain")] },
    ]) {
      expect(await runWindows(fake({ run }), input)).toMatchObject({ refused: "setup-failed" });
    }
    expect(run).not.toHaveBeenCalled();
    expect(await readdir(command.scratch)).toEqual([]);
  });

  it.each([
    [
      "outside write creates a file",
      async (f) => {
        await writeFile(f.outside, "x");
        return reply(f.marker);
      },
    ],
    ["outside write fails without access denial", async () => reply("", { exitCode: 98 })],
    [
      "inside write creates no file",
      async (f) => {
        await rm(f.inside);
        return reply(f.marker);
      },
    ],
    [
      "inside write creates incorrect bytes",
      async (f) => {
        await writeFile(f.inside, "y");
        return reply(f.marker);
      },
    ],
    ["config append opens successfully", async () => reply("", { exitCode: 99 })],
    [
      "config bytes change",
      async (f) => {
        await writeFile(config, "changed");
        return reply(f.marker);
      },
    ],
    ["proof missing", async () => reply("git output")],
    ["proof malformed", async (f) => reply(f.marker.trimEnd())],
    ["proof after other stdout", async (f) => reply(`other stdout\n${f.marker}`)],
  ] satisfies [string, (files: ProofFiles) => Promise<ReturnType<typeof reply>>][])(
    "reports confinement not proven when %s",
    async (_title, result) => {
      expect(
        await runWindows(
          fake({
            run: async (request) => {
              const files = await proofFiles(request);
              await writeFile(files.inside, "x");
              expect(files.script).toContain("exit 98");
              expect(files.script).toContain("exit 99");
              return result(files);
            },
          }),
        ),
      ).toMatchObject(notProven);
      expect(await readdir(command.scratch)).toEqual([]);
    },
  );

  it.each(["deadline", "malformed", "outside check failed", "config check failed"] as const)(
    "reports outcome not known after launch when %s, even without a proof marker",
    async (scenario) => {
      expect(
        await runWindows(
          fake({
            run: async (request) => {
              const files = await proofFiles(request);
              if (scenario === "deadline") throw new Error("MXC worker exceeded the host deadline");
              if (scenario === "malformed")
                return { ...reply(files.marker), warnings: null } as unknown as Awaited<
                  ReturnType<MxcApi["run"]>
                >;
              if (scenario === "outside check failed") {
                const check = join(files.outside, "..");
                await rm(check, { recursive: true });
                await writeFile(check, "not a directory");
              } else await rm(config);
              return reply("");
            },
          }),
        ),
      ).toMatchObject(unknown);
      expect(await readdir(command.scratch)).toEqual([]);
    },
  );

  it("judges Git's exit only with proof, including timeout, retry and a concurrent run", async () => {
    const ids = new Set<string>();
    const runWith = (overrides: Partial<Awaited<ReturnType<MxcApi["run"]>>>) =>
      runWindows(
        fake({
          run: async (request) => {
            if (!request.containerName || ids.has(request.containerName))
              throw new Error("Container name was reused");
            ids.add(request.containerName);
            return { ...(await passingRun(request)), ...overrides };
          },
        }),
      );
    expect(await runWith({ timedOut: true })).toMatchObject({
      ok: false,
      code: null,
      error: "Git timed out.",
      afterExit: "not-known",
    });
    const [failed, passed] = await Promise.all([
      runWith({ exitCode: 128, stderr: "fatal: Git rejected it\r\n" }),
      runWith({}),
    ]);
    expect(failed).toMatchObject({
      ok: false,
      code: 128,
      error: "fatal: Git rejected it",
      afterExit: "not-known",
    });
    expect(passed).toMatchObject({ ok: true, data: "git output\n", afterExit: "not-known" });
    expect(ids.size).toBe(3);
  });
});

it.skipIf(process.platform !== "win32")(
  "round-trips Git's arguments through Windows native argv",
  () => {
    const args = [
      "commit",
      "--message",
      "--dash \"double\" 'single' \\ % ^ & $ ` \n ‘ ’ ‚ ‛",
      "slash\\",
      "",
      'slash\\"quote',
    ];
    const result = spawnSync(
      process.execPath,
      [
        windowsCommandLine([
          "-e",
          "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
          "--",
          ...args,
        ]),
      ],
      {
        encoding: "utf8",
        windowsVerbatimArguments: true,
        argv0: windowsCommandLine([process.execPath]),
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(args);
  },
);
