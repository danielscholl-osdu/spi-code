// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative } from "node:path";
import { inspect } from "node:util";
import type { CopilotClientOptions, SessionEvent } from "@microsoft/copilot-sdk";
import { modelOutputRedactor } from "@spi-code/threads";
import { createToolInstaller } from "@spi-code/tools";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { turns } from "../../test/traces/relations.js";
import { readTrace } from "../../test/traces/trace.js";
import { ghAuthToken } from "../env/shell-environment.js";
import * as toolEnvironment from "../env/tool-environment.js";
import { HostExec } from "../exec/host-exec.js";
import { createConversationBackend } from "../process/conversation.js";
import { probeCopilotSeat } from "../setup/seat.js";
import { CopilotThreadAdapter } from "../threads/adapter.js";
import {
  buildAuthEnvironment,
  buildClientOptions,
  buildSessionOptions,
  CopilotRuntime,
  listModelsWithToken,
  resolveRuntimePath,
  streamTurn,
  stubToolSource,
  unpackRuntimePath,
} from "./runtime.js";
import { linkWindowsPackages } from "./sandbox.js";
import { unlinkWindowsPackages } from "./windows-packages.js";

const fake = vi.hoisted(() => ({
  configs: [] as ReturnType<typeof buildClientOptions>[],
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue([]),
  forceStop: vi.fn().mockResolvedValue(undefined),
  rpcAvailable: vi.fn().mockReturnValue(true),
  ping: vi.fn().mockResolvedValue({}),
  quota: vi.fn().mockResolvedValue({ quotaSnapshots: {} }),
  createSession: vi.fn().mockRejectedValue(new Error("session stub")),
  resumeSession: vi.fn().mockRejectedValue(new Error("resume stub")),
  list: vi.fn().mockResolvedValue({ models: [] }),
  construct: vi.fn(),
}));

vi.mock("@microsoft/copilot-sdk", async (original) => ({
  ...(await original<typeof import("@microsoft/copilot-sdk")>()),
  CopilotClient: class {
    constructor(config: CopilotClientOptions) {
      fake.construct(config);
      if (config.runtime?.kind === "spawned-stdio")
        fake.configs.push({ ...config, runtime: config.runtime });
    }
    start = fake.start;
    stop = fake.stop;
    forceStop = fake.forceStop;
    createSession = fake.createSession;
    resumeSession = fake.resumeSession;
    getAuthStatus = async () => ({ isAuthenticated: true });
    get rpc() {
      if (!fake.rpcAvailable()) throw new Error("Client is not connected.");
      return {
        models: { list: fake.list },
        account: { getQuota: fake.quota },
        ping: fake.ping,
      };
    }
  },
}));

vi.mock("../env/shell-environment.js", async (original) => ({
  ...(await original<typeof import("../env/shell-environment.js")>()),
  captureLoginShellPath: async () => ({ path: "", captured: true, failures: [] }),
}));

vi.mock("./sandbox.js", async (original) => {
  const actual = await original<typeof import("./sandbox.js")>();
  return { ...actual, linkWindowsPackages: vi.fn(actual.linkWindowsPackages) };
});

vi.mock("./windows-packages.js", async (original) => {
  const actual = await original<typeof import("./windows-packages.js")>();
  return { ...actual, unlinkWindowsPackages: vi.fn(actual.unlinkWindowsPackages) };
});

const linkSpy = vi.mocked(linkWindowsPackages);
const unlinkSpy = vi.mocked(unlinkWindowsPackages);
const { linkWindowsPackages: actualLink } =
  await vi.importActual<typeof import("./sandbox.js")>("./sandbox.js");

function confinedRuntime(prefix: string) {
  return threadRuntime(prefix, "win32", "1");
}

async function threadRuntime(
  prefix: string,
  platform: NodeJS.Platform,
  confinement: string | undefined,
) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const appDataDir = join(root, "thread-runtime");
  const realLocal = join(root, "real-local");
  await mkdir(join(realLocal, "Packages"), { recursive: true });
  const workspace = { tempPath: join(root, "temp") };
  await mkdir(workspace.tempPath);
  const restore = pretendPlatform(platform, realLocal, confinement);
  const runtime = new CopilotRuntime(
    { appDataDir, capturedPath: "", cliPath: join(root, "copilot-runtime") },
    async () => "token",
  );
  return {
    runtime,
    workspace,
    options: { onPermissionRequest: stubToolSource.onPermissionRequest },
    linked: () => packagesLinked(appDataDir),
    target: join(realLocal, "Packages"),
    async [Symbol.asyncDispose]() {
      vi.useRealTimers();
      restore();
      await runtime.stop().catch(() => {});
      await rm(root, { recursive: true, force: true });
    },
  };
}

function pretendPlatform(platform: NodeJS.Platform, realLocal: string, confinement?: string) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform });
  vi.stubEnv("LOCALAPPDATA", realLocal);
  vi.stubEnv("SPI_CODE_WINDOWS_CONFINEMENT", confinement);
  return () => {
    vi.unstubAllEnvs();
    if (descriptor) Object.defineProperty(process, "platform", descriptor);
  };
}

async function packagesLinked(appDataDir: string): Promise<boolean> {
  const link = join(appDataDir, "copilot", "home", "AppData", "Local", "Packages");
  return (await lstat(link).catch(() => undefined))?.isSymbolicLink() === true;
}

function openedThread() {
  return {
    sessionId: "thread",
    on: () => () => {},
    getEvents: async () => [],
    disconnect: async () => {},
    rpc: { options: { update: async () => ({ success: true }) } },
  };
}

