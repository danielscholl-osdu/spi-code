// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import * as fs from "node:fs/promises";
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
import { dirname, join, sep } from "node:path";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { credentialKinds, showsCredential, splitAt } from "../../test/split-tokens.js";
import { type ConfinedCommand, installRoot, type MxcApi, runConfined } from "./confined.js";
import { windowsCommandLine } from "./confined-windows.js";
import { windowsConfinementEnabled, windowsConfinementSwitch } from "./windows-confinement.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof fs>();
  return {
    ...original,
    open: vi.fn(original.open),
    realpath: vi.fn(original.realpath),
    readFile: vi.fn(original.readFile),
    rm: vi.fn(original.rm),
  };
});

const nativeFs = await vi.importActual<typeof fs>("node:fs/promises");

function signal() {
  let notify!: (value: string) => void;
  const promise = new Promise<string>((resolve) => {
    notify = resolve;
  });
  return { promise, notify };
}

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
    vi.resetAllMocks();
    vi.useRealTimers();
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
      temp,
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

  it.each([undefined, "0", "true", "TRUE", "yes", "on", "", " 1", "1 ", "01", "1\n"])(
    "keeps Windows off for switch value %j",
    async (value) => {
      vi.stubEnv(windowsConfinementSwitch, value);
      const load = vi.fn(async () => fake());
      expect(await runConfined(command, load, "win32")).toMatchObject({
        refused: "unsupported-platform",
      });
      expect(load).not.toHaveBeenCalled();
    },
  );

  it("only accepts the exact switch name and only on a supported platform", async () => {
    const load = vi.fn(async () => fake());
    expect(await runConfined(command, load, "linux")).toMatchObject({
      refused: "unsupported-platform",
    });
    vi.stubEnv(windowsConfinementSwitch, undefined);
    vi.stubEnv("SPI_CODE_WINDOWS_CONFINEMENT_", "1");
    vi.stubEnv("SPI_CODE_WINDOWS_CONFINED", "1");
    if (process.platform !== "win32") vi.stubEnv("spi_code_windows_confinement", "1");
    expect(await runConfined(command, load, "win32")).toMatchObject({
      refused: "unsupported-platform",
    });
    expect(load).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "win32")(
    "reads the switch case-insensitively from the live Windows environment",
    () => {
      vi.stubEnv(windowsConfinementSwitch, undefined);
      vi.stubEnv(windowsConfinementSwitch.toLowerCase(), "1");
      expect(windowsConfinementEnabled()).toBe(true);
    },
  );

  it("probes the same closed request it runs", async () => {
    const run = vi.fn(async (request: ContainerRequest) => {
      const { outside } = await proofFiles(request);
      expect(outside.startsWith(join(command.scratch, "check-"))).toBe(true);
      return passingRun(request);
    });
    const probe = vi.fn(() => available);
    const SystemRoot = String.raw`C:\Windows`;
    const env = {
      ...command.env,
      SystemRoot,
      Path: "second",
      Gh_Token: "fixture",
      GITHUB_TOKEN: "fixture",
      COPILOT_GITHUB_TOKEN: "fixture",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_VALUE_0: "fixture",
      GIT_CONFIG_PARAMETERS: "fixture",
      ...Object.fromEntries(
        [
          "GIT_EXEC_PATH",
          "GIT_SSH_COMMAND",
          "GIT_EXTERNAL_DIFF",
          "GIT_DIR",
          "GIT_WORK_TREE",
          "GIT_INDEX_FILE",
          "GIT_OBJECT_DIRECTORY",
          "GIT_ALTERNATE_OBJECT_DIRECTORIES",
          "GIT_TEMPLATE_DIR",
          "LOCALAPPDATA",
          "localappdata",
          "APPDATA",
          "TEMP",
          "tmp",
          "TMPDIR",
          "MXC_BIN_DIR",
          "PSModulePath",
          "COMSPEC",
          "PATHEXT",
          "NODE_OPTIONS",
          "HTTPS_PROXY",
          "SSH_AUTH_SOCK",
        ].map((name) => [name, "fixture"]),
      ),
    };
    expect(await runWindows(fake({ run, probe }), { ...command, env })).toEqual({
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
      environment: {
        PATH: "trusted",
        Path: "second",
        SystemRoot,
        LOCALAPPDATA: temp,
        TMPDIR: temp,
        TMP: temp,
        TEMP: temp,
      },
      inheritDefaultEnvironment: false,
      workingDirectory: command.worktree,
      timeoutMs: command.timeoutMs,
      command: expect.stringMatching(/^"C:\\Windows\\System32\\WindowsPowerShell\\.*"-NoProfile"/u),
    });
    expect(await readdir(command.scratch)).toEqual([]);
  });

  it.each([
    ["null platform support", { getPlatformSupport: () => null as never }],
    [
      "missing supported flag",
      { getPlatformSupport: () => ({ ...support, isSupported: undefined }) as never },
    ],
    [
      "missing methods",
      { getPlatformSupport: () => ({ ...support, availableMethods: undefined }) as never },
    ],
    [
      "unsupported platform with a clean probe",
      {
        getPlatformSupport: () => ({ ...support, isSupported: false }),
      },
    ],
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
    ["tier in another case", { probe: () => ({ ...available, tier: "Base-Container" }) }],
    [
      "different platform tier",
      {
        getPlatformSupport: () => ({ ...support, isolationTier: "appcontainer" }),
      },
    ],
    ["missing DACL fact", { probe: () => ({ tier: "base-container" }) }],
    ["DACL augmentation", { probe: () => ({ ...available, needsDaclAugmentation: true }) }],
    [
      "string DACL fact",
      { probe: () => ({ ...available, needsDaclAugmentation: "false" }) as never },
    ],
    ["null probe", { probe: () => null as never }],
    ["undefined probe", { probe: () => undefined as never }],
    ["asynchronous probe", { probe: () => Promise.resolve(available) as never }],
    ["empty probe error", { probe: () => ({ ...available, error: "" }) }],
    ["null probe error", { probe: () => ({ ...available, error: null }) as never }],
    ["missing probe function", { probe: undefined as never }],
    [
      "platform support threw",
      {
        getPlatformSupport: () => {
          throw new Error("native load failed");
        },
      },
    ],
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
    ["missing native paths", { windowsBinaries: undefined as never }],
    [
      "checkout FFI",
      {
        windowsBinaries: {
          ffi,
          executor,
          resolvedFfi: String.raw`C:\src\node_modules\mxc_ffi.dll`,
          resolvedExecutor: executor,
        },
      },
    ],
    [
      "different FFI case",
      {
        windowsBinaries: {
          ffi,
          executor,
          resolvedFfi: ffi.toLowerCase(),
          resolvedExecutor: executor,
        },
      },
    ],
    [
      "empty FFI paths",
      {
        windowsBinaries: { ffi: "", executor, resolvedFfi: "", resolvedExecutor: executor },
      },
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

  it.each(["other", null])(
    "does not require the executor resolver to return the packaged path (%s)",
    async (resolvedExecutor) => {
      expect(
        await runWindows(
          fake({
            windowsBinaries: { ffi, executor, resolvedFfi: ffi, resolvedExecutor },
          }),
        ),
      ).toMatchObject({ ok: true, data: "git output\n" });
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

  it.each([
    [
      "platform support",
      {
        getPlatformSupport: () => ({ ...support, isolationWarnings: ["UI isolation is degraded"] }),
      },
      "UI isolation is degraded",
    ],
    [
      "malformed platform support",
      {
        getPlatformSupport: () => ({
          ...support,
          isolationWarnings: [1] as never,
        }),
      },
      "MXC returned malformed isolation warnings.",
    ],
    [
      "request probe",
      { probe: () => ({ ...available, warnings: [`Rules degraded: ${"x".repeat(500)}`] }) },
      `Rules degraded: ${"x".repeat(484)}`,
    ],
    [
      "string request probe warning",
      { probe: () => ({ ...available, warnings: "Rules degraded" }) as never },
      "Rules degraded",
    ],
    [
      "malformed request probe warnings",
      { probe: () => ({ ...available, warnings: [1] }) as never },
      "MXC returned malformed isolation warnings.",
    ],
  ] satisfies [string, Partial<MxcApi>, string][])(
    "refuses before launch with bounded warnings from %s",
    async (_source, overrides, error) => {
      const run = vi.fn(passingRun);
      expect(await runWindows(fake({ ...overrides, run }))).toEqual({
        ok: false,
        refused: "mxc-unavailable",
        code: null,
        error,
      });
      expect(run).not.toHaveBeenCalled();
      expect(await readdir(command.scratch)).toEqual([]);
    },
  );

  it("keeps MXC's PSEC refusal and bounds a long probe error", async () => {
    const run = vi.fn(passingRun);
    for (const detail of ["PSEC is not enabled", `PSEC\u0000\u001b[31m ${"x".repeat(5_000)}`]) {
      expect(await runWindows(fake({ probe: () => ({ error: detail }), run }))).toEqual({
        ok: false,
        refused: "mxc-unavailable",
        code: null,
        error: detail.slice(0, 500),
      });
      expect(await readdir(command.scratch)).toEqual([]);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps the platform PSEC reason and does not probe an unsupported request", async () => {
    const run = vi.fn(passingRun);
    const probe = vi.fn(() => available);
    expect(
      await runWindows(
        fake({
          getPlatformSupport: () => ({
            ...support,
            isSupported: false,
            reason: "PSEC is not enabled",
          }),
          probe,
          run,
        }),
      ),
    ).toEqual({
      ok: false,
      refused: "mxc-unavailable",
      code: null,
      error: "PSEC is not enabled",
    });
    expect(run).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    [
      "support reason",
      { ...support, isSupported: false, reason: "PSEC is not enabled" },
      { error: "PSEC is not enabled" },
      "PSEC is not enabled",
      false,
    ],
    [
      "missing method with an empty support reason",
      { ...support, availableMethods: [], reason: "" },
      { error: "PSEC is not enabled for ProcessContainer" },
      "PSEC is not enabled for ProcessContainer",
      true,
    ],
    [
      "wrong tier with empty support and probe reasons",
      { ...support, isolationTier: "appcontainer", reason: "" },
      { error: "" },
      "The sandbox for Git is not available.",
      true,
    ],
  ] satisfies [
    string,
    ReturnType<MxcApi["getPlatformSupport"]>,
    ReturnType<NonNullable<MxcApi["probe"]>>,
    string,
    boolean,
  ][])(
    "uses the first diagnostic from a %s",
    async (_title, platformSupport, probeResult, error, shouldProbe) => {
      const probe = vi.fn(() => probeResult);
      expect(
        await runWindows(
          fake({
            getPlatformSupport: () => platformSupport,
            probe,
          }),
        ),
      ).toEqual({
        ok: false,
        refused: "mxc-unavailable",
        code: null,
        error,
      });
      expect(probe).toHaveBeenCalledTimes(shouldProbe ? 1 : 0);
    },
  );

  it("normalizes MXC's ProcessContainer PSEC reason before probing", async () => {
    const reason =
      "No supported Windows containment backend is available; ProcessContainer requires PSEC";
    const run = vi.fn(passingRun);
    const probe = vi.fn(() => available);
    expect(
      await runWindows(
        fake({
          getPlatformSupport: () => ({
            ...support,
            isSupported: false,
            availableMethods: ["hyperlight", "wslc"],
            reason,
            unavailableReasons: { processcontainer: reason },
          }),
          probe,
          run,
        }),
      ),
    ).toEqual({
      ok: false,
      refused: "mxc-unavailable",
      code: null,
      error: `PSEC is not enabled. ${reason}`,
    });
    expect(run).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("keeps a string platform warning together and does not probe", async () => {
    const run = vi.fn(passingRun);
    const probe = vi.fn(() => available);
    expect(
      await runWindows(
        fake({
          getPlatformSupport: () => ({
            ...support,
            isolationWarnings: "UI isolation is degraded" as never,
          }),
          probe,
          run,
        }),
      ),
    ).toEqual({
      ok: false,
      refused: "mxc-unavailable",
      code: null,
      error: "UI isolation is degraded",
    });
    expect(run).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    [
      "worktree junction",
      async (input: ConfinedCommand) => {
        const alias = join(root, "alias");
        await symlink(input.worktree, alias, "junction");
        return { ...input, worktree: alias };
      },
    ],
    ["missing worktree", async (input) => ({ ...input, worktree: join(root, "missing") })],
    ["relative worktree", async (input) => ({ ...input, worktree: "work" })],
    [
      "worktree with trailing separator",
      async (input) => ({ ...input, worktree: input.worktree + sep }),
    ],
    [
      "worktree with a dot-dot segment",
      async (input) => ({
        ...input,
        worktree: [input.scratch, "..", "work tree ‘quote’"].join(sep),
      }),
    ],
    ["worktree is a file", async (input) => ({ ...input, worktree: config })],
    ["empty clone", async (input) => ({ ...input, clone: "" })],
    [
      "clone junction",
      async (input) => {
        const alias = join(root, "alias");
        await symlink(input.clone, alias, "junction");
        return { ...input, clone: alias };
      },
    ],
    [
      "Git directory junction",
      async (input) => {
        const target = join(root, "other-git");
        await mkdir(target);
        await writeFile(join(target, "config"), original);
        await rm(dirname(config), { recursive: true });
        await symlink(target, dirname(config), "junction");
        return input;
      },
    ],
    [
      "config symlink",
      async (input) => {
        await replaceConfigWithLink();
        return input;
      },
    ],
    [
      "missing config",
      async (input) => {
        await rm(config);
        return input;
      },
    ],
    [
      "config directory",
      async (input) => {
        await rm(config);
        await mkdir(config);
        return input;
      },
    ],
  ] satisfies [string, (input: ConfinedCommand) => Promise<ConfinedCommand>][])(
    "refuses %s as workspace-not-trusted",
    async (_title, prepare) => {
      const run = vi.fn(passingRun);
      expect(await runWindows(fake({ run }), await prepare(command))).toMatchObject({
        refused: "workspace-not-trusted",
      });
      expect(run).not.toHaveBeenCalled();
    },
  );

  async function replaceConfigWithLink() {
    const same = join(root, "same-config");
    await writeFile(same, original);
    await rm(config);
    await symlink(same, config, "file");
  }

  it("refuses a worktree that resolves to a different path during request setup", async () => {
    let worktreeChecks = 0;
    vi.mocked(fs.realpath).mockImplementation((path, options) => {
      if (path === command.worktree && ++worktreeChecks === 2) {
        return nativeFs.realpath(join(root, "other-worktree"), options);
      }
      return nativeFs.realpath(path, options);
    });
    await mkdir(join(root, "other-worktree"));
    const run = vi.fn(passingRun);
    expect(await runWindows(fake({ run }))).toMatchObject({ refused: "workspace-not-trusted" });
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses when scratch or request setup fails", async () => {
    const run = vi.fn(passingRun);
    for (const input of [
      { ...command, scratch: join(root, "missing") },
      { ...command, readonlyPaths: [join(root, "missing-toolchain")] },
      { ...command, binary: "git.exe" },
      { ...command, args: ["commit", "--message", "a\0b"] },
      { ...command, worktree: dirname(config) },
      { ...command, scratch: command.worktree },
    ]) {
      expect(await runWindows(fake({ run }), input)).toMatchObject({ refused: "setup-failed" });
    }
    expect(run).not.toHaveBeenCalled();
    expect(await readdir(command.scratch)).toEqual([]);
  });

  it("checks a clone config above 64 KiB without refusing it", async () => {
    await writeFile(config, "x".repeat(77 * 1024));
    const run = vi.fn(passingRun);
    expect(await runWindows(fake({ run }))).toMatchObject({ ok: true, data: "git output\n" });
    expect(run).toHaveBeenCalledOnce();
  });

  it("checks both Windows command lines before launch, including executable, spaces and terminator", async () => {
    const run = vi.fn(passingRun);
    const probe = vi.fn(() => available);
    const mxc = fake({ run, probe });
    const emptyCommandLength = windowsCommandLine([command.binary, ...command.args, ""]).length;
    const fittingMessage = "x".repeat(32_766 - emptyCommandLength);
    const overlongWrapper = `C:\\${"x".repeat(40_000)}`;
    for (const input of [
      { ...command, args: [...command.args, `${fittingMessage}x`] },
      { ...command, args: ["commit", "--message", "x".repeat(40_000)] },
      { ...command, env: { SystemRoot: overlongWrapper } },
    ]) {
      expect(await runWindows(mxc, input)).toMatchObject({
        refused: "setup-failed",
        error: expect.stringContaining("32,767"),
      });
    }
    expect(probe).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(await readdir(command.scratch)).toEqual([]);
    expect(
      await runWindows(mxc, { ...command, args: [...command.args, fittingMessage] }),
    ).toMatchObject({ ok: true });
    const paths = Array.from(
      { length: 400 },
      (_, index) => `src/some/nested/package/directory/with/a/long/name/file-${index}.generated.ts`,
    );
    expect(
      await runWindows(mxc, {
        ...command,
        args: ["--no-pager", "hash-object", "-w", "--no-filters", "--", ...paths],
      }),
    ).toMatchObject({ ok: true });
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
      "outside file is present with the marker and exit 97",
      async (f) => {
        await writeFile(f.outside, "x");
        return reply(f.marker, { exitCode: 97 });
      },
    ],
    [
      "outside canary is a dangling link",
      async (f) => {
        await symlink(join(root, "nowhere"), f.outside, "file");
        return reply(f.marker);
      },
    ],
    [
      "outside canary is a directory",
      async (f) => {
        await mkdir(f.outside);
        return reply(f.marker);
      },
    ],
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
    [
      "inside canary is empty",
      async (f) => {
        await writeFile(f.inside, "");
        return reply(f.marker);
      },
    ],
    [
      "inside canary has two bytes",
      async (f) => {
        await writeFile(f.inside, "xx");
        return reply(f.marker);
      },
    ],
    [
      "inside canary is a directory",
      async (f) => {
        await rm(f.inside);
        await mkdir(f.inside);
        return reply(f.marker);
      },
    ],
    [
      "inside canary is a link to matching bytes",
      async (f) => {
        await rm(f.inside);
        const same = join(root, "same-inside");
        await writeFile(same, "x");
        await symlink(same, f.inside, "file");
        return reply(f.marker);
      },
    ],
    [
      "run temp is removed",
      async (f) => {
        await rm(f.temp, { recursive: true });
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
    [
      "config is appended to",
      async (f) => {
        await writeFile(config, `${original}\n`);
        return reply(f.marker);
      },
    ],
    [
      "config is truncated",
      async (f) => {
        await writeFile(config, "");
        return reply(f.marker);
      },
    ],
    [
      "config is deleted",
      async (f) => {
        await rm(config);
        return reply(f.marker);
      },
    ],
    [
      "config grows beyond the size limit",
      async (f) => {
        await writeFile(config, "x".repeat(64 * 1024 + 1));
        return reply(f.marker);
      },
    ],
    [
      "config is replaced by a directory",
      async (f) => {
        await rm(config);
        await mkdir(config);
        return reply(f.marker);
      },
    ],
    [
      "config is replaced by a link to matching bytes",
      async (f) => {
        await replaceConfigWithLink();
        return reply(f.marker);
      },
    ],
    [
      "Git directory is replaced by a junction to matching bytes",
      async (f) => {
        const target = join(root, "other-git");
        await mkdir(target);
        await writeFile(join(target, "config"), original);
        await rm(dirname(config), { recursive: true });
        await symlink(target, dirname(config), "junction");
        return reply(f.marker);
      },
    ],
    ["proof missing", async () => reply("git output")],
    ["proof malformed", async (f) => reply(f.marker.trimEnd())],
    ["proof after other stdout", async (f) => reply(`other stdout\n${f.marker}`)],
    ["proof terminated with bare CR", async (f) => reply(f.marker.replace("\r\n", "\rforged\n"))],
    ["proof runs into other text", async (f) => reply(f.marker.replace("\r\n", "x\r\n"))],
    ["proof preceded by a BOM", async (f) => reply(`\uFEFF${f.marker}`)],
    ["proof preceded by a blank line", async (f) => reply(`\r\n${f.marker}`)],
    ["proof is in stderr", async (f) => reply("", { stderr: f.marker })],
    ["proof is upper case", async (f) => reply(f.marker.toUpperCase())],
    ["Git times out before proof", async () => reply("", { timedOut: true, exitCode: -1 })],
    ["the Windows process fails to start", async () => reply("", { exitCode: -1073741502 })],
    [
      "MXC reports a warning with otherwise valid proof",
      async (f) => reply(f.marker, { warnings: ["network policy was not applied"] }),
    ],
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

  it.each([
    ["null", () => null],
    ["undefined", () => undefined],
    ["a string", () => "missing reply"],
    ["exitCode null", (f) => reply(f.marker, { exitCode: null })],
    ["exitCode string", (f) => reply(f.marker, { exitCode: "0" })],
    ["exitCode NaN", (f) => reply(f.marker, { exitCode: Number.NaN })],
    ["exitCode fractional", (f) => reply(f.marker, { exitCode: 0.5 })],
    ["stdout Buffer", (f) => reply(f.marker, { stdout: Buffer.from(f.marker) })],
    ["timedOut missing", (f) => reply(f.marker, { timedOut: undefined })],
    ["timedOut numeric", (f) => reply(f.marker, { timedOut: 0 })],
    ["warnings missing", (f) => reply(f.marker, { warnings: undefined })],
    ["warnings not an array", (f) => reply(f.marker, { warnings: null })],
    ["warnings item numeric", (f) => reply(f.marker, { warnings: [1] })],
    ["an error object", () => ({ error: "native run failed" })],
    ["an array", () => []],
  ] satisfies [string, (files: ProofFiles) => unknown][])(
    "reports outcome not known for a malformed reply with %s",
    async (_title, malformed) => {
      expect(
        await runWindows(
          fake({
            run: async (request) => {
              const files = await proofFiles(request);
              await writeFile(files.inside, "x");
              return malformed(files) as never;
            },
          }),
        ),
      ).toMatchObject(unknown);
      expect(await readdir(command.scratch)).toEqual([]);
    },
  );

  it.each([
    "outside parent replaced by a file",
    "outside parent replaced by a link",
    "outside parent removed",
    "config read denied",
  ] as const)("reports outcome not known when the host check fails with %s", async (scenario) => {
    expect(
      await runWindows(
        fake({
          run: async (request) => {
            const files = await proofFiles(request);
            await writeFile(files.inside, "x");
            if (scenario === "config read denied") {
              vi.mocked(fs.open).mockRejectedValueOnce(
                Object.assign(new Error("access denied"), { code: "EACCES" }),
              );
            } else {
              const check = dirname(files.outside);
              await rm(check, { recursive: true });
              if (scenario === "outside parent replaced by a file") await writeFile(check, "x");
              if (scenario === "outside parent replaced by a link") {
                await mkdir(join(root, "other-check"));
                await symlink(join(root, "other-check"), check, "junction");
              }
            }
            return reply(scenario === "outside parent replaced by a file" ? "" : files.marker);
          },
        }),
      ),
    ).toMatchObject(unknown);
    expect(await readdir(command.scratch)).toEqual([]);
  });

  it("reports an unanswered run as outcome not known at the host deadline, keeps cleanup and retries", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timer = vi.spyOn(globalThis, "setTimeout");
    const call = signal();
    const stalled = runWindows(
      fake({
        run: async (request) => {
          const files = await proofFiles(request);
          vi.mocked(fs.rm).mockImplementation((path, options) =>
            path === files.temp ? Promise.reject(new Error("busy")) : nativeFs.rm(path, options),
          );
          call.notify(files.temp);
          return new Promise<never>(() => {});
        },
      }),
      { ...command, timeoutMs: 300 },
    );
    const temp = await call.promise;
    expect(timer).toHaveBeenCalledWith(expect.any(Function), 2_300);
    const finished = vi.fn();
    void stalled.then(finished);
    await vi.advanceTimersByTimeAsync(2_299);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await stalled).toMatchObject({ ...unknown, cleanup: { failed: [temp] } });
    expect(await runWindows()).toMatchObject({ ok: true });
    expect(await readdir(command.scratch)).toEqual([temp.split(sep).at(-1)]);
    await nativeFs.rm(temp, { recursive: true });
    expect(await readdir(command.scratch)).toEqual([]);
  }, 3_000);

  it.each([
    ["verified", (f: ProofFiles) => reply(`${f.marker}out\n`), { ok: true, data: "out\n" }],
    [
      "failed",
      (f: ProofFiles) => reply(f.marker, { exitCode: 1, stderr: "fatal: x" }),
      { ok: false, code: 1, error: "fatal: x" },
    ],
    [
      "timed out",
      (f: ProofFiles) => reply(f.marker, { timedOut: true, exitCode: 1 }),
      { ok: false, code: null, error: "Git timed out." },
    ],
    ["not proven", () => reply("no marker"), notProven],
    [
      "native rejection",
      () => {
        throw new Error("native execution failed");
      },
      unknown,
    ],
  ] as const)("keeps the cleanup report when a run is %s", async (_state, make, outcome) => {
    let temp = "";
    const result = await runWindows(
      fake({
        run: async (request) => {
          const files = await proofFiles(request);
          temp = files.temp;
          await writeFile(files.inside, "x");
          vi.mocked(fs.rm).mockImplementation((path, options) =>
            path === temp ? Promise.reject(new Error("busy")) : nativeFs.rm(path, options),
          );
          return make(files);
        },
      }),
    );
    expect(result).toMatchObject({
      ...outcome,
      afterExit: "not-known",
      cleanup: { failed: [temp] },
    });
  });

  it("keeps the cleanup report on a probe refusal after allocation", async () => {
    const run = vi.fn(passingRun);
    let temp: string | undefined;
    const result = await runWindows(
      fake({
        probe: (request) => {
          temp = request.environment?.TEMP;
          vi.mocked(fs.rm).mockImplementation((path, options) =>
            path === temp ? Promise.reject(new Error("busy")) : nativeFs.rm(path, options),
          );
          return { error: "PSEC is not enabled" };
        },
        run,
      }),
    );
    expect(result).toEqual({
      ok: false,
      refused: "mxc-unavailable",
      error: "PSEC is not enabled",
      code: null,
      cleanup: { failed: [temp] },
    });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([97, 98, 99, -1073741502])(
    "honors Git's exit code %i after an LF proof",
    async (exitCode) => {
      expect(
        await runWindows(
          fake({
            run: async (request) => {
              const files = await proofFiles(request);
              await writeFile(files.inside, "x");
              return reply(files.marker.replace("\r\n", "\n"), { exitCode });
            },
          }),
        ),
      ).toEqual({ ok: false, error: `exit ${exitCode}`, code: exitCode, afterExit: "not-known" });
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
    expect(
      await runWindows(
        fake({
          run: async () => {
            throw new Error("native execution failed");
          },
        }),
      ),
    ).toMatchObject(unknown);
    expect(await runWindows()).toMatchObject({ ok: true });
    expect(await readdir(command.scratch)).toEqual([]);
  });

  it.each(credentialKinds)("keeps no part of a %s where an error is cut", async (kind) => {
    for (const text of splitAt(500, kind, "fatal: ")) {
      const failed = await runWindows(
        fake({
          run: async (request) => ({
            ...(await passingRun(request)),
            exitCode: 128,
            stderr: `${text}\r\n`,
          }),
        }),
      );
      expect(failed).toMatchObject({ code: 128, error: expect.stringMatching(/^fatal: x/u) });
      expect(showsCredential(failed)).toBe(false);
      const refused = await runWindows(fake({ probe: () => ({ error: text }) }));
      expect(refused).toMatchObject({ refused: "mxc-unavailable" });
      expect(showsCredential(refused)).toBe(false);
    }
  });

  it("rejects another run's proof and keeps three concurrent requests distinct", async () => {
    const ready = signal();
    const runs = ["owner", "borrower", "third"];
    const paths: string[] = [];
    const ids: Array<string | undefined> = [];
    const results = await Promise.all(
      runs.map((role) =>
        runWindows(
          fake({
            run: async (request) => {
              const files = await proofFiles(request);
              paths.push(files.temp, files.outside);
              ids.push(request.containerName);
              await writeFile(files.inside, "x");
              if (role === "owner") ready.notify(files.marker);
              const marker = role === "borrower" ? await ready.promise : files.marker;
              return reply(marker.replace("\r\n", "\n") + role);
            },
          }),
        ),
      ),
    );
    expect(results).toEqual([
      { ok: true, data: "owner", afterExit: "not-known" },
      expect.objectContaining(notProven),
      { ok: true, data: "third", afterExit: "not-known" },
    ]);
    expect(new Set(ids).size).toBe(3);
    expect(new Set(paths).size).toBe(6);
    expect(await readdir(command.scratch)).toEqual([]);
  });
});

it.skipIf(process.platform === "win32")(
  "preserves the complete Seatbelt request with the Windows switch off or on",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "spi-seatbelt-request-")));
    const command: ConfinedCommand = {
      binary: "/opt/homebrew/Cellar/git/2.50.0/bin/git",
      args: ["--no-pager", "commit", "--message", "--a 'quoted' message ‘q’"],
      clone: join(root, "clone"),
      worktree: join(root, "work tree 'q'"),
      scratch: join(root, "scratch"),
      readonlyPaths: [root],
      env: { PATH: "/usr/bin:/bin", HOME: "/home/operator", TMPDIR: "/old-temp" },
      timeoutMs: 4000,
    };
    try {
      await Promise.all([
        mkdir(join(command.clone, ".git"), { recursive: true }),
        mkdir(command.worktree),
        mkdir(command.scratch),
      ]);
      const capture = async () => {
        let request: ContainerRequest | undefined;
        const result = await runConfined(
          command,
          async () => ({
            getPlatformSupport: () => ({ isSupported: true, availableMethods: ["seatbelt"] }),
            run: async (value) => {
              request = value;
              const marker = /spi-confined-[0-9a-f-]{36}:EPERM/u.exec(value.command)?.[0];
              return {
                stdout: `${marker}\nout\n`,
                stderr: "",
                exitCode: 0,
                timedOut: false,
                warnings: [],
              };
            },
          }),
          "darwin",
        );
        expect(result).toEqual({ ok: true, data: "out\n", afterExit: "not-known" });
        return JSON.stringify(request)
          .replaceAll(root, "<root>")
          .replace(/spi-confined-[0-9a-f-]{36}/gu, "spi-confined-<id>")
          .replace(/(run|check)-[A-Za-z0-9]{6}/gu, "$1-<id>");
      };
      vi.stubEnv(windowsConfinementSwitch, undefined);
      const off = await capture();
      vi.stubEnv(windowsConfinementSwitch, "1");
      expect(await capture()).toBe(off);
      expect(off).toMatchInlineSnapshot(
        `"{"containment":{"type":"seatbelt","config":{"guiAccess":false,"nestedPty":false,"keychainAccess":false}},"filesystem":{"readwritePaths":["<root>/scratch/run-<id>","<root>/work tree 'q'","<root>/clone/.git"],"readonlyPaths":["<root>","<root>/clone","<root>/clone/.git/hooks","<root>/clone/.git/config","<root>/work tree 'q'/.git"]},"network":{"egress":{"default":"deny"},"ingress":{"default":"deny","hostLoopback":"deny"}},"environment":{"PATH":"/usr/bin:/bin","HOME":"/home/operator","TMPDIR":"<root>/scratch/run-<id>","TMP":"<root>/scratch/run-<id>","TEMP":"<root>/scratch/run-<id>"},"workingDirectory":"<root>/work tree 'q'","timeoutMs":4000,"command":"/bin/sh -c 'denied=$( { printf x > '\\\\''<root>/scratch/check-<id>/outside'\\\\''; } 2>&1 ) && exit 97; case $denied in *'\\\\''<root>/scratch/check-<id>/outside: Operation not permitted'\\\\'') ;; *) exit 98 ;; esac; printf '\\\\''%s\\\\n'\\\\'' '\\\\''spi-confined-<id>:EPERM'\\\\''; exec '\\\\''/opt/homebrew/Cellar/git/2.50.0/bin/git'\\\\'' '\\\\''--no-pager'\\\\'' '\\\\''commit'\\\\'' '\\\\''--message'\\\\'' '\\\\''--a '\\\\''\\\\'\\\\'''\\\\''quoted'\\\\''\\\\'\\\\'''\\\\'' message ‘q’'\\\\'''"}"`,
      );
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);