describe("Copilot runtime boundary", () => {
  it("resolves only the archive path segment to its unpacked sibling on both platforms", () => {
    expect(unpackRuntimePath("/App/Resources/app.asar/node_modules/runtime")).toBe(
      "/App/Resources/app.asar.unpacked/node_modules/runtime",
    );
    expect(unpackRuntimePath("C:\\App\\resources\\app.asar\\node_modules\\runtime.exe")).toBe(
      "C:\\App\\resources\\app.asar.unpacked\\node_modules\\runtime.exe",
    );
    for (const path of [
      "/dev/node_modules/runtime",
      "/App/Resources/app.asar.unpacked/node_modules/runtime",
      "/app.asar-backup/node_modules/runtime",
    ])
      expect(unpackRuntimePath(path)).toBe(path);
  });

  beforeEach(() => {
    vi.resetAllMocks();
    fake.start.mockResolvedValue(undefined);
    fake.stop.mockResolvedValue([]);
    fake.forceStop.mockResolvedValue(undefined);
    fake.rpcAvailable.mockReturnValue(true);
    fake.ping.mockResolvedValue({});
    fake.quota.mockResolvedValue({ quotaSnapshots: {} });
    fake.createSession.mockRejectedValue(new Error("session stub"));
    fake.resumeSession.mockRejectedValue(new Error("resume stub"));
    fake.list.mockResolvedValue({ models: [] });
    fake.configs.length = 0;
  });

  it.each(["normal", "sentinel"] as const)(
    "uses the %s managed PATH for auth, the runtime child and HostExec",
    async (builder) => {
      const root = await mkdtemp(join(tmpdir(), "spicode-shared-env-"));
      const appDataDir = join(root, "app");
      const ghBin = join(appDataDir, "tools", "gh", "2.83.0", "bin");
      const glabBin = join(appDataDir, "tools", "glab", "1.0.0", "bin");
      const shellBin = join(root, "shell-bin");
      const capturedPath = [shellBin, ghBin].join(delimiter);
      const env = {
        PATH: "foreign",
        KUBECONFIG: "foreign",
        AZURE_CONFIG_DIR: "foreign",
        GH_TOKEN: "obviously-fake-inherited-token",
        GITHUB_TOKEN: "obviously-fake-inherited-token",
        COPILOT_GITHUB_TOKEN: "obviously-fake-inherited-token",
      };
      const installer = {
        binDir: async (tool: string) =>
          tool === "gh" ? ghBin : tool === "glab" ? glabBin : undefined,
      };
      const options = { appDataDir, capturedPath, installer, env };
      const runtime = new CopilotRuntime(options, async () => "obviously-fake-sdk-token");
      const createEnvironment = toolEnvironment.createManagedToolEnvironment;
      const shared = vi.spyOn(toolEnvironment, "createManagedToolEnvironment");
      const expected = {
        PATH:
          builder === "sentinel"
            ? join(root, "shared-builder-only")
            : [ghBin, glabBin, shellBin].join(delimiter),
        KUBECONFIG:
          builder === "sentinel"
            ? join(root, "shared-builder-config")
            : join(appDataDir, "kube", "config"),
        AZURE_CONFIG_DIR: join(appDataDir, "azure"),
      };
      if (builder === "sentinel") {
        shared.mockImplementation(async (options) => ({
          ...(await createEnvironment(options)),
          ...expected,
        }));
      }
      try {
        await mkdir(appDataDir);
        const legacyConfig = join(appDataDir, "kubeconfig");
        await writeFile(legacyConfig, "legacy configuration fixture");
        const authEnv = await buildAuthEnvironment(options);
        const result = await new HostExec({
          appData: appDataDir,
          capturedPath,
          installer,
          env,
        }).runJSON(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"]);
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error(result.error);
        await runtime.start();
        for (const actual of [authEnv, result.data]) {
          expect(actual).toMatchObject(expected);
          for (const token of ["GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN"]) {
            expect(actual).not.toHaveProperty(token);
          }
        }
        const runtimeEnv = fake.configs.at(-1)?.runtime.env;
        expect(runtimeEnv?.PATH).toEqual(expected.PATH);
        expect(runtimeEnv).not.toHaveProperty("KUBECONFIG");
        expect(runtimeEnv).not.toHaveProperty("AZURE_CONFIG_DIR");
        expect(await readFile(legacyConfig, "utf8")).toBe("legacy configuration fixture");
      } finally {
        await runtime.stop();
        shared.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "prefers managed gh over a login-shell decoy after installation without leaking credentials",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "spicode-managed-gh-"));
      const appDataDir = join(root, "app");
      const token = "gho_obviouslyFakeManagedFixture";
      const tools = await createToolInstaller(appDataDir, "darwin-arm64");
      const bin = join(appDataDir, "tools", "gh", "2.83.0", "bin");
      const logs = ["log", "info", "warn", "error", "debug"] as const;
      const spies = logs.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
      const options = {
        appDataDir,
        capturedPath: "",
        installer: tools,
        env: { GH_TOKEN: token, GITHUB_TOKEN: token, COPILOT_GITHUB_TOKEN: token },
      };
      const runtime = new CopilotRuntime(options);
      try {
        await expect(runtime.start()).rejects.toThrow("gh auth token failed.");
        await mkdir(bin, { recursive: true });
        await writeFile(
          join(bin, "gh"),
          `#!/bin/sh\n[ "$1 $2" = "auth token" ] || exit 2\n[ -z "$GH_TOKEN$GITHUB_TOKEN$COPILOT_GITHUB_TOKEN" ] || exit 3\nprintf '${token}\\n'\n`,
          { mode: 0o700 },
        );
        await symlink("2.83.0", join(appDataDir, "tools", "gh", "current"));
        expect(await tools.binDir("gh")).toBe(bin);
        await runtime.start();
        expect(fake.configs.at(-1)?.github?.token).toBe(token);
        const pathBin = join(root, "shell-bin");
        const decoyToken = "gho_obviouslyFakeLoginShellDecoy";
        await mkdir(pathBin);
        await writeFile(join(pathBin, "gh"), `#!/bin/sh\nprintf '${decoyToken}\\n'\n`, {
          mode: 0o700,
        });
        options.capturedPath = pathBin;
        await runtime.listModels();
        expect(fake.list).toHaveBeenLastCalledWith({ gitHubToken: token });
        const authEnv = await buildAuthEnvironment(options);
        expect(authEnv.PATH?.split(delimiter)).toEqual([bin, pathBin]);
        expect(inspect(authEnv)).not.toContain(token);
        expect(inspect(authEnv)).not.toContain(decoyToken);
        expect(inspect(fake.configs.at(-1)?.runtime.env)).not.toContain(token);
        fake.createSession.mockResolvedValueOnce({ disconnect: vi.fn() });
        fake.list.mockResolvedValueOnce({ models: [{ id: "seat-model" }] });
        expect(await probeCopilotSeat(options)).toEqual({
          kind: "seat-ok",
          models: ["seat-model"],
        });
        const backend = await createConversationBackend(
          { appDataDir, capturedPath: "", installer: tools },
          false,
          () => {},
        );
        try {
          expect(await backend.models()).toEqual({
            models: [],
            account: "not known",
            usage: "not known",
          });
          expect(fake.configs.at(-1)?.github?.token).toBe(token);
          expect(fake.configs.at(-1)?.runtime.env?.PATH?.split(delimiter)).toEqual([bin]);
        } finally {
          await backend.stop();
        }
        fake.list.mockRejectedValueOnce(new Error(`SDK failed with ${token}`));
        const error: unknown = await runtime.listModels().catch((error: unknown) => error);
        expect(error).toBeInstanceOf(Error);
        expect(inspect(error, { depth: null })).not.toContain(token);
        expect(inspect(error, { depth: null })).toContain("[redacted]");
        await writeFile(
          join(bin, "gh"),
          `#!/bin/sh\nprintf '${token}'; printf '${token}' >&2; exit 1\n`,
          { mode: 0o700 },
        );
        const authError: unknown = await runtime.listModels().catch((error: unknown) => error);
        expect(authError).toBeInstanceOf(Error);
        expect(inspect(authError, { depth: null })).not.toContain(token);
        expect(inspect(authError)).toContain("gh auth token failed.");
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      } finally {
        await runtime.stop();
        for (const spy of spies) spy.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32").each(["runtime", "seat"])(
    "%s uses the github.com credential instead of an enterprise default",
    async (consumer) => {
      const root = await mkdtemp(join(tmpdir(), "spicode-gh-host-"));
      const token = "gho_obviouslyFakeGithubComAccount";
      const enterpriseToken = "gho_obviouslyFakeEnterpriseAccount";
      const options = {
        appDataDir: join(root, "app"),
        capturedPath: root,
        env: { GH_HOST: "enterprise.example.test" },
      };
      try {
        await writeFile(
          join(root, "gh"),
          `#!/bin/sh\n[ "$1 $2" = "auth token" ] || exit 2\n[ -z "$GH_HOST" ] || exit 3\ncase "$3 $4" in\n  "--hostname github.com") printf '${token}\\n';;\n  " "|"--hostname enterprise.example.test") printf '${enterpriseToken}\\n';;\n  *) exit 4;;\nesac\n`,
          { mode: 0o700 },
        );
        const authEnv = await buildAuthEnvironment(options);
        expect(await ghAuthToken(authEnv, { hostname: "enterprise.example.test" })).toBe(
          enterpriseToken,
        );
        if (consumer === "seat") {
          fake.createSession.mockResolvedValueOnce({ disconnect: vi.fn() });
          fake.list.mockResolvedValueOnce({ models: [{ id: "seat-model" }] });
          expect(await probeCopilotSeat(options)).toEqual({
            kind: "seat-ok",
            models: ["seat-model"],
          });
        } else {
          const runtime = new CopilotRuntime(options);
          try {
            await runtime.listModels();
          } finally {
            await runtime.stop();
          }
        }
        expect(fake.configs[0]?.github?.token).toBe(token);
        expect(fake.list).toHaveBeenLastCalledWith({ gitHubToken: token });
        for (const secret of [token, enterpriseToken]) {
          expect(inspect(authEnv)).not.toContain(secret);
          expect(inspect(fake.configs[0]?.runtime.env)).not.toContain(secret);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "falls back to the login-shell gh when the managed current pointer is a regular file",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "spicode-torn-gh-"));
      const appDataDir = join(root, "app");
      const shellBin = join(root, "shell-bin");
      const token = "gho_obviouslyFakeLoginShellFallback";
      const logs = ["log", "info", "warn", "error", "debug"] as const;
      const spies = logs.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
      try {
        const managed = join(appDataDir, "tools", "gh");
        await mkdir(join(managed, "2.83.0", "bin"), { recursive: true });
        await writeFile(join(managed, "2.83.0", "bin", "gh"), "#!/bin/sh\nexit 9\n", {
          mode: 0o700,
        });
        await writeFile(join(managed, "current"), "2.83.0");
        await mkdir(shellBin);
        await writeFile(
          join(shellBin, "gh"),
          `#!/bin/sh\n[ "$1 $2" = "auth token" ] || exit 2\nprintf '${token}\\n'\n`,
          { mode: 0o700 },
        );
        const options = {
          appDataDir,
          capturedPath: shellBin,
          installer: await createToolInstaller(appDataDir, "darwin-arm64"),
        };
        expect(await options.installer.binDir("gh")).toBeUndefined();
        expect((await buildAuthEnvironment(options)).PATH).toBe(shellBin);
        const runtime = new CopilotRuntime(options);
        try {
          await runtime.start();
        } finally {
          await runtime.stop();
        }
        expect(fake.configs[0]?.github?.token).toBe(token);
        expect(inspect(fake.configs[0]?.runtime.env)).not.toContain(token);
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      } finally {
        for (const spy of spies) spy.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["", "dummy\0secret", "dummy secret", "dummy\nsecret", "dummy\u007fsecret"])(
    "rejects malformed credentials before SDK construction without echoing them",
    async (token) => {
      const runtime = new CopilotRuntime(
        { appDataDir: "/tmp/spicode", capturedPath: "/bin" },
        async () => token,
      );
      await expect(runtime.start()).rejects.toThrow("Invalid GitHub credential");
      expect(fake.construct).not.toHaveBeenCalled();
      for (const action of [() => runtime.listModels(), () => runtime.createSession()]) {
        await expect(action()).rejects.toThrow("Invalid GitHub credential");
      }
      expect(fake.configs).toEqual([]);
    },
  );

  it("passes only the scrubbed environment to gh behind the default token reader", async () => {
    const ghRunner = vi.fn().mockResolvedValue("dummy-valid-secret");
    const bin = join("/tmp/spicode", "tools", "gh", "2.83.0", "bin");
    const installer = { binDir: vi.fn().mockResolvedValue(bin) };
    const runtime = new CopilotRuntime(
      {
        appDataDir: "/tmp/spicode",
        capturedPath: "/bin",
        installer,
        env: {
          GH_TOKEN: "stray",
          gh_token: "stray",
          Gh_ToKeN: "stray",
          GITHUB_TOKEN: "stray",
          github_token: "stray",
          COPILOT_GITHUB_TOKEN: "stray",
          Copilot_Github_Token: "stray",
        },
      },
      undefined,
      stubToolSource,
      ghRunner,
    );
    await runtime.start();
    await runtime.listModels();
    await expect(runtime.createSession()).rejects.toThrow("session stub");
    expect(ghRunner).toHaveBeenCalledTimes(3);
    expect(installer.binDir).toHaveBeenCalledTimes(6);
    expect(installer.binDir).toHaveBeenCalledWith("gh");
    expect(installer.binDir).toHaveBeenCalledWith("glab");
    expect(fake.configs[0]?.runtime.env?.PATH?.split(delimiter)).toEqual([bin, "/bin"]);
    for (const [env, options] of ghRunner.mock.calls) {
      expect(options).toEqual({ hostname: "github.com", timeoutMs: 5000 });
      expect(env.PATH?.split(delimiter)).toEqual([bin, "/bin"]);
      expect(Object.keys(env).map((key) => key.toUpperCase())).not.toEqual(
        expect.arrayContaining(["GH_TOKEN"]),
      );
      for (const key of Object.keys(env)) {
        expect(["GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN"]).not.toContain(
          key.toUpperCase(),
        );
      }
    }
    await runtime.stop();
  });

  it.each(["start", "listModels", "createSession"] as const)(
    "%s resolves the managed gh path once per operation and refreshes it after restart",
    async (operation) => {
      const firstBin = join("/tmp/spicode", "tools", "gh", "first", "bin");
      const secondBin = join("/tmp/spicode", "tools", "gh", "second", "bin");
      const ghBins = [firstBin, secondBin, firstBin];
      const installer = {
        binDir: vi.fn(async (tool: string) => (tool === "gh" ? ghBins.shift() : undefined)),
      };
      const ghRunner = vi
        .fn()
        .mockResolvedValueOnce("first-fixture")
        .mockResolvedValueOnce("second-fixture")
        .mockResolvedValueOnce("first-fixture");
      fake.createSession.mockResolvedValue({});
      const runtime = new CopilotRuntime(
        {
          appDataDir: "/tmp/spicode",
          capturedPath: "/bin",
          installer,
          env: { HOME: "/operator", GH_TOKEN: "stray" },
        },
        undefined,
        stubToolSource,
        ghRunner,
      );
      try {
        for (const [index, bin] of [firstBin, secondBin, firstBin].entries()) {
          if (index === 2) await runtime.reset();
          await runtime[operation]();
          expect(installer.binDir).toHaveBeenCalledTimes((index + 1) * 2);
          expect(installer.binDir).toHaveBeenNthCalledWith(index * 2 + 1, "gh");
          expect(installer.binDir).toHaveBeenLastCalledWith("glab");
          expect(ghRunner.mock.calls[index]?.[0]).toMatchObject({
            PATH: [bin, "/bin"].join(delimiter),
            HOME: "/operator",
          });
          expect(fake.configs[index]?.runtime.env?.PATH).toBe([bin, "/bin"].join(delimiter));
          expect(fake.configs[index]?.runtime.env?.HOME).not.toBe("/operator");
          expect(fake.configs[index]?.github?.token).toBe(
            index === 1 ? "second-fixture" : "first-fixture",
          );
        }
      } finally {
        await runtime.stop();
      }
    },
  );

  it.each(["construct", "start", "list", "session", "stream"] as const)(
    "recursively redacts credential-bearing %s errors and keeps originals private",
    async (phase) => {
      const token = "dummy-secret-token";
      const leaf = new Error(`leaf ${token}`, { cause: { message: token, stack: token } });
      const original = new AggregateError(
        [leaf, { cause: new Error(token) }, token],
        `aggregate ${token}`,
        { cause: new Error(token) },
      );
      const fail = () => {
        throw original;
      };
      const session = {
        on: vi.fn().mockReturnValue(vi.fn()),
        sendAndWait: vi.fn().mockRejectedValue(original),
      };
      const runtime = new CopilotRuntime(
        { appDataDir: "/tmp/spicode", capturedPath: "/bin" },
        async () => token,
      );
      let action: () => Promise<unknown>;
      if (phase === "construct") {
        fake.construct.mockImplementationOnce(fail);
        action = () => runtime.start();
      } else if (phase === "start") {
        fake.start.mockRejectedValueOnce(original);
        fake.stop.mockResolvedValueOnce([leaf]);
        action = () => runtime.start();
      } else {
        await runtime.start();
        if (phase === "list") {
          fake.list.mockRejectedValueOnce(original);
          action = () => runtime.listModels();
        } else if (phase === "session") {
          fake.createSession.mockRejectedValueOnce(original);
          action = () => runtime.createSession();
        } else {
          fake.createSession.mockResolvedValueOnce(session);
          const opened = await runtime.createSession();
          action = () => streamTurn(opened, "hello", () => {});
        }
      }
      const result = await action().then(
        () => {
          throw new Error("Expected a failure.");
        },
        (error: unknown) => error,
      );
      expect(result).toBeInstanceOf(AggregateError);
      expect(inspect(result, { depth: null })).not.toContain(token);
      expect(inspect(result, { depth: null })).toContain("[redacted]");
      expect(original.message).toContain(token);
      expect(leaf.message).toContain(token);
      await runtime.stop();
    },
  );
  it("bounds runtime credentials while retaining an old session's redaction snapshot", async () => {
    const session = {
      on: vi.fn().mockReturnValue(vi.fn()),
      sendAndWait: vi.fn().mockRejectedValue(new Error("failed with first-secret")),
    };
    fake.createSession.mockResolvedValueOnce(session);
    const readToken = vi
      .fn()
      .mockResolvedValueOnce("first-secret")
      .mockResolvedValueOnce("second-secret")
      .mockResolvedValueOnce("third-secret");
    const runtime = new CopilotRuntime(
      { appDataDir: "/tmp/spicode", capturedPath: "/bin" },
      readToken,
    );
    const opened = await runtime.createSession();
    await runtime.listModels();
    await runtime.listModels();
    expect(Reflect.get(runtime, "tokens")).toEqual(new Set(["second-secret", "third-secret"]));
    await expect(streamTurn(opened, "hello", () => {})).rejects.toThrow("failed with [redacted]");
    await runtime.stop();
  });

  it("starts the platform runtime explicitly over stdio in isolated empty mode", () => {
    const cliPath = resolveRuntimePath();
    expect(isAbsolute(cliPath)).toBe(true);
    expect(cliPath).toContain("prebuilds");
    const options = buildClientOptions({
      appDataDir: "/tmp/spicode-app",
      cliPath,
      capturedPath: "/usr/bin:/bin",
      env: {
        HOME: "/tmp/operator",
        GH_TOKEN: "stray",
        github_token: "stray",
        COPILOT_GITHUB_TOKEN: "stray",
        COPILOT_SDK_AUTH_TOKEN: "stray",
        COPILOT_TELEMETRY_DISABLED: "false",
        COPILOT_AUTO_UPDATE: "true",
        copilot_telemetry_disabled: "false",
        copilot_auto_update: "true",
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://example.invalid",
        GITHUB_PAT_TOKEN: "stray",
        AZURE_CONFIG_DIR: "/operator/azure",
        ARM_CLIENT_SECRET: "stray",
        SSH_AUTH_SOCK: "/operator/ssh",
        GIT_CONFIG_VALUE_0: "operator-helper",
        SPI_CANARY: "stray",
      },
    });
    expect(options).toMatchObject({
      runtime: {
        kind: "spawned-stdio",
        path: cliPath,
        baseDirectory: join("/tmp/spicode-app", "copilot"),
        workingDirectory: "/tmp/spicode-app",
      },
      mode: "empty",
      github: { useLoggedInUser: false },
      observability: { logLevel: "none" },
    });
    expect(options.observability).not.toHaveProperty("telemetry");
    expect(options.runtime.env).not.toHaveProperty("GH_TOKEN");
    expect(options.runtime.env).not.toHaveProperty("github_token");
    expect(options.runtime.env).not.toHaveProperty("COPILOT_GITHUB_TOKEN");
    expect(options).not.toHaveProperty("github.token");
    expect(options.runtime.env).not.toHaveProperty("COPILOT_SDK_AUTH_TOKEN");
    expect(options.runtime.env).not.toHaveProperty("GITHUB_PAT_TOKEN");
    expect(options.runtime.env).not.toHaveProperty("AZURE_CONFIG_DIR");
    expect(options.runtime.env).not.toHaveProperty("ARM_CLIENT_SECRET");
    expect(options.runtime.env).not.toHaveProperty("SSH_AUTH_SOCK");
    expect(options.runtime.env).not.toHaveProperty("SPI_CANARY");
    expect(options.runtime.env).not.toHaveProperty("copilot_telemetry_disabled");
    expect(options.runtime.env).not.toHaveProperty("copilot_auto_update");
    expect(options.runtime.env).not.toHaveProperty("OTEL_EXPORTER_OTLP_ENDPOINT");
    expect(options.runtime.env).toMatchObject({
      COPILOT_TELEMETRY_DISABLED: "true",
      COPILOT_AUTO_UPDATE: "false",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "",
    });
  });

  it("fails with the existing SDK startup error for a missing explicit executable", async () => {
    const root = await mkdtemp(join(tmpdir(), "spicode-missing-runtime-"));
    const cliPath = join(root, "missing-runtime");
    const { CopilotClient } =
      await vi.importActual<typeof import("@microsoft/copilot-sdk")>("@microsoft/copilot-sdk");
    const options = buildClientOptions({ appDataDir: root, capturedPath: "", cliPath });
    const client = new CopilotClient(options);
    try {
      await expect(client.start()).rejects.toThrow(`Copilot CLI not found at ${cliPath}.`);
    } finally {
      await client.forceStop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("isolates every runtime home without mutating the caller or process environment", () => {
    const before = { ...process.env };
    const names = [
      "HOME",
      "USERPROFILE",
      "XDG_CACHE_HOME",
      "XDG_CONFIG_HOME",
      "XDG_STATE_HOME",
      "XDG_DATA_HOME",
      "LOCALAPPDATA",
      "APPDATA",
      "COPILOT_HOME",
    ];
    const env = Object.fromEntries(
      [...names, "HOMEDRIVE", "HOMEPATH", "HomeDrive", "HomePath"].flatMap((name) => [
        [name, "/operator"],
        [name.toLowerCase(), "/operator-lowercase"],
      ]),
    );
    const original = { ...env };
    const appDataDir = join(tmpdir(), "spicode-app");
    const options = buildClientOptions({
      appDataDir,
      capturedPath: "/bin",
      env,
    });
    for (const name of names) {
      const path = options.runtime.env?.[name];
      expect(path).toBeDefined();
      expect(isAbsolute(path ?? "")).toBe(true);
      expect(relative(appDataDir, path ?? "").startsWith("..")).toBe(false);
      expect(options.runtime.env).not.toHaveProperty(name.toLowerCase());
    }
    expect(Object.keys(options.runtime.env ?? {}).map((name) => name.toUpperCase())).not.toEqual(
      expect.arrayContaining(["HOMEDRIVE"]),
    );
    expect(Object.keys(options.runtime.env ?? {}).map((name) => name.toUpperCase())).not.toEqual(
      expect.arrayContaining(["HOMEPATH"]),
    );
    expect(env).toEqual(original);
    expect(process.env).toEqual(before);
  });

  it.skipIf(process.platform === "win32").each(["runtime", "seat"])(
    "%s reads the default credential through a fake gh with the real home and config",
    async (consumer) => {
      const root = await mkdtemp(join(tmpdir(), "spicode-gh-home-"));
      const home = join(root, "operator");
      const config = join(root, "operator-config");
      const appDataDir = join(root, "app-data");
      try {
        await mkdir(home);
        await mkdir(config);
        await writeFile(join(home, "token"), "home-token");
        await writeFile(join(config, "token"), "config-token");
        await writeFile(
          join(root, "gh"),
          '#!/bin/sh\n[ "$1 $2" = "auth token" ] || exit 1\n[ "$(cat "$HOME/token")" = "home-token" ] || exit 2\ncat "$XDG_CONFIG_HOME/token"\n',
          { mode: 0o700 },
        );
        const options = {
          appDataDir,
          capturedPath: [root, "/usr/bin", "/bin"].join(delimiter),
          env: { ...process.env, HOME: home, XDG_CONFIG_HOME: config, GH_TOKEN: "stray" },
          installer: await createToolInstaller(appDataDir, "darwin-arm64"),
        };
        expect(await options.installer.binDir("gh")).toBeUndefined();
        if (consumer === "seat") {
          fake.createSession.mockResolvedValueOnce({ disconnect: vi.fn() });
          fake.list.mockResolvedValueOnce({ models: [{ id: "seat-model" }] });
          expect(await probeCopilotSeat(options)).toEqual({
            kind: "seat-ok",
            models: ["seat-model"],
          });
        } else {
          const runtime = new CopilotRuntime(options);
          try {
            await runtime.start();
          } finally {
            await runtime.stop();
          }
        }
        expect(fake.configs[0]?.github?.token).toBe("config-token");
        expect(fake.configs[0]?.runtime.env?.HOME).not.toBe(home);
        expect(fake.configs[0]?.runtime.env?.XDG_CONFIG_HOME).not.toBe(config);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("builds streaming sessions with explicit tool definitions and permission handling", () => {
    const definitions = [{ name: "fixture" }];
    expect(buildSessionOptions({ ...stubToolSource, tools: definitions }, "chosen")).toEqual({
      model: "chosen",
      github: { telemetryEnabled: false },
      events: { streaming: true },
      tools: { availableTools: [], definitions },
      permissions: { onRequest: stubToolSource.onPermissionRequest },
    });
  });

  it("never uses a tokenless or cached model listing, including after account switches", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ models: ["first"] })
      .mockRejectedValueOnce(new Error("unauthorized"))
      .mockResolvedValueOnce({ models: ["first-again"] });
    const client = { rpc: { models: { list } } };
    expect(await listModelsWithToken(client, "first")).toEqual({ models: ["first"] });
    await expect(listModelsWithToken(client, "invalid")).rejects.toThrow("unauthorized");
    expect(await listModelsWithToken(client, "first")).toEqual({ models: ["first-again"] });
    expect(list.mock.calls).toEqual([
      [{ gitHubToken: "first" }],
      [{ gitHubToken: "invalid" }],
      [{ gitHubToken: "first" }],
    ]);
  });

  it("drops the warm client on token changes and wires policy without the unfit provider", async () => {
    let token = "real";
    const runtime = new CopilotRuntime(
      { appDataDir: "/tmp/spicode", capturedPath: "/bin" },
      async () => token,
    );
    await runtime.start();
    await runtime.listModelCatalog();
    expect(fake.quota).toHaveBeenCalledWith({ gitHubToken: "real" });
    await expect(runtime.createSession()).rejects.toThrow("session stub");
    expect(fake.createSession.mock.calls[0]?.[0]).not.toHaveProperty("github.tokenProvider");
    expect(fake.createSession.mock.calls[0]?.[0]).toMatchObject({
      tools: { availableTools: [] },
      permissions: { onRequest: stubToolSource.onPermissionRequest },
    });
    token = "invalid";
    fake.list.mockRejectedValueOnce(new Error("unauthorized"));
    await expect(runtime.listModels()).rejects.toThrow("unauthorized");
    token = "real";
    await runtime.listModels();
    expect(fake.configs.map((config) => config.github?.token)).toEqual(["real", "invalid", "real"]);
    expect(fake.stop).toHaveBeenCalledTimes(2);
    expect(fake.list.mock.calls).toEqual([
      [{ gitHubToken: "real" }],
      [{ gitHubToken: "invalid" }],
      [{ gitHubToken: "real" }],
    ]);
    await runtime.stop();
    expect(fake.stop).toHaveBeenCalledTimes(3);
  });

  it("requires a workspace on resume and rotates the client before a turn on another account", async () => {
    const root = await mkdtemp(join(tmpdir(), "spicode-thread-auth-"));
    const tempPath = join(root, "thread-temp");
    const workspace = { tempPath };
    const opened = {
      sessionId: "thread",
      on: vi.fn(() => () => {}),
      getEvents: vi.fn(async () => []),
      abort: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      send: vi.fn(async () => "message"),
      rpc: {
        options: { update: vi.fn(async () => ({ success: true })) },
        tools: { initializeAndValidate: vi.fn().mockRejectedValue(new Error("no preflight")) },
      },
    };
    const resumed = { ...opened, disconnect: vi.fn(async () => {}) };
    let token = "first";
    const runtime = new CopilotRuntime(
      { appDataDir: join(root, "app"), capturedPath: "/bin" },
      async () => token,
    );
    const permission = stubToolSource.onPermissionRequest;
    try {
      await mkdir(tempPath);
      await expect(
        runtime.openThreadSession(
          { tempPath: "" },
          { resumeId: "thread", onPermissionRequest: permission },
        ),
      ).rejects.toThrow("absolute workspace paths");
      expect(fake.resumeSession).not.toHaveBeenCalled();

      fake.createSession.mockResolvedValueOnce(opened);
      const thread = await runtime.openThreadSession(workspace, {
        onPermissionRequest: permission,
      });
      expect(fake.configs.at(-1)).not.toHaveProperty("github.token");
      expect(fake.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          github: { token: "first", telemetryEnabled: false },
          permissions: {
            sandbox: expect.objectContaining({ enabled: true, allowBypass: false }),
            onRequest: expect.any(Function),
          },
        }),
      );
      token = "second";
      await expect(thread.send({ prompt: "Ask" })).rejects.toThrow("Reopen");
      expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "session-released" });
      expect(opened.send).not.toHaveBeenCalled();
      expect(fake.stop).toHaveBeenCalledOnce();

      fake.resumeSession.mockResolvedValueOnce(resumed);
      await runtime.openThreadSession(workspace, {
        resumeId: "thread",
        onPermissionRequest: permission,
      });
      expect(fake.configs.map((config) => config.github?.token)).toEqual([undefined, undefined]);
      expect(fake.resumeSession).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({
          github: { token: "second", telemetryEnabled: false },
          continuePendingWork: false,
          permissions: {
            sandbox: expect.objectContaining({ enabled: true, allowBypass: false }),
            onRequest: expect.any(Function),
          },
        }),
      );
    } finally {
      await runtime.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a refreshed token out of a session's errors, and gives a released one none", async () => {
    const root = await mkdtemp(join(tmpdir(), "spicode-refreshed-error-"));
    let token = "first-secret";
    let reading = Promise.resolve();
    const runtime = new CopilotRuntime(
      { appDataDir: join(root, "app"), capturedPath: "" },
      async () => {
        await reading;
        return token;
      },
    );
    const setCredentials = vi.fn(async () => ({ success: true, copilotUserResolved: true }));
    const send = vi.fn().mockRejectedValue(new Error("first-secret, second-secret, third-secret"));
    fake.createSession.mockResolvedValueOnce({
      sessionId: "thread",
      on: () => () => {},
      getEvents: async () => [],
      disconnect: async () => {},
      send,
      rpc: {
        options: { update: async () => ({ success: true }) },
        gitHubAuth: { setCredentials, getStatus: async () => ({ login: "octo" }) },
      },
    });
    try {
      const thread = await runtime.openThreadSession(
        { tempPath: root },
        { onPermissionRequest: stubToolSource.onPermissionRequest },
      );
      for (const next of ["second-secret", "third-secret"]) {
        token = next;
        setCredentials.mockRejectedValueOnce(new Error(`Could not use ${next}`));
        const refused = await thread.send({ prompt: "Ask" }).catch((error: unknown) => error);
        expect(refused).toMatchObject({ message: expect.stringContaining("nothing was sent") });
        expect(inspect(refused, { depth: null })).not.toContain(next);
      }
      expect(send).not.toHaveBeenCalled();
      await expect(thread.send({ prompt: "Ask" })).rejects.toThrow(
        "[redacted], [redacted], [redacted]",
      );
      expect(setCredentials).toHaveBeenCalledTimes(3);

      token = "fourth-secret";
      let read = () => {};
      reading = new Promise((resolve) => {
        read = resolve;
      });
      const late = expect(thread.send({ prompt: "Ask" })).rejects.toThrow("Reopen");
      const released = thread.release();
      read();
      await Promise.all([late, released]);
      expect(setCredentials).toHaveBeenCalledTimes(3);
      expect(fake.stop).not.toHaveBeenCalled();
    } finally {
      await runtime.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["idle", "credential change", "app stop", "idle with failed force stop"] as const)(
    "reports repeated SDK detach errors and force-stops on %s",
    async (entry) => {
      const root = await mkdtemp(join(tmpdir(), "spicode-shutdown-"));
      let credential = "first";
      const runtime = new CopilotRuntime(
        { appDataDir: root, capturedPath: "" },
        async () => credential,
      );
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      const reportError = vi.spyOn(console, "error").mockImplementation(() => {});
      const disconnect = vi.fn().mockRejectedValue(new Error("detach failed"));
      const opened = {
        sessionId: "thread",
        on: () => () => {},
        getEvents: async () => [],
        disconnect,
        rpc: { options: { update: async () => ({ success: true }) } },
      };
      const workspace = { tempPath: root };
      const options = { onPermissionRequest: stubToolSource.onPermissionRequest };
      const forceFails = entry === "idle with failed force stop";
      fake.createSession.mockResolvedValueOnce(opened);
      fake.stop.mockResolvedValueOnce([new Error("Failed to disconnect session after 3 attempts")]);
      if (forceFails) fake.forceStop.mockRejectedValueOnce(new Error("Could not stop the runtime"));
      try {
        const thread = await runtime.openThreadSession(workspace, options);
        if (entry === "idle" || forceFails) {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          await thread.release();
          await vi.advanceTimersByTimeAsync(30_000);
          if (forceFails) {
            expect(reportError).toHaveBeenCalledExactlyOnceWith("Copilot runtime shutdown failed.");
          } else {
            expect(reportError).not.toHaveBeenCalled();
          }
        } else if (entry === "credential change") {
          credential = "second";
          fake.resumeSession.mockResolvedValueOnce({ ...opened, disconnect: async () => {} });
          await expect(
            runtime.openThreadSession(workspace, { ...options, resumeId: "thread" }),
          ).resolves.toMatchObject({ sessionId: "thread", connected: true });
          expect(fake.resumeSession).toHaveBeenCalledWith(
            "thread",
            expect.objectContaining({
              github: { token: "second", telemetryEnabled: false },
            }),
          );
          expect(fake.forceStop.mock.invocationCallOrder[0]).toBeLessThan(
            fake.start.mock.invocationCallOrder[1] ?? 0,
          );
        } else {
          await expect(runtime.stop()).resolves.toBeUndefined();
        }
        expect(thread.connected).toBe(false);
        expect(fake.stop).toHaveBeenCalledOnce();
        expect(fake.forceStop).toHaveBeenCalledOnce();
        expect(warning).toHaveBeenCalledExactlyOnceWith(
          "Copilot runtime could not shut down cleanly. Forcing it to stop.",
        );
      } finally {
        vi.useRealTimers();
        warning.mockRestore();
        reportError.mockRestore();
        await runtime.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("reads a rejected SDK stop as an unclean shutdown and force-stops", async () => {
    const root = await mkdtemp(join(tmpdir(), "spicode-stop-rejection-"));
    const runtime = new CopilotRuntime({ appDataDir: root, capturedPath: "" }, async () => "token");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    fake.stop.mockRejectedValueOnce(new Error("stop failed"));
    try {
      await runtime.start();
      await runtime.stop();
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        "Copilot runtime could not shut down cleanly. Forcing it to stop.",
      );
      expect(fake.forceStop).toHaveBeenCalledOnce();
    } finally {
      warning.mockRestore();
      await runtime.stop().catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["idle", "credential change", "app stop"] as const)(
    "bounds a stalled graceful shutdown on %s before retiring the process",
    async (entry) => {
      const root = await mkdtemp(join(tmpdir(), "spicode-stalled-shutdown-"));
      let credential = "first";
      const runtime = new CopilotRuntime(
        { appDataDir: root, capturedPath: "" },
        async () => credential,
      );
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      let finishStop: (errors: Error[]) => void = () => {};
      let finishDetach: () => void = () => {};
      fake.stop.mockImplementationOnce(
        () =>
          new Promise<Error[]>((resolve) => {
            finishStop = resolve;
          }),
      );
      const opened = {
        sessionId: "thread",
        on: () => () => {},
        getEvents: async () => [],
        disconnect:
          entry === "app stop"
            ? () =>
                new Promise<void>((resolve) => {
                  finishDetach = resolve;
                })
            : async () => {},
        rpc: { options: { update: async () => ({ success: true }) } },
      };
      const workspace = { tempPath: root };
      const options = { onPermissionRequest: stubToolSource.onPermissionRequest };
      const reopen = () => runtime.openThreadSession(workspace, { ...options, resumeId: "thread" });
      fake.createSession.mockResolvedValueOnce(opened);
      fake.resumeSession.mockResolvedValueOnce({ ...opened, disconnect: async () => {} });
      try {
        const thread = await runtime.openThreadSession(workspace, options);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        if (entry === "idle") {
          await thread.release();
          await vi.advanceTimersByTimeAsync(30_000);
        }
        if (entry === "credential change") credential = "second";
        const operation = entry === "app stop" ? runtime.stop() : reopen();
        const settled = vi.fn();
        void operation.then(settled, settled);
        await vi.waitFor(() => expect(fake.stop).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(4000);
        expect(fake.forceStop).toHaveBeenCalledOnce();
        expect(thread.connected).toBe(false);
        expect(warning).toHaveBeenCalledWith(
          "Copilot runtime could not shut down cleanly. Forcing it to stop.",
        );
        await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
        if (entry === "app stop") {
          await expect(operation).resolves.toBeUndefined();
          expect(fake.start).toHaveBeenCalledOnce();
        } else {
          await expect(operation).resolves.toMatchObject({ sessionId: "thread", connected: true });
          expect(fake.start).toHaveBeenCalledTimes(2);
          expect(fake.forceStop.mock.invocationCallOrder[0]).toBeLessThan(
            fake.start.mock.invocationCallOrder[1] ?? 0,
          );
        }
      } finally {
        finishStop([]);
        finishDetach();
        vi.useRealTimers();
        warning.mockRestore();
        await runtime.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["rejects", "stalls"] as const)(
    "keeps ownership after a force stop %s and retires it before reopening",
    async (failure) => {
      const root = await mkdtemp(join(tmpdir(), "spicode-force-shutdown-"));
      let credential = "first";
      const runtime = new CopilotRuntime(
        { appDataDir: root, capturedPath: "" },
        async () => credential,
      );
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      const opened = {
        sessionId: "thread",
        on: () => () => {},
        getEvents: async () => [],
        disconnect: async () => {},
        rpc: { options: { update: async () => ({ success: true }) } },
      };
      let running = 0;
      fake.start.mockImplementation(async () => {
        expect(running).toBe(0);
        running++;
      });
      fake.createSession.mockResolvedValueOnce(opened);
      fake.resumeSession.mockResolvedValueOnce(opened);
      fake.stop.mockResolvedValueOnce([new Error("Runtime did not exit")]);
      let finishForce: () => void = () => {};
      if (failure === "rejects") {
        fake.forceStop.mockRejectedValueOnce(new Error("Force stop failed"));
      } else {
        fake.forceStop.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishForce = resolve;
            }),
        );
      }
      fake.forceStop.mockImplementation(async () => {
        running--;
      });
      const workspace = { tempPath: root };
      const options = { onPermissionRequest: stubToolSource.onPermissionRequest };
      const reopen = () => runtime.openThreadSession(workspace, { ...options, resumeId: "thread" });
      try {
        const thread = await runtime.openThreadSession(workspace, options);
        credential = "second";
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const attempt = reopen();
        const outcome = vi.fn();
        void attempt.then(outcome, outcome);
        await vi.waitFor(() => expect(fake.forceStop).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(12_000);
        expect(outcome).toHaveBeenCalledOnce();
        await expect(attempt).rejects.toThrow("Copilot runtime shutdown");
        expect(thread.connected).toBe(false);
        expect(running).toBe(1);
        expect(fake.resumeSession).not.toHaveBeenCalled();
        await expect(reopen()).resolves.toMatchObject({ sessionId: "thread", connected: true });
        expect(fake.forceStop).toHaveBeenCalledTimes(2);
        expect(running).toBe(1);
      } finally {
        finishForce();
        vi.useRealTimers();
        warning.mockRestore();
        await runtime.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("rejects acquire and reopen queued behind app stop without starting another process", async () => {
    const root = await mkdtemp(join(tmpdir(), "spicode-stop-queue-"));
    const readToken = vi.fn().mockResolvedValue("token");
    const runtime = new CopilotRuntime({ appDataDir: root, capturedPath: "" }, readToken);
    const opened = {
      sessionId: "thread",
      on: () => () => {},
      getEvents: async () => [],
      disconnect: async () => {},
      rpc: { options: { update: async () => ({ success: true }) } },
    };
    fake.createSession.mockResolvedValueOnce(opened);
    fake.resumeSession.mockResolvedValueOnce(opened);
    let finishStop: (errors: Error[]) => void = () => {};
    fake.stop.mockImplementationOnce(
      () =>
        new Promise<Error[]>((resolve) => {
          finishStop = resolve;
        }),
    );
    try {
      const workspace = { tempPath: root };
      const options = { onPermissionRequest: stubToolSource.onPermissionRequest };
      const thread = await runtime.openThreadSession(workspace, options);
      const stopping = runtime.stop();
      await vi.waitFor(() => expect(fake.stop).toHaveBeenCalledOnce());
      const afterStop = Promise.allSettled([
        runtime.start(),
        runtime.openThreadSession(workspace, { ...options, resumeId: "thread" }),
      ]);
      finishStop([]);
      await stopping;
      expect(await afterStop).toMatchObject([
        { status: "rejected", reason: { message: "Copilot runtime is stopped." } },
        { status: "rejected", reason: { message: "Copilot runtime is stopped." } },
      ]);
      expect(thread.connected).toBe(false);
      expect(readToken).toHaveBeenCalledOnce();
      expect(fake.start).toHaveBeenCalledOnce();
      expect(fake.resumeSession).not.toHaveBeenCalled();
    } finally {
      finishStop([]);
      await runtime.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["win32", "1", true],
    ["win32", undefined, false],
    ["darwin", "1", false],
  ] as const)(
    "on %s with the switch %s, links Packages only during an open session: %s",
    async (platform, confinement, linked) => {
      const root = await mkdtemp(join(tmpdir(), "spicode-packages-link-"));
      const appDataDir = join(root, "thread-runtime");
      const realLocal = join(root, "real-local");
      const canary = join(realLocal, "Packages", "app", "canary.txt");
      await mkdir(join(realLocal, "Packages", "app"), { recursive: true });
      await writeFile(canary, "kept");
      const restore = pretendPlatform(platform, realLocal, confinement);
      const runtime = new CopilotRuntime(
        { appDataDir, capturedPath: "", cliPath: join(root, "copilot-runtime") },
        async () => "token",
      );
      const workspace = { tempPath: join(root, "temp") };
      const options = { onPermissionRequest: stubToolSource.onPermissionRequest };
      const linkedNow = () => packagesLinked(appDataDir);
      try {
        await mkdir(workspace.tempPath);
        await expect(linkedNow()).resolves.toBe(false);
        fake.createSession.mockResolvedValueOnce(openedThread());
        const thread = await runtime.openThreadSession(workspace, options);
        await expect(linkedNow()).resolves.toBe(linked);
        expect(linkSpy).toHaveBeenCalledTimes(linked ? 1 : 0);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        await thread.release();
        await expect(linkedNow()).resolves.toBe(false);
        expect(fake.stop).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(fake.stop).toHaveBeenCalledOnce();
        await vi.waitFor(async () => expect(await linkedNow()).toBe(false));
        vi.useRealTimers();

        fake.createSession.mockResolvedValueOnce(openedThread());
        await runtime.openThreadSession(workspace, options);
        await expect(linkedNow()).resolves.toBe(linked);
        await runtime.reset();
        await expect(linkedNow()).resolves.toBe(false);

        fake.createSession.mockRejectedValueOnce(new Error("session stub"));
        await expect(runtime.openThreadSession(workspace, options)).rejects.toThrow("session stub");
        await expect(linkedNow()).resolves.toBe(false);
        await runtime.stop();
        await expect(linkedNow()).resolves.toBe(false);
        await expect(readFile(canary, "utf8")).resolves.toBe("kept");
      } finally {
        vi.useRealTimers();
        restore();
        await runtime.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("unlinks Packages during runtime shutdown before the client finishes stopping", async () => {
    await using confined = await confinedRuntime("spicode-packages-shutdown-");
    const { runtime, workspace, options } = confined;
    const canary = join(confined.target, "canary.txt");
    await writeFile(canary, "kept");
    fake.createSession.mockResolvedValueOnce(openedThread());
    const thread = await runtime.openThreadSession(workspace, options);
    await expect(confined.linked()).resolves.toBe(true);
    let finish = () => {};
    fake.stop.mockImplementationOnce(
      () =>
        new Promise<Error[]>((resolve) => {
          finish = () => resolve([]);
        }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stopping = runtime.stop();
    try {
      expect(unlinkSpy).toHaveBeenCalledOnce();
      await unlinkSpy.mock.results[0]?.value;
      await expect(confined.linked()).resolves.toBe(false);
      expect(fake.forceStop).not.toHaveBeenCalled();
      expect(thread.connected).toBe(false);
    } finally {
      finish();
      await stopping;
    }
    await expect(readFile(canary, "utf8")).resolves.toBe("kept");
  });

  it("keeps Packages linked until the last session is released", async () => {
    await using confined = await confinedRuntime("spicode-packages-last-release-");
    const { runtime, workspace, options } = confined;
    fake.createSession
      .mockResolvedValueOnce(openedThread())
      .mockResolvedValueOnce({ ...openedThread(), sessionId: "other-thread" });
    const first = await runtime.openThreadSession(workspace, options);
    const second = await runtime.openThreadSession(workspace, options);
    await first.release();
    await expect(confined.linked()).resolves.toBe(true);
    await second.release();
    await expect(confined.linked()).resolves.toBe(false);
    expect(fake.stop).not.toHaveBeenCalled();
  });

  it("unlinks a Packages link made after the app began to stop, before the stop ends", async () => {
    const root = await mkdtemp(join(tmpdir(), "spicode-packages-stop-"));
    const appDataDir = join(root, "thread-runtime");
    const realLocal = join(root, "real-local");
    await mkdir(join(realLocal, "Packages"), { recursive: true });
    const restore = pretendPlatform("win32", realLocal, "1");
    const runtime = new CopilotRuntime(
      { appDataDir, capturedPath: "", cliPath: join(root, "copilot-runtime") },
      async () => "token",
    );
    let finishStop: (errors: Error[]) => void = () => {};
    fake.stop.mockImplementationOnce(
      () =>
        new Promise<Error[]>((resolve) => {
          finishStop = resolve;
        }),
    );
    let stopping: Promise<void> | undefined;
    linkSpy.mockImplementationOnce(async (...args) => {
      const link = await actualLink(...args);
      stopping = runtime.stop();
      return link;
    });
    try {
      const workspace = { tempPath: join(root, "temp") };
      await mkdir(workspace.tempPath);
      await expect(
        runtime.openThreadSession(workspace, {
          onPermissionRequest: stubToolSource.onPermissionRequest,
        }),
      ).rejects.toThrow("Copilot runtime is stopped.");
      expect(linkSpy).toHaveBeenCalledOnce();
      expect(fake.stop).toHaveBeenCalledOnce();
      await expect(packagesLinked(appDataDir)).resolves.toBe(false);
      expect(fake.createSession).not.toHaveBeenCalled();
    } finally {
      finishStop([]);
      await stopping;
      restore();
      await runtime.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("unlinks Packages when a thread open fails and still retires the idle runtime", async () => {
    await using confined = await confinedRuntime("spicode-packages-failed-open-");
    const { runtime, workspace, options } = confined;
    fake.createSession.mockResolvedValueOnce(openedThread());
    const thread = await runtime.openThreadSession(workspace, options);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await thread.release();
    fake.createSession.mockRejectedValueOnce(new Error("session stub"));
    await expect(runtime.openThreadSession(workspace, options)).rejects.toThrow("session stub");
    await expect(confined.linked()).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fake.stop).toHaveBeenCalledOnce();
    await vi.waitFor(async () => expect(await confined.linked()).toBe(false));
  });

  it("does not unlink Packages while another open is linking", async () => {
    await using confined = await confinedRuntime("spicode-packages-concurrent-open-");
    const { runtime, workspace, options } = confined;
    let failFirst = (_error: unknown) => {};
    const firstSession = new Promise<ReturnType<typeof openedThread>>((_resolve, reject) => {
      failFirst = reject;
    });
    fake.createSession
      .mockImplementationOnce(() => firstSession)
      .mockResolvedValueOnce(openedThread());
    const firstOpen = runtime.openThreadSession(workspace, options);
    firstOpen.catch(() => {});
    await vi.waitFor(() => expect(fake.createSession).toHaveBeenCalledOnce());
    let resumeLink = () => {};
    const pausedLink = new Promise<void>((resolve) => {
      resumeLink = resolve;
    });
    linkSpy.mockImplementationOnce(async (...args) => {
      await pausedLink;
      return actualLink(...args);
    });
    const secondOpen = runtime.openThreadSession(workspace, options);
    let second: Awaited<typeof secondOpen> | undefined;
    try {
      await vi.waitFor(() => expect(linkSpy).toHaveBeenCalledTimes(2));
      failFirst(new Error("first open failed"));
      await expect(firstOpen).rejects.toThrow("first open failed");
      expect(unlinkSpy).not.toHaveBeenCalled();
      resumeLink();
      second = await secondOpen;
      await expect(confined.linked()).resolves.toBe(true);
    } finally {
      resumeLink();
      second ??= await secondOpen.catch(() => undefined);
      if (second) await second.release();
    }
  });

  it("unlinks the Packages link when a failed opening proof force-stops the client", async () => {
    await using confined = await confinedRuntime("spicode-packages-forced-");
    const { runtime, workspace, options } = confined;
    const canary = join(confined.target, "canary.txt");
    await writeFile(canary, "kept");
    fake.createSession.mockResolvedValueOnce({
      ...openedThread(),
      disconnect: async () => {
        throw new Error("disconnect stub");
      },
      rpc: {
        options: {
          update: async () => {
            throw new Error("update stub");
          },
        },
      },
    });
    await expect(runtime.openThreadSession(workspace, options)).rejects.toThrow("update stub");
    expect(fake.forceStop).toHaveBeenCalledOnce();
    await expect(confined.linked()).resolves.toBe(false);
    await expect(readFile(canary, "utf8")).resolves.toBe("kept");
    fake.createSession.mockResolvedValueOnce(openedThread());
    await runtime.openThreadSession(workspace, options);
    expect(fake.start).toHaveBeenCalledTimes(2);
    await expect(confined.linked()).resolves.toBe(true);
  });

  it("on confined Windows, retires the client 30 s after a rejected open, so a retry starts another", async () => {
    await using confined = await confinedRuntime("spicode-packages-rejected-open-");
    const { runtime, workspace, options } = confined;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fake.createSession.mockRejectedValueOnce(new Error("session stub"));
    await expect(runtime.openThreadSession(workspace, options)).rejects.toThrow("session stub");
    await expect(confined.linked()).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fake.stop).toHaveBeenCalledOnce();
    await vi.waitFor(async () => expect(await confined.linked()).toBe(false));
    fake.createSession.mockResolvedValueOnce(openedThread());
    await runtime.openThreadSession(workspace, options);
    expect(fake.construct).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["darwin", "1"],
    ["win32", undefined],
  ] as const)(
    "on %s with the switch %s, a retry 30 s after a rejected open reuses the client",
    async (platform, confinement) => {
      await using unconfined = await threadRuntime("spicode-rejected-open-", platform, confinement);
      const { runtime, workspace, options } = unconfined;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fake.createSession.mockRejectedValueOnce(new Error("session stub"));
      await expect(runtime.openThreadSession(workspace, options)).rejects.toThrow("session stub");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fake.stop).not.toHaveBeenCalled();
      fake.createSession.mockResolvedValueOnce(openedThread());
      await runtime.openThreadSession(workspace, options);
      expect(fake.construct).toHaveBeenCalledOnce();
      expect(fake.start).toHaveBeenCalledOnce();
      expect(linkSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["darwin", "1"],
    ["win32", undefined],
  ] as const)(
    "on %s with the switch %s, a failed opening proof force-stops the client and a retry reuses it",
    async (platform, confinement) => {
      await using unconfined = await threadRuntime("spicode-forced-", platform, confinement);
      const { runtime, workspace, options } = unconfined;
      fake.createSession.mockResolvedValueOnce({
        ...openedThread(),
        disconnect: async () => {
          throw new Error("disconnect stub");
        },
        rpc: {
          options: {
            update: async () => {
              throw new Error("update stub");
            },
          },
        },
      });
      await expect(runtime.openThreadSession(workspace, options)).rejects.toThrow("update stub");
      expect(fake.forceStop).toHaveBeenCalledOnce();
      fake.createSession.mockResolvedValueOnce(openedThread());
      await runtime.openThreadSession(workspace, options);
      expect(fake.construct).toHaveBeenCalledOnce();
      expect(fake.start).toHaveBeenCalledOnce();
    },
  );

  it("does not finish stopping while the Packages link is still being made", async () => {
    await using confined = await confinedRuntime("spicode-packages-paused-");
    const { runtime, workspace, options } = confined;
    let resume = () => {};
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    linkSpy.mockImplementationOnce(async (...args) => {
      await paused;
      return actualLink(...args);
    });
    const opening = runtime.openThreadSession(workspace, options);
    opening.catch(() => {});
    await vi.waitFor(() => expect(linkSpy).toHaveBeenCalledOnce());
    let stopped = false;
    const stopping = runtime.stop().then(() => {
      stopped = true;
      return confined.linked();
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stopped).toBe(false);
    resume();
    await expect(stopping).resolves.toBe(false);
    await expect(linkSpy.mock.results[0]?.value).resolves.toBeDefined();
    await expect(opening).rejects.toThrow("Copilot runtime is stopped.");
    expect(fake.createSession).not.toHaveBeenCalled();
  });

  it("keeps a failed Packages unlink pending until a later stop removes the link", async () => {
    await using confined = await confinedRuntime("spicode-packages-pending-");
    const { runtime, workspace, options } = confined;
    fake.createSession.mockResolvedValueOnce(openedThread());
    await runtime.openThreadSession(workspace, options);
    unlinkSpy.mockRejectedValueOnce(new Error("Copilot's Packages link could not be removed."));
    await expect(runtime.stop()).rejects.toThrow("Copilot's Packages link could not be removed.");
    await expect(confined.linked()).resolves.toBe(true);
    await expect(runtime.stop()).resolves.toBeUndefined();
    await expect(confined.linked()).resolves.toBe(false);
  });

  it("resolves a stop whose retry removed the link its first unlink left", async () => {
    await using confined = await confinedRuntime("spicode-packages-retried-");
    const { runtime, workspace, options } = confined;
    let resume = () => {};
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    linkSpy.mockImplementationOnce(async (...args) => {
      await paused;
      return actualLink(...args);
    });
    unlinkSpy.mockRejectedValueOnce(new Error("first unlink stub"));
    const opening = runtime.openThreadSession(workspace, options);
    opening.catch(() => {});
    await vi.waitFor(() => expect(linkSpy).toHaveBeenCalledOnce());
    const stopping = runtime.stop();
    resume();
    await expect(stopping).resolves.toBeUndefined();
    expect(unlinkSpy).toHaveBeenCalledTimes(2);
    await expect(unlinkSpy.mock.results[0]?.value).rejects.toThrow("first unlink stub");
    await expect(confined.linked()).resolves.toBe(false);
    await expect(opening).rejects.toThrow();
    expect(fake.createSession).not.toHaveBeenCalled();
  });

  it.each(["win32", "darwin"] as const)(
    "with the switch unset on %s, settles stop as soon as the client's retirement settles",
    async (platform) => {
      await using unset = await threadRuntime("spicode-stop-ticks-", platform, undefined);
      let settle = () => {};
      const retirement = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const internals = unset.runtime as unknown as { stopClient: () => Promise<void> };
      internals.stopClient = () => retirement;
      const order: string[] = [];
      const stopping = unset.runtime.stop().then(() => order.push("stop"));
      const reference = retirement
        .finally(() => {})
        .catch(() => {})
        .then(() => order.push("reference"));
      settle();
      await Promise.all([stopping, reference]);
      expect(order).toEqual(["stop", "reference"]);
    },
  );

  it("force-stops on quit while an unrelated SDK request holds the queue", async () => {
    const runtime = new CopilotRuntime(
      { appDataDir: "/tmp/spicode", capturedPath: "" },
      async () => "token",
    );
    let finishListing = () => {};
    fake.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishListing = () => resolve({ models: [] });
        }),
    );
    fake.stop.mockReturnValueOnce(new Promise(() => {}));
    using warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const listing = runtime.listModels();
    await vi.waitFor(() => expect(fake.list).toHaveBeenCalledOnce());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stopped = vi.fn();
    const stopping = runtime.stop();
    void stopping.then(stopped, stopped);
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(fake.forceStop).toHaveBeenCalledOnce();
      expect(stopped).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(warning).toHaveBeenCalledOnce();
    } finally {
      finishListing();
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.all([listing, stopping]);
      vi.useRealTimers();
    }
  });

  it("quit during an in-flight graceful retirement reaches force-stop within the quit bound", async () => {
    const runtime = new CopilotRuntime(
      { appDataDir: "/tmp/spicode", capturedPath: "" },
      async () => "token",
    );
    await runtime.start();
    fake.stop.mockReturnValueOnce(new Promise(() => {}));
    using warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const resetting = runtime.reset();
      void resetting.catch(() => {});
      await vi.waitFor(() => expect(fake.stop).toHaveBeenCalledOnce());
      const stopped = vi.fn();
      void runtime.stop().then(stopped, stopped);
      await vi.advanceTimersByTimeAsync(600);
      expect(fake.forceStop).toHaveBeenCalledOnce();
      expect(stopped).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(warning).toHaveBeenCalledOnce();
    } finally {
      await vi.advanceTimersByTimeAsync(5000);
      vi.useRealTimers();
    }
  });

  it("quit during a hung startup ends the open before the startup deadline", async () => {
    const runtime = new CopilotRuntime(
      { appDataDir: "/tmp/spicode", capturedPath: "" },
      async () => "token",
    );
    let finishStart = () => {};
    fake.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishStart = resolve;
        }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const settled = vi.fn();
      const starting = runtime.start();
      void starting.catch(settled);
      await vi.waitFor(() => expect(fake.start).toHaveBeenCalledOnce());
      await runtime.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "Copilot runtime is stopped." }),
      );
      expect(fake.stop.mock.calls.length + fake.forceStop.mock.calls.length).toBeGreaterThan(0);
      finishStart();
      await vi.advanceTimersByTimeAsync(0);
      await expect(runtime.start()).rejects.toThrow("Copilot runtime is stopped.");
      expect(fake.start).toHaveBeenCalledOnce();
    } finally {
      finishStart();
      await vi.advanceTimersByTimeAsync(15_000);
      vi.useRealTimers();
    }
  });

  it.each([
    ["release", "resolves"],
    ["release", "rejects"],
    ["release", "stalls"],
    ["reopen", "resolves"],
    ["reopen", "rejects"],
    ["reopen", "stalls"],
  ] as const)("handles %s when disconnect %s", async (entry, result) => {
    const root = await mkdtemp(join(tmpdir(), "spicode-thread-detach-"));
    const runtime = new CopilotRuntime({ appDataDir: root, capturedPath: "" }, async () => "token");
    const disconnect = vi.fn(async () => {});
    if (result === "rejects") disconnect.mockRejectedValueOnce(new Error("detach failed"));
    if (result === "stalls") disconnect.mockImplementationOnce(() => new Promise(() => {}));
    const opened = {
      sessionId: "thread",
      on: () => () => {},
      getEvents: async () => [],
      disconnect,
      rpc: { options: { update: async () => ({ success: true }) } },
    };
    const otherSession = {
      ...opened,
      sessionId: "other",
      disconnect: vi.fn(async () => {}),
      send: vi.fn(async () => "other-message"),
    };
    const workspace = { tempPath: root };
    const options = { onPermissionRequest: stubToolSource.onPermissionRequest };
    const reopen = () => runtime.openThreadSession(workspace, { ...options, resumeId: "thread" });
    fake.createSession.mockResolvedValueOnce(opened).mockResolvedValueOnce(otherSession);
    fake.resumeSession.mockResolvedValueOnce({ ...opened, disconnect: async () => {} });
    try {
      const thread = await runtime.openThreadSession(workspace, options);
      const other = await runtime.openThreadSession(workspace, options);
      const releasing = entry === "release" ? thread.release() : undefined;
      const firstOpen = reopen();
      const detaching = releasing ?? firstOpen;
      const stalled = result === "stalls";
      if (stalled) {
        const finished = vi.fn();
        void detaching.then(finished, finished);
        await vi.waitFor(() => expect(disconnect).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(finished).toHaveBeenCalledOnce(), { timeout: 1500 });
      }
      await detaching;

      expect(disconnect).toHaveBeenCalledOnce();
      expect(thread.connected).toBe(false);
      expect(other.connected).toBe(!stalled);
      expect(otherSession.disconnect).toHaveBeenCalledTimes(stalled ? 1 : 0);
      expect(fake.forceStop).toHaveBeenCalledTimes(stalled ? 1 : 0);
      await expect(firstOpen).resolves.toMatchObject({ sessionId: "thread", connected: true });
      expect(fake.start).toHaveBeenCalledTimes(stalled ? 2 : 1);
      expect(fake.resumeSession).toHaveBeenCalledOnce();
      expect(fake.ping).toHaveBeenCalledTimes(entry === "reopen" && result === "rejects" ? 1 : 0);

      if (stalled) {
        await expect(other.send({ prompt: "Continue" })).rejects.toThrow("Reopen");
        expect(otherSession.send).not.toHaveBeenCalled();
      } else {
        await expect(other.send({ prompt: "Continue" })).resolves.toMatchObject({
          messageId: "other-message",
        });
      }
    } finally {
      await runtime.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    "the check ends",
    "the check ends but the session hangs",
    "the other thread's turn ends",
    "the other thread is idle",
    "the other thread is still opening",
    "no other thread is open",
    "the check had ended before",
  ] as const)("releases a session that waits for its token check when %s", async (kind) => {
    const alone = kind === "no other thread is open";
    const checked = kind === "the check had ended before";
    const opens = kind === "the other thread is still opening";
    const stops = alone || checked || kind === "the other thread is idle";
    const hangs = checked || kind === "the check ends but the session hangs";
    const root = await mkdtemp(join(tmpdir(), "spicode-unanswered-token-"));
    let token = "first-secret";
    const runtime = new CopilotRuntime({ appDataDir: root, capturedPath: "" }, async () => token);
    let answer = () => {};
    const answered = new Promise<{ success: true; copilotUserResolved: true }>((resolve) => {
      answer = () => resolve({ success: true, copilotUserResolved: true });
    });
    let create = () => {};
    const created = new Promise<void>((resolve) => {
      create = resolve;
    });
    const session = {
      sessionId: "thread",
      on: () => () => {},
      getEvents: async () => [],
      send: async () => "message",
      // The runtime takes a session's calls in turn, so this one waits for the check.
      disconnect: vi.fn(() => answered.then(() => (hangs ? new Promise(() => {}) : {}))),
      rpc: {
        options: { update: async () => ({ success: true }) },
        gitHubAuth: {
          setCredentials: vi.fn(() => answered),
          getStatus: async () => ({ login: "octo" }),
        },
      },
    };
    fake.createSession.mockResolvedValueOnce(session).mockImplementationOnce(async () => {
      if (opens) await created;
      return { ...session, sessionId: "other", disconnect: async () => {} };
    });
    fake.resumeSession.mockResolvedValueOnce({ ...session, disconnect: async () => {} });
    const workspace = { tempPath: root };
    const options = { onPermissionRequest: stubToolSource.onPermissionRequest };
    const reopen = () => runtime.openThreadSession(workspace, { ...options, resumeId: "thread" });
    try {
      const thread = await runtime.openThreadSession(workspace, options);
      let running = kind !== "the other thread is idle";
      const opening = alone
        ? undefined
        : runtime.openThreadSession(workspace, { ...options, running: () => running });
      const other = opens ? undefined : await opening;
      // Its own limit then runs on the real clock.
      if (opens) await vi.waitFor(() => expect(fake.createSession).toHaveBeenCalledTimes(2));
      token = "second-secret";
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      if (checked) {
        answer();
        await thread.send({ prompt: "Ask" });
      } else {
        const refused = expect(thread.send({ prompt: "Ask" })).rejects.toThrow("nothing was sent");
        await vi.waitFor(() => expect(session.rpc.gitHubAuth.setCredentials).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(15_000);
        await refused;
      }

      const released = thread.release();
      await vi.waitFor(() => expect(session.disconnect).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(700);
      await released;
      expect(thread.connected).toBe(false);
      expect(fake.forceStop).toHaveBeenCalledTimes(stops ? 1 : 0);
      if (opens) {
        create();
        expect((await opening)?.connected).toBe(true);
      }
      if (!other || stops) return;
      expect(other.connected).toBe(true);

      const early = expect(reopen()).rejects.toThrow("Copilot session resume timed out");
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(15_000);
      await early;
      expect(fake.resumeSession).not.toHaveBeenCalled();
      expect([fake.forceStop.mock.calls.length, other.connected]).toEqual([0, true]);

      if (kind === "the other thread's turn ends") running = false;
      const reopened = reopen();
      if (running) answer();
      await vi.advanceTimersByTimeAsync(700);
      await expect(reopened).resolves.toMatchObject({ sessionId: "thread", connected: true });
      expect(fake.resumeSession).toHaveBeenCalledOnce();
      expect(fake.forceStop).toHaveBeenCalledTimes(kind === "the check ends" ? 0 : 1);
      expect(other.connected).toBe(kind === "the check ends");
    } finally {
      vi.useRealTimers();
      answer();
      await runtime.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["missing RPC", "rejected ping", "stalled ping"] as const)(
    "reacquires on the first reopen when detach closes the connection with %s",
    async (failure) => {
      const root = await mkdtemp(join(tmpdir(), "spicode-reopen-disconnected-"));
      const runtime = new CopilotRuntime(
        { appDataDir: root, capturedPath: "" },
        async () => "token",
      );
      let closed = false;
      fake.rpcAvailable.mockImplementation(() => !(closed && failure === "missing RPC"));
      fake.start.mockImplementation(async () => {
        closed = false;
      });
      const connectionClosed = new Error("Connection is closed.");
      if (failure === "rejected ping") fake.ping.mockRejectedValueOnce(connectionClosed);
      if (failure === "stalled ping") fake.ping.mockImplementationOnce(() => new Promise(() => {}));
      const opened = {
        sessionId: "thread",
        on: () => () => {},
        getEvents: async () => [],
        disconnect: vi.fn(async () => {
          closed = true;
          throw connectionClosed;
        }),
        rpc: { options: { update: async () => ({ success: true }) } },
      };
      fake.createSession.mockResolvedValueOnce(opened);
      fake.resumeSession.mockImplementationOnce(async () => {
        if (closed) throw connectionClosed;
        return { ...opened, disconnect: async () => {} };
      });
      const workspace = { tempPath: root };
      const options = { onPermissionRequest: stubToolSource.onPermissionRequest };
      try {
        const thread = await runtime.openThreadSession(workspace, options);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const reopening = runtime.openThreadSession(workspace, { ...options, resumeId: "thread" });
        void reopening.catch(() => {});
        if (failure === "stalled ping") {
          await vi.waitFor(() => expect(fake.ping).toHaveBeenCalledOnce());
          await vi.advanceTimersByTimeAsync(600);
        }
        await expect(reopening).resolves.toMatchObject({ connected: true, sessionId: "thread" });
        expect(thread.connected).toBe(false);
        expect(fake.start).toHaveBeenCalledTimes(2);
        expect(fake.resumeSession).toHaveBeenCalledOnce();
        expect(fake.forceStop).toHaveBeenCalledOnce();
        expect(fake.forceStop.mock.invocationCallOrder[0]).toBeLessThan(
          fake.start.mock.invocationCallOrder[1] ?? 0,
        );
      } finally {
        vi.useRealTimers();
        await runtime.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("completes the next adapter turn after the first SDK detach rejects", async () => {
    const [reply] = turns(readTrace("2.0.2", "spi-tool"));
    if (!reply?.messageId) throw new Error("Missing recorded reply");
    const { messageId } = reply;
    const root = await mkdtemp(join(tmpdir(), "spicode-adapter-detach-"));
    const runtime = new CopilotRuntime({ appDataDir: root, capturedPath: "" }, async () => "token");
    const ids = new Map<string, string>();
    const adapter = new CopilotThreadAdapter(runtime, ids, modelOutputRedactor, () => {});
    const disconnect = vi.fn().mockRejectedValueOnce(new Error("detach failed"));
    const opened = {
      sessionId: "sdk-thread",
      on: () => () => {},
      getEvents: async () => [],
      disconnect,
      send: vi.fn().mockRejectedValueOnce(new Error("send failed")),
      rpc: { options: { update: async () => ({ success: true }) } },
    };
    let observe: ((event: SessionEvent) => void) | undefined;
    const send = vi.fn(async () => {
      for (const event of reply.events) observe?.(event);
      return messageId;
    });
    fake.createSession.mockResolvedValueOnce(opened);
    fake.resumeSession.mockResolvedValueOnce({
      ...opened,
      disconnect: async () => {},
      on: (listener: string | ((event: SessionEvent) => void)) => {
        if (typeof listener === "function") observe = listener;
        return () => {};
      },
      send,
    });
    const input = {
      threadId: "thread",
      thread: { scope: "program" },
      turnId: "first",
      signal: new AbortController().signal,
      workspace: { cwd: root, sandbox: { tempPath: root } },
      context: { instructions: "", attachments: [] },
      message: { prompt: "Start" },
      tools: [],
    };
    const events = {
      delta: vi.fn(),
      thinking: vi.fn(),
      toolStarted: vi.fn(),
      toolFinished: vi.fn(),
      requestApproval: vi.fn().mockResolvedValue(false),
    };
    try {
      await expect(adapter.run(input, events)).rejects.toThrow("send failed");
      expect(disconnect).toHaveBeenCalledOnce();
      const next = { ...input, turnId: "next", message: { prompt: "Continue" } };
      await expect(adapter.run(next, events)).resolves.toBeUndefined();
      expect(fake.resumeSession).toHaveBeenCalledExactlyOnceWith("sdk-thread", expect.any(Object));
      expect(send).toHaveBeenCalledExactlyOnceWith({ prompt: "Continue" });
    } finally {
      await adapter.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["open", "release"])(
    "keeps the operator's session when a transient wake stalls on %s",
    async (operation) => {
      const root = await mkdtemp(join(tmpdir(), "spicode-wake-timeout-"));
      const runtime = new CopilotRuntime(
        { appDataDir: root, capturedPath: "" },
        async () => "token",
      );
      const lateDisconnect = vi.fn(async () => {});
      const report = {
        ...openedThread(),
        sessionId: "report",
        disconnect: lateDisconnect,
      };
      let enter = () => {};
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      let complete = () => {};
      fake.createSession
        .mockImplementationOnce(async () => {
          if (operation === "release")
            return {
              ...report,
              disconnect: async () => {
                enter();
                await new Promise<void>((resolve) => {
                  complete = resolve;
                });
              },
            };
          enter();
          return new Promise((resolve) => {
            complete = () => resolve(report);
          });
        })
        .mockResolvedValueOnce(openedThread());
      const workspace = { tempPath: root };
      const options = { onPermissionRequest: stubToolSource.onPermissionRequest };
      try {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const opening = runtime.openThreadSession(workspace, { ...options, transient: true });
        const draining =
          operation === "open"
            ? expect(opening).rejects.toThrow("session creation timed out")
            : opening.then((session) => session.release());
        await entered;
        const operator = await runtime.openThreadSession(workspace, options);
        expect(operator.connected).toBe(true);
        await vi.advanceTimersByTimeAsync(operation === "open" ? 15_000 : 700);
        await draining;
        complete();
        await vi.advanceTimersByTimeAsync(0);
        expect(fake.forceStop).not.toHaveBeenCalled();
        expect(operator.connected).toBe(true);
        if (operation === "open") expect(lateDisconnect).toHaveBeenCalledOnce();
        await operator.release();
      } finally {
        complete();
        vi.useRealTimers();
        await runtime.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["runtime startup", "session creation", "thread creation", "session resume"] as const)(
    "bounds %s and waits for retirement before the next open",
    async (phase) => {
      const root = await mkdtemp(join(tmpdir(), "spicode-open-timeout-"));
      const runtime = new CopilotRuntime(
        { appDataDir: root, capturedPath: "" },
        async () => "token",
      );
      const opened = {
        sessionId: "thread",
        on: () => () => {},
        getEvents: async () => [],
        disconnect: async () => {},
        rpc: { options: { update: async () => ({ success: true }) } },
      };
      fake.createSession.mockResolvedValue(opened);
      fake.resumeSession.mockResolvedValue(opened);
      let running = 0;
      const started = vi.fn(() => {
        expect(running).toBe(0);
        running++;
      });
      fake.start.mockImplementation(async () => started());
      fake.stop.mockImplementation(async () => {
        running--;
        return [];
      });
      const operation = {
        "runtime startup": fake.start,
        "session creation": fake.createSession,
        "thread creation": fake.createSession,
        "session resume": fake.resumeSession,
      }[phase];
      let enterOperation = () => {};
      const entered = new Promise<void>((resolve) => {
        enterOperation = resolve;
      });
      let completeLate = () => {};
      operation.mockImplementationOnce(async () => {
        if (phase === "runtime startup") started();
        enterOperation();
        return new Promise((resolve) => {
          completeLate = () => resolve(phase === "runtime startup" ? undefined : opened);
        });
      });
      let completeRetirement = () => {};
      fake.forceStop.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            completeRetirement = () => {
              completeRetirement = () => {};
              running--;
              resolve();
            };
          }),
      );
      const open = () =>
        phase === "session creation"
          ? runtime.createSession()
          : runtime.openThreadSession(
              { tempPath: root },
              {
                onPermissionRequest: stubToolSource.onPermissionRequest,
                ...(phase === "session resume" ? { resumeId: "thread" } : {}),
              },
            );
      const settled = vi.fn();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const first = open().catch(settled);
        await entered;
        const next = open();
        void next.catch(() => {});
        await vi.advanceTimersByTimeAsync(14_999);
        expect(fake.forceStop).not.toHaveBeenCalled();
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(fake.forceStop).toHaveBeenCalledOnce();
        expect(started).toHaveBeenCalledOnce();
        expect(settled).not.toHaveBeenCalled();
        completeRetirement();
        await first;
        const action = phase === "thread creation" ? "session creation" : phase;
        expect(settled).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            message: `Copilot ${action} timed out after 15 seconds. Try again.`,
          }),
        );
        await expect(next).resolves.toMatchObject({ sessionId: "thread" });
        completeLate();
        await vi.advanceTimersByTimeAsync(0);
        expect(started).toHaveBeenCalledTimes(2);
        expect(running).toBe(1);
      } finally {
        completeRetirement();
        completeLate();
        await runtime.stop();
        vi.useRealTimers();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("cleans up a failed start before retrying with a fresh credential", async () => {
    const runtime = new CopilotRuntime(
      { appDataDir: "/tmp/spicode", capturedPath: "/bin" },
      vi.fn().mockResolvedValueOnce("first").mockResolvedValueOnce("second"),
    );
    fake.start.mockRejectedValueOnce(new Error("spawn failed"));
    await expect(runtime.start()).rejects.toThrow("spawn failed");
    await runtime.listModels();
    expect(fake.configs.map((config) => config.github?.token)).toEqual(["first", "second"]);
    expect(fake.stop).toHaveBeenCalledTimes(1);
    await runtime.stop();
  });

  it("serializes simultaneous listings so token changes cannot stop an in-flight request", async () => {
    let finishListing: (value: { models: never[] }) => void = () => {};
    fake.list.mockImplementationOnce(
      () =>
        new Promise<{ models: never[] }>((resolve) => {
          finishListing = resolve;
        }),
    );
    const readToken = vi.fn().mockResolvedValueOnce("first").mockResolvedValueOnce("second");
    const runtime = new CopilotRuntime(
      { appDataDir: "/tmp/spicode", capturedPath: "/bin" },
      readToken,
    );
    const requests = Promise.all([runtime.listModels(), runtime.listModels()]);
    await vi.waitFor(() => expect(fake.list).toHaveBeenCalledTimes(1));
    expect(readToken).toHaveBeenCalledTimes(1);
    expect(fake.stop).not.toHaveBeenCalled();
    finishListing({ models: [] });
    await requests;
    expect(fake.list.mock.calls).toEqual([[{ gitHubToken: "first" }], [{ gitHubToken: "second" }]]);
    expect(fake.stop).toHaveBeenCalledTimes(1);
    await runtime.stop();
  });
});
