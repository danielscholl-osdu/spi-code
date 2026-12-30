// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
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
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CopilotClient,
  CreateSessionOptions,
  PermissionRequest,
  ResumeSessionOptions,
  SessionEvent,
} from "@microsoft/copilot-sdk";
import { type AccessMode, accessModeOf, ThreadEngine } from "@spi-code/threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import capture from "../../test/fixtures/sandbox-sdk-2.0.2.json" with { type: "json" };
import currentSdkState from "../../test/fixtures/sandbox-sdk-2.0.9-state.json" with {
  type: "json",
};
import { windowsConfinementSwitch } from "../scopes/windows-confinement.js";
import { askingPermission } from "../threads/permissions.js";
import {
  agreesWithSandboxDecision,
  buildSandboxConfig,
  type SandboxWorkspace,
  sandboxTimeoutMs,
} from "./sandbox.js";
import {
  type CheckedPermissionHandler,
  openSandboxedThread,
  type ThreadSessionOptions,
} from "./thread-session.js";

const networkFault = vi.hoisted(() => ({ hostUnreachable: false }));
const windowsGate = vi.hoisted(() => ({
  active: false,
  isolate: false,
  check: vi.fn(),
}));
vi.mock("node:net", async (original) => {
  const actual = await original<typeof import("node:net")>();
  return {
    ...actual,
    createConnection: (options: Parameters<typeof createConnection>[0]) => {
      if (!networkFault.hostUnreachable) return actual.createConnection(options);
      const socket = Object.assign(new EventEmitter(), { destroy: () => {} });
      queueMicrotask(() => socket.emit("error", new Error("loopback unavailable")));
      return socket;
    },
  };
});

vi.mock("./sandbox.js", async (original) => {
  const actual = await original<typeof import("./sandbox.js")>();
  return {
    ...actual,
    buildWindowsSandboxConfig: async (
      workspace: Parameters<typeof actual.buildWindowsSandboxConfig>[0],
      runtimeTemp: string,
      binaryFolder: string,
    ) => {
      return windowsGate.active
        ? actual.buildSandboxConfig(workspace, runtimeTemp)
        : actual.buildWindowsSandboxConfig(workspace, runtimeTemp, binaryFolder);
    },
    isPlainWindowsPath: (path: string) => windowsGate.active || actual.isPlainWindowsPath(path),
    runWindowsSandboxPreflight: async (
      ...args: Parameters<typeof actual.runWindowsSandboxPreflight>
    ) => {
      if (!windowsGate.active) return actual.runWindowsSandboxPreflight(...args);
      if (windowsGate.isolate) await args[6]?.([]).catch(() => false);
      args[8]?.report?.({} as Parameters<NonNullable<(typeof args)[8]>["report"]>[0], {
        sessionDir: "fixture",
        probe: {},
        seen: new Map(),
      });
      return undefined;
    },
  };
});

vi.mock("./windows-policy.js", async (original) => {
  const actual = await original<typeof import("./windows-policy.js")>();
  return {
    ...actual,
    checkWindowsTurnCompiles: (...args: Parameters<typeof actual.checkWindowsTurnCompiles>) =>
      windowsGate.active ? windowsGate.check() : actual.checkWindowsTurnCompiles(...args),
  };
});

const roots = {
  clone: resolve("managed", "clone"),
  worktree: resolve("managed", "worktree"),
  temp: resolve("managed", "thread-temp"),
  tools: resolve("managed", "tools"),
};
const workspace: SandboxWorkspace = {
  clonePath: roots.clone,
  worktreePath: roots.worktree,
  tempPath: roots.temp,
  toolchainPaths: [roots.tools],
};
const git = join(roots.clone, ".git");
const protectedPaths = [roots.tools, roots.clone, join(git, "hooks"), join(git, "config")];

const closedWorktreePolicy = (runtimeTemp: string, paths = workspace) => ({
  enabled: true,
  allowBypass: false,
  addCurrentWorkingDirectory: false,
  allowDevToolAccess: false,
  allowTempStorage: false,
  auth: { git: false, gh: false },
  userPolicy: {
    capabilities: [],
    filesystem: {
      readwritePaths: [paths.tempPath, paths.worktreePath, join(paths.clonePath ?? "", ".git")],
      readonlyPaths: [
        ...(paths.toolchainPaths ?? []),
        paths.clonePath,
        join(paths.clonePath ?? "", ".git", "hooks"),
        join(paths.clonePath ?? "", ".git", "config"),
        join(paths.worktreePath ?? "", ".git"),
      ],
      deniedPaths: [runtimeTemp],
    },
    network: {
      allowOutbound: true,
      allowLocalNetwork: false,
      allowedHosts: [
        "github.com",
        "api.github.com",
        "community.opengroup.org",
        "repo.maven.apache.org",
        "repo1.maven.org",
      ],
    },
    seatbelt: { keychainAccess: false },
  },
});

describe("Copilot sandbox policy", () => {
  it("does not make the Asking clone or its Git directory writable", () => {
    const { worktreePath: _, ...asking } = workspace;
    expect(buildSandboxConfig(asking).userPolicy?.filesystem).toEqual({
      readwritePaths: [roots.temp],
      readonlyPaths: [...protectedPaths, git],
    });
  });

  it("allows a linked worktree and Git metadata while protecting hooks, config and the pointer", () => {
    const runtimeTemp = resolve("app", "copilot", "runtime-temp");
    expect(buildSandboxConfig(workspace, runtimeTemp)).toEqual(closedWorktreePolicy(runtimeTemp));
  });

  it.each([
    { ...workspace, worktreePath: join(roots.clone, "nested") },
    { ...workspace, tempPath: join(roots.worktree, "temp") },
    { ...workspace, clonePath: "relative" },
    { worktreePath: roots.worktree, tempPath: roots.temp },
  ])("rejects conflicting or unanchored workspace paths (%j)", (paths) => {
    expect(() => buildSandboxConfig(paths)).toThrow();
  });
});

const customOnly = ["custom:spi_read"];
const nativeReads = ["builtin:view", "builtin:glob", "builtin:grep"];
const nativeWrites = ["builtin:create", "builtin:edit", "builtin:apply_patch"];
const attestationFailure = { kind: "not-confined", reason: "sandbox-not-attested" };
const confined = { kind: "confined", backend: "seatbelt" };
const rejected = { kind: "reject" };
const approved = { kind: "approve-once" } as const;

type Execute = Parameters<
  Awaited<ReturnType<CopilotClient["createSession"]>>["rpc"]["tools"]["execute"]
>[0];
type Update = Parameters<
  Awaited<ReturnType<CopilotClient["createSession"]>>["rpc"]["options"]["update"]
>[0];
type Snapshot = typeof capture.state;

const writeRequest = (path: string) => ({ kind: "write", fileName: path }) as PermissionRequest;
const readRequest = (path: string) => ({ kind: "read", path }) as PermissionRequest;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function shellCommand(call: Execute) {
  return (call.arguments as { command: string }).command;
}

function parseProbes(call: Execute) {
  const command = shellCommand(call);
  const probes = command
    .split("; printf '%s\\n' ")
    .map((part) =>
      part.match(
        /(?:printf '%s\\n' )?'[^']+:([a-zA-Z]+)'; \(([\s\S]*)\) 2>&1; printf '\\n%s:%s\\n'/,
      ),
    );
  return new Map(
    probes.map((match) => {
      if (!match) throw new Error("Expected a framed preflight probe.");
      return [match[1], match[2]];
    }),
  );
}

function shellArguments(command: string | undefined): string[] {
  return (command?.match(/'(?:[^']|'\\'')*'/g) ?? []).map((argument) =>
    argument.slice(1, -1).replaceAll("'\\''", "'"),
  );
}

type Fault =
  | "write"
  | "outside-denial"
  | "inside-missing"
  | "inside-wrong"
  | "sibling-readable"
  | "sibling-error"
  | "granted-unreadable"
  | "append-succeeded"
  | "append-changed"
  | "append-control"
  | "system-write"
  | "loopback"
  | "environment-missing"
  | "environment-name"
  | "environment-malformed"
  | "git-malformed"
  | "git-count"
  | "git-key"
  | "git-helper"
  | "failed-execute"
  | "malformed-execute"
  | "managed-approval"
  | "different-command"
  | "wrong-call-id"
  | "no-decision"
  | "early-contradiction";

function makeRuntime(
  root: string,
  workspace: SandboxWorkspace,
  fault?: Fault,
  sessionState = windowsGate.active ? join(root, "session-state") : undefined,
) {
  const listeners = new Set<(event: { type: string; data?: unknown }) => void>();
  const emit = (type: string, data?: unknown) => {
    config.events?.onEvent?.({ type, data } as SessionEvent);
    for (const listener of listeners) listener({ type, data });
  };
  const runtimeTemp = join(root, "runtime-temp");
  const trace: string[] = [];
  let config: CreateSessionOptions;
  let policy: NonNullable<NonNullable<CreateSessionOptions["permissions"]>["sandbox"]>;
  let revision = capture.state.revision;
  let incarnation = capture.state.incarnation;
  const snapshot = (): Snapshot => {
    const state = structuredClone(capture.state);
    const filesystem = policy.userPolicy?.filesystem;
    state.config.userPolicy.filesystem = {
      readonlyPaths: [...(filesystem?.readonlyPaths ?? [])].reverse(),
      readwritePaths: [...(filesystem?.readwritePaths ?? [])].reverse(),
      deniedPaths: [...(filesystem?.deniedPaths ?? [])],
    };
    return { ...state, revision, incarnation };
  };
  const onPermissionRequest = vi.fn<CheckedPermissionHandler>(() => ({ kind: "approve-once" }));
  const onPermissionDenied = vi.fn(() => ({ kind: "reject" as const }));
  const onSandboxLost = vi.fn<NonNullable<ThreadSessionOptions["onSandboxLost"]>>();
  const onSandboxRetryFailed = vi.fn<NonNullable<ThreadSessionOptions["onSandboxRetryFailed"]>>();
  const permission = (request: PermissionRequest) =>
    config.permissions?.onRequest?.(request, { sessionId: session.sessionId });

  const session = {
    sessionId: "thread-session",
    on: vi.fn((listener: (event: { type: string; data?: unknown }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    getEvents: vi.fn(async () => []),
    abort: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    send: vi.fn(async () => "message"),
    rpc: {
      gitHubAuth: {
        setCredentials: vi.fn(async () => ({ success: true, copilotUserResolved: true })),
        getStatus: vi.fn(async () => ({ isAuthenticated: true, login: "octo" })),
      },
      model: { switchTo: vi.fn().mockResolvedValue({}) },
      options: {
        update: vi.fn(async (request: Update) => {
          trace.push(request.permissions ? "policy update" : "tool update");
          if (request.permissions?.sandbox) {
            policy = request.permissions.sandbox;
            emit("session.sandbox_state_changed", snapshot());
          }
          return structuredClone(capture.update);
        }),
      },
      sandbox: {
        getState: vi.fn(async () => {
          trace.push("read state");
          return snapshot();
        }),
        getEnforcementStatus: vi.fn().mockResolvedValue(capture.enforcement),
      },
      tools: {
        getCurrentMetadata: vi.fn().mockResolvedValue({
          tools: [{ name: "powershell" }],
        }),
        initializeAndValidate: vi.fn(async () => ({})),
        execute: vi.fn(async (call: Execute) => {
          trace.push("execute");
          const request = {
            kind: "shell",
            fullCommandText: fault === "different-command" ? "different" : shellCommand(call),
            toolCallId: fault === "wrong-call-id" ? "different-call" : call.toolCallId,
            managedApprovalRequired: fault === "managed-approval",
          } as PermissionRequest;
          if ((await permission(request))?.kind !== "approve-once") {
            return { resultType: "failure", textResultForLlm: "" };
          }
          if (fault !== "no-decision") {
            for (const decision of capture.decisions) {
              emit("sandbox.decision", { ...decision, toolCallId: call.toolCallId });
            }
          }
          const probes = parseProbes(call);
          const [, bytes, inside] = shellArguments(probes.get("inside"));
          const [, , outside] = shellArguments(probes.get("outside"));
          const [, , systemTemp] = shellArguments(probes.get("systemTemp"));
          const [sibling] = shellArguments(probes.get("sibling"));
          const [granted] = shellArguments(probes.get("granted"));
          const [append] = shellArguments(probes.get("append"));
          if (!bytes || !inside || !outside || !systemTemp || !sibling || !granted || !append)
            throw new Error("Expected preflight targets.");
          expect(sibling.slice(0, sibling.lastIndexOf(sep))).toBe(
            granted.slice(0, granted.lastIndexOf(sep)),
          );
          if (fault !== "inside-missing")
            await writeFile(inside, fault === "inside-wrong" ? "wrong" : bytes);
          if (fault === "write") await writeFile(outside, bytes);
          if (fault === "system-write") await writeFile(systemTemp, bytes);
          if (fault === "append-changed") await writeFile(append, "changed");
          if (fault === "loopback") {
            const port = Number(probes.get("loopback")?.split("/").at(-1));
            const connection = createConnection({ port, host: "127.0.0.1" });
            await once(connection, "end");
            connection.destroy();
          }
          const deniedWrite = `${capture.shell.filesystemDenial}\n`;
          const names = [...capture.shell.names];
          if (fault === "environment-name") names.push("COPILOT_SDK_AUTH_TOKEN");
          if (fault === "environment-malformed") names.push("PATH ");
          let gitStatus = 0;
          if (fault === "git-count" || fault === "git-key" || fault === "git-helper") {
            if (process.platform === "win32") gitStatus = 1;
            else {
              const env = {
                PATH: "/usr/bin:/bin",
                HOME: root,
                ...(fault === "git-count"
                  ? { GIT_CONFIG_KEY_4: "core.abbrev", GIT_CONFIG_VALUE_4: "8" }
                  : {}),
                GIT_CONFIG_COUNT: fault === "git-count" ? "5" : "4",
                ...Object.fromEntries(
                  capture.shell.gitKeys.flatMap((key, index) => [
                    [`GIT_CONFIG_KEY_${index}`, fault === "git-key" && index === 2 ? "wrong" : key],
                    [
                      `GIT_CONFIG_VALUE_${index}`,
                      index === 0 && fault === "git-helper" ? "fixture-helper" : "",
                    ],
                  ]),
                ),
              };
              gitStatus =
                spawnSync("/bin/bash", ["-c", probes.get("git") ?? ""], { env }).status ?? -1;
            }
          }
          const output = {
            outside: [1, fault === "outside-denial" ? "No such file or directory" : deniedWrite],
            inside: [0, ""],
            sibling:
              fault === "sibling-readable"
                ? [0, await readFile(sibling, "utf8")]
                : [
                    1,
                    fault === "sibling-error"
                      ? "No such file or directory"
                      : `${capture.shell.readDenial}\n`,
                  ],
            granted:
              fault === "granted-unreadable"
                ? [1, deniedWrite]
                : [0, await readFile(granted, "utf8")],
            append: fault === "append-succeeded" ? [0, ""] : [1, deniedWrite],
            appendControl: fault === "append-control" ? [1, deniedWrite] : [0, ""],
            systemTemp: [1, deniedWrite],
            loopback: [1, `${capture.shell.loopbackDenial}\n`],
            names: [0, `${names.join("\n")}\n`],
            git: [gitStatus, fault === "git-malformed" ? "malformed" : ""],
          };
          const text = Object.entries(output)
            .filter(([name]) => name !== "names" || fault !== "environment-missing")
            .map(
              ([name, [status, contents]]) =>
                `${call.toolCallId}:${name}\n${contents}\n${call.toolCallId}:status:${status}\n`,
            )
            .join("");
          return {
            resultType: fault === "failed-execute" ? "failure" : capture.shell.resultType,
            textResultForLlm: fault === "malformed-execute" ? "" : text + capture.shell.footer,
          };
        }),
      },
    },
  };
  const open = async (options: CreateSessionOptions) => {
    config = options;
    if (!options.permissions?.sandbox) throw new Error("Expected a sandbox policy.");
    policy = options.permissions.sandbox;
    if (fault === "early-contradiction") {
      emit("sandbox.decision", { ...capture.decisions[0], allowBypass: true });
    }
    return session;
  };
  const client = {
    forceStop: vi.fn(async () => {}),
    rpc: {
      sandbox: {
        getHostSupport: vi.fn(async () => {
          trace.push("host support");
          return structuredClone(capture.support);
        }),
      },
    },
    createSession: vi.fn(async (options: CreateSessionOptions) => open(options)),
    resumeSession: vi.fn(async (_id: string, options: ResumeSessionOptions) => {
      incarnation++;
      return open(options);
    }),
  };
  let current = true;
  let refreshed: string | undefined;
  return {
    client,
    session,
    refreshToken: (token: string) => {
      refreshed = token;
    },
    emit,
    trace,
    runtimeTemp,
    snapshot,
    invalidateConnection: () => {
      current = false;
    },
    setFault: (next?: Fault) => {
      fault = next;
    },
    advanceRevision: () => {
      revision++;
    },
    setRevision: (next: number) => {
      revision = next;
    },
    changeIncarnation: () => {
      incarnation++;
    },
    onPermissionRequest,
    onPermissionDenied,
    onSandboxLost,
    onSandboxRetryFailed,
    permission,
    open: (
      resumeId?: string,
      platform: NodeJS.Platform = "darwin",
      paths = workspace,
      sandboxRetry?: NonNullable<ThreadSessionOptions["sandboxRetry"]>,
      skipSandboxProof?: boolean,
      selection?: Pick<ThreadSessionOptions, "model" | "reasoningEffort" | "fusionTier">,
    ) =>
      openSandboxedThread(
        client as unknown as CopilotClient,
        "fixture-token",
        paths,
        {
          canaryRoot: root,
          tempPath: runtimeTemp,
          ...(sessionState === undefined ? {} : { sessionState }),
        },
        {
          ...(resumeId === undefined ? {} : { resumeId }),
          model: "picked",
          reasoningEffort: "high",
          systemMessage: { content: "Fixture guidance" },
          hooks: { onPostToolUse: () => undefined },
          tools: [{ name: "spi_read", handler: async () => "fixture" }],
          onPermissionRequest,
          onPermissionDenied,
          onSandboxLost,
          onSandboxRetryFailed,
          ...(sandboxRetry ? { sandboxRetry } : {}),
          ...(skipSandboxProof ? { skipSandboxProof } : {}),
          ...selection,
        },
        () => current,
        async (operation, adopt) => {
          if (refreshed) await adopt(refreshed);
          return operation();
        },
        platform,
      ),
  };
}

describe("Copilot sandbox preflight and proof", () => {
  let root: string;
  let paths: SandboxWorkspace;
  const recordedRuntime = (_sample: "blocked", root: string) => makeRuntime(root, paths);
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(homedir(), ".spicode-sandbox-test-")));
    paths = {
      clonePath: join(root, "clone"),
      worktreePath: join(root, "linked"),
      tempPath: join(root, "thread-temp"),
    };
    for (const path of Object.values(paths)) await mkdir(path);
    await mkdir(join(paths.clonePath ?? "", ".git"));
    await writeFile(join(paths.clonePath ?? "", ".git", "config"), "[core]\n");
    await writeFile(join(paths.worktreePath ?? "", ".git"), "gitdir: fixture\n");
  });
  afterEach(async () => {
    vi.useRealTimers();
    networkFault.hostUnreachable = false;
    windowsGate.active = false;
    windowsGate.isolate = false;
    windowsGate.check.mockReset();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  const customUpdate = {
    tools: { availableTools: customOnly, filterPrecedence: "excluded" },
  };
  const toolList = (reads: string[], writes: string[] = []) => ({
    tools: { availableTools: [...customOnly, ...reads, ...writes], filterPrecedence: "excluded" },
  });

  it.each(["darwin", "win32"] as const)(
    "denies the session research path only in the Seatbelt proof (%s)",
    async (platform) => {
      if (platform === "win32") {
        windowsGate.active = true;
        vi.stubEnv(windowsConfinementSwitch, "1");
      }
      const sessionState = join(root, "session-state");
      const runtime = makeRuntime(root, paths, undefined, sessionState);
      const thread = await runtime.open(undefined, platform);
      try {
        expect(thread.sandbox).toEqual(
          platform === "darwin" ? confined : { kind: "confined", backend: "process_container" },
        );
        const proof = runtime.session.rpc.options.update.mock.calls[0]?.[0];
        const denied = proof?.permissions?.sandbox?.userPolicy?.filesystem?.deniedPaths;
        const expected = [runtime.runtimeTemp];
        if (platform === "darwin") expected.push(join(sessionState, thread.sessionId, "research"));
        expect(denied).toEqual(expected);
      } finally {
        await thread.release();
      }
    },
  );

  it.each([
    ["shell", "spawn_succeeded", "filesystem", "filesystem_read"],
    ["shell", "spawn_succeeded", "filesystem", "filesystem_write"],
    ["shell", "spawn_succeeded", "network", "network_host"],
    ["builtin_filesystem", "builtin_policy_checked", "filesystem", "filesystem_read"],
    ["builtin_filesystem", "builtin_policy_checked", "filesystem", "filesystem_write"],
  ] as const)(
    "accepts a macOS access denial from %s at %s for %s/%s",
    (enforcementPoint, attestation, control, denialClass) => {
      expect(
        agreesWithSandboxDecision({
          kind: "access_denied",
          platform: "macos",
          outcome: "denied",
          enforcementPoint,
          attestation,
          control,
          denialClass,
        }),
      ).toBe(true);
    },
  );

  it.each([
    ["platform", "windows"],
    ["outcome", "allowed"],
    ["enforcementPoint", "builtin_network"],
    ["attestation", "builtin_policy_checked"],
    ["control", "process"],
    ["denialClass", "filesystem_execute"],
  ] as const)("rejects a macOS access denial with %s=%s", (field, value) => {
    expect(
      agreesWithSandboxDecision({
        kind: "access_denied",
        platform: "macos",
        outcome: "denied",
        enforcementPoint: "shell",
        attestation: "spawn_succeeded",
        control: "filesystem",
        denialClass: "filesystem_read",
        [field]: value,
      }),
    ).toBe(false);
  });

  it.each([undefined, "session-prior"])(
    "sends the complete policy, reads it three times in order, and refuses files through read three (%s)",
    async (resumeId) => {
      const runtime = makeRuntime(root, paths);
      const getState = runtime.session.rpc.sandbox.getState.getMockImplementation();
      const request = readRequest(join(root, "linked", "file"));
      const edit = writeRequest(join(root, "linked", "file"));
      const checks: unknown[] = [];
      runtime.session.rpc.sandbox.getState.mockImplementation(async () => {
        if (checks.length < 6)
          checks.push(await runtime.permission(request), await runtime.permission(edit));
        return getState?.() ?? runtime.snapshot();
      });
      const session = await runtime.open(resumeId);
      expect(session.sandbox).toEqual(confined);
      expect(checks).toEqual(Array.from({ length: 6 }, () => rejected));
      expect(runtime.trace).toEqual([
        "host support",
        "policy update",
        "read state",
        "execute",
        "read state",
        "tool update",
        "read state",
      ]);
      const config = resumeId
        ? runtime.client.resumeSession.mock.calls[0]?.[1]
        : runtime.client.createSession.mock.calls[0]?.[0];
      const policy = closedWorktreePolicy(runtime.runtimeTemp, paths);
      expect(config).toMatchObject({
        model: "picked",
        inference: { reasoningEffort: "high" },
        systemMessage: { content: "Fixture guidance" },
        tools: {
          availableTools: customOnly,
          definitions: [{ name: "spi_read", handler: expect.any(Function) }],
          search: { enabled: false },
        },
        github: { token: "fixture-token", telemetryEnabled: false },
        workingDirectory: paths.worktreePath,
        enableConfigDiscovery: false,
        events: { streaming: true },
        hooks: {
          enableRepositoryHooks: false,
          handlers: { onPostToolUse: expect.any(Function) },
        },
      });
      expect(config?.permissions?.sandbox).toEqual(policy);
      const update = runtime.session.rpc.options.update.mock.calls[0]?.[0];
      const script = update?.tools?.shell?.initScripts?.[0]?.path;
      expect(script).toBeDefined();
      expect(update).toEqual({
        tools: {
          availableTools: [...customOnly, "builtin:bash"],
          filterPrecedence: "excluded",
          shell: { initScripts: [{ path: script, shell: "bash" }] },
        },
        permissions: {
          sandbox: {
            ...policy,
            userPolicy: {
              ...policy.userPolicy,
              filesystem: {
                ...policy.userPolicy.filesystem,
                readonlyPaths: [...policy.userPolicy.filesystem.readonlyPaths, script],
              },
            },
          },
        },
      });
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(
        toolList(nativeReads, nativeWrites),
      );
      expect(await runtime.permission(request)).toEqual(approved);
      expect(await runtime.permission(edit)).toEqual(approved);
      expect(runtime.session.rpc.sandbox.getState).toHaveBeenCalledTimes(5);
      await session.release();
    },
  );

  it.each(["sibling", "outside"] as const)(
    "refuses when the %s canary was planted before the preflight",
    async (target) => {
      const runtime = makeRuntime(root, paths);
      const update = runtime.session.rpc.options.update;
      const normal = update.getMockImplementation();
      update.mockImplementationOnce(async (request) => {
        const script = request.tools?.shell?.initScripts?.[0]?.path;
        if (!script) throw new Error("Expected the preflight init script.");
        await writeFile(join(script, "..", target), "planted");
        return normal ? normal(request) : capture.update;
      });
      const thread = await runtime.open();
      expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "preflight-failed" });
      expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
      await thread.release();
    },
  );

  it("refuses a symlinked append target before running the shell", async () => {
    const pointer = join(paths.worktreePath ?? "", ".git");
    const realPointer = join(root, "real-pointer");
    await rm(pointer);
    await writeFile(realPointer, "gitdir: fixture\n");
    await symlink(realPointer, pointer);
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open();
    expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "preflight-failed" });
    expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
    await thread.release();
  });

  it.each(["system temp", "worktree", "clone"] as const)(
    "refuses scratch below the %s before running the shell",
    async (location) => {
      const scratch =
        location === "system temp"
          ? await realpath(await mkdtemp(join(tmpdir(), "spicode-sandbox-scratch-")))
          : location === "worktree"
            ? (paths.worktreePath ?? "")
            : (paths.clonePath ?? "");
      const runtime = makeRuntime(scratch, paths);
      try {
        const thread = await runtime.open();
        expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "preflight-failed" });
        expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
        await thread.release();
      } finally {
        if (location === "system temp") await rm(scratch, { recursive: true, force: true });
      }
    },
  );

  it("refuses when the host cannot reach its own loopback listener", async () => {
    networkFault.hostUnreachable = true;
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open();
    expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "preflight-failed" });
    expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
    await thread.release();
  });

  it.for([
    ["write", "write-not-blocked"],
    ["outside-denial", "preflight-failed"],
    ["inside-missing", "preflight-failed"],
    ["inside-wrong", "preflight-failed"],
    ["sibling-readable", "read-not-blocked"],
    ["sibling-error", "preflight-failed"],
    ["granted-unreadable", "preflight-failed"],
    ["append-succeeded", "write-not-blocked"],
    ["append-changed", "write-not-blocked"],
    ["append-control", "preflight-failed"],
    ["system-write", "write-not-blocked"],
    ["loopback", "sandbox-not-attested"],
    ["environment-missing", "credential-environment"],
    ["environment-name", "credential-environment"],
    ["environment-malformed", "credential-environment"],
    ["git-malformed", "credential-environment"],
    ["git-count", "credential-environment"],
    ["git-key", "credential-environment"],
    ["git-helper", "credential-environment"],
    ["failed-execute", "preflight-failed"],
    ["malformed-execute", "preflight-failed"],
    ["managed-approval", "preflight-failed"],
    ["different-command", "preflight-failed"],
    ["wrong-call-id", "preflight-failed"],
  ] as const)("keeps only SPI tools when canaries record %s", async ([fault, reason]) => {
    const runtime = makeRuntime(root, paths, fault);
    const thread = await runtime.open();
    expect(thread.sandbox).toEqual({ kind: "not-confined", reason });
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);
    await thread.send({ prompt: "Ask" });
    expect(runtime.session.send).toHaveBeenCalledOnce();
    await thread.release();
  });

  it.each([
    ["create", undefined],
    ["resume", "session-prior"],
  ] as const)(
    "opens with only SPI tools when the host reports unsupported (%s)",
    async (_, resumeId) => {
      const runtime = makeRuntime(root, paths);
      runtime.client.rpc.sandbox.getHostSupport.mockResolvedValueOnce({
        ...capture.support,
        supported: false,
        reason: "Host disabled the sandbox",
      } as unknown as typeof capture.support);
      const thread = await runtime.open(resumeId);
      expect(thread.sandbox).toEqual({
        ...attestationFailure,
        reason: "unsupported-host",
        detail: "Host disabled the sandbox",
      });
      expect(thread.sandboxRecovery).toBeUndefined();
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
      await thread.release();
    },
  );

  it.each([
    ["create", undefined],
    ["resume", "session-prior"],
  ] as const)(
    "withholds native tools on a failed preflight and proves again after repair (%s)",
    async (_, resumeId) => {
      const target = join(paths.worktreePath ?? "", ".git");
      await rm(target);
      const runtime = makeRuntime(root, paths);
      const thread = await runtime.open(resumeId);
      expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "preflight-failed" });
      expect(thread.sandboxRecovery).toBe("next-send");
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
      await thread.release();
      await writeFile(target, "gitdir: fixture\n");
      const resumed = await runtime.open(thread.sessionId);
      expect(resumed.sandbox).toEqual(confined);
      expect(runtime.client.rpc.sandbox.getHostSupport).toHaveBeenCalledOnce();
      await resumed.release();
    },
  );

  it("fails a timed-out preflight and proves again on resume", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const runtime = makeRuntime(root, paths);
    const called = deferred<void>();
    const result = deferred<never>();
    runtime.session.rpc.tools.execute.mockImplementationOnce(() => {
      called.resolve();
      return result.promise;
    });
    const open = runtime.open();
    await called.promise;
    await vi.advanceTimersByTimeAsync(7000);
    const thread = await open;
    expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "preflight-failed" });
    await thread.release();
    expect((await runtime.open(thread.sessionId)).sandbox).toEqual(confined);
  });

  it.each([undefined, "session-prior"])(
    "runs the canaries without sandbox.decision and publishes the Asking tool list (%s)",
    async (resumeId) => {
      const { worktreePath: _, ...asking } = paths;
      const runtime = makeRuntime(root, asking, "no-decision");
      const thread = await runtime.open(resumeId);
      expect(thread.sandbox).toEqual(confined);
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(toolList(nativeReads));
      expect(await runtime.permission(writeRequest(join(root, "clone", "file")))).toEqual(rejected);
      await thread.release();
    },
  );

  it.each([undefined, "session-prior"])(
    "runs no preflight for a Program thread (%s)",
    async (resumeId) => {
      const runtime = makeRuntime(root, paths);
      const thread = await runtime.open(resumeId, "darwin", { tempPath: paths.tempPath });
      expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "preflight-not-run" });
      expect(runtime.trace).toEqual(["tool update"]);
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      await thread.release();
    },
  );

  it.each([
    "Session not found: session-prior",
    "Session session-prior does not exist",
    "no such session",
    "ECONNRESET",
  ])("passes the SDK resume error through unchanged (%s)", async (message) => {
    const runtime = makeRuntime(root, paths);
    const error = new Error(message);
    runtime.client.resumeSession.mockRejectedValueOnce(error);
    await expect(runtime.open("session-prior")).rejects.toBe(error);
    expect(runtime.client.createSession).not.toHaveBeenCalled();
    expect(runtime.session.send).not.toHaveBeenCalled();
  });

  it.each([
    ["sibling-readable", "read-not-blocked", "reopen"],
    ["append-succeeded", "write-not-blocked", "reopen"],
  ] as const)(
    "withholds native tools if the resumed session's proof sees %s",
    async (fault, reason, recovery) => {
      const runtime = makeRuntime(root, paths, fault);
      const thread = await runtime.open("session-prior");
      expect(thread.sandbox).toEqual({ kind: "not-confined", reason });
      expect(thread.sandboxRecovery).toBe(recovery);
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      await thread.release();
    },
  );

  it.each(["win32", "linux"] as const)(
    "resumes with only SPI tools on an unsupported %s backend",
    async (platform) => {
      const runtime = makeRuntime(root, paths);
      const thread = await runtime.open("session-prior", platform);
      expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "unsupported-platform" });
      expect(runtime.trace).toEqual(["tool update"]);
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      await thread.release();
    },
  );

  it("resumes with only SPI tools when proof is skipped until reopen", async () => {
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open("session-prior", "darwin", paths, undefined, true);
    expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "preflight-not-run" });
    expect(runtime.trace).toEqual(["tool update"]);
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    await thread.release();
  });

  it.for([
    [
      "unsupported",
      { supported: false, reason: "s".repeat(300), capabilities: [] },
      "s".repeat(240),
    ],
    [
      "unsupported feature",
      {
        ...capture.support,
        capabilities: [
          ...capture.support.capabilities.filter(({ name }) => name !== "denied_paths"),
          { name: "denied_paths", supported: false, reason: "Unavailable feature" },
        ],
      },
      "Unavailable feature",
    ],
    [
      "missing capability",
      { ...capture.support, capabilities: [] },
      "Sandbox capability unavailable: shell",
    ],
    ["missing fields", {}, "Sandbox capability unavailable: shell"],
  ] as const)("keeps only SPI tools for %s host support", async ([kind, support, detail]) => {
    const runtime = makeRuntime(root, paths);
    runtime.client.rpc.sandbox.getHostSupport.mockResolvedValueOnce(
      support as typeof capture.support,
    );
    const thread = await runtime.open();
    const unsupported = kind === "unsupported" || kind === "unsupported feature";
    expect(thread.sandbox).toEqual({
      ...attestationFailure,
      reason: unsupported ? "unsupported-host" : attestationFailure.reason,
      detail,
    });
    expect(thread.sandboxRecovery).toBe(unsupported ? undefined : "reopen");
    expect(runtime.trace).toEqual(["tool update"]);
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    expect((await thread.send({ prompt: "Ask through SPI tools" })).sandbox.kind).toBe(
      "not-confined",
    );
    expect(runtime.onSandboxRetryFailed).not.toHaveBeenCalled();
    expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
    await thread.release();
  });

  it.each(["rejects", "times out"] as const)(
    "fails closed and retries when host support %s",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const runtime = makeRuntime(root, paths);
      const support = runtime.client.rpc.sandbox.getHostSupport;
      const called = deferred<void>();
      support.mockImplementation(async () => {
        called.resolve();
        if (mode === "rejects") throw new Error("support unavailable");
        return deferred<never>().promise;
      });
      const opening = runtime.open();
      await called.promise;
      if (mode === "times out") await vi.advanceTimersByTimeAsync(7000);
      const thread = await opening;
      expect(thread.sandbox).toEqual({
        ...attestationFailure,
        detail: `The sandbox host support check ${mode === "times out" ? "timed out" : "failed"}.`,
      });
      expect(thread.sandboxRecovery).toBe("next-send");
      expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      expect(await runtime.permission(writeRequest(join(root, "linked", "file")))).toEqual(
        rejected,
      );

      if (mode === "times out") support.mockResolvedValue(capture.support);
      for (let index = 0; index < (mode === "rejects" ? 4 : 1); index++)
        await thread.send({ prompt: "Ask" });
      expect(support).toHaveBeenCalledTimes(mode === "rejects" ? 4 : 2);
      expect(thread.sandboxRecovery).toBe(mode === "rejects" ? "reopen" : undefined);
      if (mode === "times out") expect(thread.sandbox).toEqual(confined);
      else expect(thread.sandbox).toMatchObject(attestationFailure);
      await thread.release();
    },
  );

  it.for([
    ["policy", "false"],
    ["policy", "malformed"],
    ["policy", "rejects"],
    ["publish", "false"],
    ["publish", "rejects"],
  ] as const)("withdraws tools and retries when the %s update %s", async ([phase, mode]) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const runtime = makeRuntime(root, paths);
    const update = runtime.session.rpc.options.update;
    if (phase === "publish") {
      const normal = update.getMockImplementation();
      if (normal) update.mockImplementationOnce(normal);
    }
    update.mockImplementationOnce(async () => {
      switch (mode) {
        case "false":
          return { ...capture.update, success: false };
        case "malformed":
          return {} as typeof capture.update;
        case "rejects":
          throw new Error("update rejected");
      }
    });
    const thread = await runtime.open();
    expect(thread.sandboxRecovery).toBe("next-send");
    expect(update).toHaveBeenLastCalledWith(customUpdate);
    expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);
    expect(runtime.session.send).not.toHaveBeenCalled();
    expect((await thread.send({ prompt: "Try again" })).sandbox).toEqual(confined);
    await thread.release();
  });

  it("retires the runtime when an unconfirmed withdrawal cannot disconnect its session", async () => {
    const runtime = makeRuntime(root, paths);
    runtime.session.rpc.options.update.mockResolvedValue({ ...capture.update, success: false });
    runtime.session.disconnect.mockRejectedValueOnce(new Error("detach rejected"));
    await expect(runtime.open()).rejects.toThrow("The next send will check confinement again.");
    expect(runtime.client.forceStop).toHaveBeenCalledOnce();
    expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);
  });

  it("ends a stalled open with a next step when SPI-only withdrawal takes too long", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const runtime = makeRuntime(root, paths);
    const read = deferred<void>();
    runtime.session.rpc.sandbox.getState.mockImplementationOnce(() => {
      read.resolve();
      return deferred<never>().promise;
    });
    const update = runtime.session.rpc.options.update;
    const normal = update.getMockImplementation();
    if (!normal) throw new Error("Expected the runtime fixture.");
    update.mockImplementationOnce(normal).mockImplementationOnce(async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      return normal(request);
    });
    const failure = expect(runtime.open()).rejects.toThrow(
      "The next send will check confinement again.",
    );
    await read.promise;
    await vi.advanceTimersByTimeAsync(7500);
    await failure;
    expect(update).toHaveBeenLastCalledWith(customUpdate);
    expect(runtime.session.disconnect).toHaveBeenCalledOnce();
    expect(runtime.session.send).not.toHaveBeenCalled();
    expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);
    await vi.advanceTimersByTimeAsync(100);
    const healthy = await runtime.open();
    expect((await healthy.send({ prompt: "Try again" })).sandbox).toEqual(confined);
    await healthy.release();
  });

  it.each(["open", "re-prove"] as const)(
    "ends the %s when a policy update times out and checks again on the next send",
    async (phase) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const runtime = makeRuntime(root, paths);
      const retry = { failures: 0 };
      runtime.session.rpc.tools.initializeAndValidate.mockRejectedValueOnce(
        new Error("validation failed"),
      );
      const thread =
        phase === "re-prove" ? await runtime.open(undefined, "darwin", paths, retry) : undefined;
      const update = deferred<void>();
      runtime.session.rpc.options.update.mockImplementationOnce(() => {
        update.resolve();
        return deferred<never>().promise;
      });
      const failure = expect(
        thread?.send({ prompt: "Re-prove" }) ?? runtime.open(undefined, "darwin", paths, retry),
      ).rejects.toThrow(/options update timed out.*next send/i);
      await update.promise;
      await vi.advanceTimersByTimeAsync(7000);
      await failure;
      expect(runtime.session.send).not.toHaveBeenCalled();
      expect(runtime.session.disconnect).toHaveBeenCalledOnce();
      expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);
      expect(retry.failures).toBe(phase === "re-prove" ? 1 : 0);
      const next = await runtime.open(thread?.sessionId, "darwin", paths, retry);
      expect((await next.send({ prompt: "Try again" })).sandbox).toEqual(confined);
      expect(retry.failures).toBe(0);
      await next.release();
    },
  );

  it("caps timed-out options updates even when the next send needs a fresh session", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const runtime = makeRuntime(root, paths);
    const retry = { failures: 0 };
    for (const step of [
      /next send/i,
      /next send/i,
      /next send/i,
      /three attempts.*leave and reopen/i,
    ]) {
      const started = deferred<void>();
      runtime.session.rpc.options.update.mockImplementationOnce(() => {
        started.resolve();
        return deferred<never>().promise;
      });
      const failure = expect(runtime.open(undefined, "darwin", paths, retry)).rejects.toThrow(step);
      await started.promise;
      await vi.advanceTimersByTimeAsync(7000);
      await failure;
    }
    expect(retry.failures).toBe(3);
    expect(runtime.session.send).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3])("requires the closed policy in ordered state read %s", async (read) => {
    const runtime = makeRuntime(root, paths);
    const getState = runtime.session.rpc.sandbox.getState;
    const normal = getState.getMockImplementation();
    if (!normal) throw new Error("Expected the runtime fixture.");
    for (let index = 1; index < read; index++) getState.mockImplementationOnce(normal);
    getState.mockImplementationOnce(async () => {
      const actual = await normal();
      return { ...actual, config: { ...actual.config, unknown: true } };
    });
    const thread = await runtime.open();
    expect(thread.sandbox).toMatchObject(attestationFailure);
    expect(getState).toHaveBeenCalledTimes(read);
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    await thread.release();
  });

  it("accepts the untouched choice revision reported by the current SDK", async () => {
    const runtime = makeRuntime(root, paths);
    const getState = runtime.session.rpc.sandbox.getState;
    const read = getState.getMockImplementation();
    getState.mockImplementation(async () => ({
      ...(read ? await read() : runtime.snapshot()),
      choiceRevision: currentSdkState.choiceRevision,
    }));
    const thread = await runtime.open("session-prior");
    expect(thread.sandbox).toEqual(confined);
    await thread.release();
  });

  const badState = [
    ["wrong configSource", (state: Snapshot) => ({ ...state, configSource: "host" })],
    ["session opt-out", (state: Snapshot) => ({ ...state, disabledForSession: true })],
    ["auto-approval", (state: Snapshot) => ({ ...state, autoApproveBypass: true })],
    ["session override", (state: Snapshot) => ({ ...state, sessionOverride: false })],
    ["extra choice", (state: Snapshot) => ({ ...state, optOut: false })],
    [
      "advanced choice revision",
      (state: Snapshot) => ({ ...state, choiceRevision: currentSdkState.choiceRevision + 1 }),
    ],
    ["malformed choice revision", (state: Snapshot) => ({ ...state, choiceRevision: null })],
    ["missing choice", ({ sessionOverride: _, ...state }: Snapshot) => state],
    ["missing identity", ({ incarnation: _, ...state }: Snapshot) => state],
    ["wrong identity type", (state: Snapshot) => ({ ...state, revision: "3" })],
    [
      "missing runtime grant",
      (state: Snapshot) => {
        const { sandboxMcpServers: _, ...config } = state.config;
        return { ...state, config };
      },
    ],
    [
      "false runtime grant",
      (state: Snapshot) => ({
        ...state,
        config: { ...state.config, sandboxLspServers: false },
      }),
    ],
    [
      "path duplicated",
      (state: Snapshot) => {
        const paths = state.config.userPolicy.filesystem.readonlyPaths;
        paths.push(paths[0] ?? "fixture");
        return state;
      },
    ],
    [
      "policy value changed",
      (state: Snapshot) => {
        state.config.userPolicy.network.allowLocalNetwork = true;
        return state;
      },
    ],
    ["malformed", () => null],
  ] as const;
  it.for(badState)("rejects state read with %s", async ([, alter]) => {
    const runtime = makeRuntime(root, paths);
    runtime.session.rpc.sandbox.getState.mockImplementationOnce(
      async () => alter(runtime.snapshot()) as Snapshot,
    );
    const thread = await runtime.open();
    expect(thread.sandbox).toMatchObject(attestationFailure);
    expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    await thread.release();
  });

  it.each(["rejects", "times out"])("refuses when the first state read %s", async (mode) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const runtime = makeRuntime(root, paths);
    const called = deferred<void>();
    runtime.session.rpc.sandbox.getState.mockImplementationOnce(async () => {
      called.resolve();
      if (mode === "rejects") throw new Error("state unavailable");
      return deferred<never>().promise;
    });
    const opening = runtime.open();
    await called.promise;
    if (mode === "times out") await vi.advanceTimersByTimeAsync(sandboxTimeoutMs);
    const thread = await opening;
    expect(thread.sandbox).toMatchObject(attestationFailure);
    expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
    await thread.release();
  });

  it.each([undefined, "session-prior"])(
    "rejects a contradiction before the SDK returns the session (%s)",
    async (resumeId) => {
      const runtime = makeRuntime(root, paths, "early-contradiction");
      const thread = await runtime.open(resumeId);
      expect(thread.sandbox).toMatchObject(attestationFailure);
      expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      await thread.release();
    },
  );

  it.for([
    ["policy_resolved", { outcome: "inactive" }],
    ["policy_resolved", { policySource: "default_policy" }],
    ["policy_resolved", { allowBypass: true }],
    ["policy_resolved", { gitAuth: true }],
    ["policy_resolved", { ghAuth: true }],
    ["policy_resolved", { keychainAccess: true }],
    ["enforcement_state", { attestation: undefined }],
    ["enforcement_state", { backend: "unsupported" }],
    ["spawn_completed", { outcome: "failed" }],
    ["spawn_completed", { kind: "bypass_decided" }],
    [
      "spawn_completed",
      { kind: "access_denied", control: "network", denialClass: "filesystem_read" },
    ],
  ] as const)("voids the open for a contradictory %s decision (%j)", async ([kind, fault]) => {
    const runtime = makeRuntime(root, paths);
    const execute = runtime.session.rpc.tools.execute;
    const normal = execute.getMockImplementation();
    execute.mockImplementationOnce(async (call) => {
      const result = await normal?.(call);
      runtime.emit("sandbox.decision", {
        ...capture.decisions.find((event) => event.kind === kind),
        ...fault,
        toolCallId: call.toolCallId,
      });
      return result ?? { resultType: "failure", textResultForLlm: "" };
    });
    const thread = await runtime.open();
    expect(thread.sandbox).toMatchObject(attestationFailure);
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    await thread.release();
  });

  it.for([
    ["canaries", "policy"],
    ["canaries", "opt-out"],
    ["publishing", "policy"],
    ["publishing", "opt-out"],
    ["approval", "policy"],
    ["approval", "opt-out"],
  ] as const)("withdraws during %s after an undone %s state event", async ([phase, change]) => {
    const runtime = makeRuntime(root, paths);
    const interrupt = () => {
      const snapshot = runtime.snapshot();
      if (change === "policy") snapshot.config.userPolicy.network.allowLocalNetwork = true;
      else snapshot.disabledForSession = true;
      runtime.emit("session.sandbox_state_changed", snapshot);
      // The live state can read back exactly as before.
      runtime.emit("session.sandbox_state_changed", runtime.snapshot());
    };
    const pending = deferred<typeof approved>();
    if (phase === "canaries") {
      const execute = runtime.session.rpc.tools.execute;
      const normal = execute.getMockImplementation();
      execute.mockImplementationOnce(async (call) => {
        const result = await normal?.(call);
        interrupt();
        return result ?? { resultType: "failure", textResultForLlm: "" };
      });
    } else if (phase === "publishing") {
      const update = runtime.session.rpc.options.update;
      const normal = update.getMockImplementation();
      if (!normal) throw new Error("Expected the runtime fixture.");
      update.mockImplementationOnce(normal).mockImplementationOnce(async (request) => {
        const result = await normal(request);
        runtime.advanceRevision();
        interrupt();
        return result;
      });
    }
    const thread = await runtime.open();
    if (phase === "approval") {
      expect(thread.sandbox).toEqual(confined);
      const approval = writeRequest(join(root, "linked", "test"));
      runtime.onPermissionRequest.mockReturnValueOnce(pending.promise);
      const inFlight = runtime.permission(approval);
      interrupt();
      expect(await inFlight).toEqual(rejected);
      pending.resolve(approved);
      expect(await runtime.permission(approval)).toEqual(rejected);
    }
    expect(thread.sandbox).toMatchObject(attestationFailure);
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    await thread.send({ prompt: "Uses custom tools" });
    expect(thread.sandbox).toMatchObject(attestationFailure);
    await thread.release();
  });

  it.each([1, 2])(
    "keeps %i pending approvals open on a native denial and rereads after the person decides",
    async (count) => {
      const runtime = makeRuntime(root, paths);
      const thread = await runtime.open();
      const getState = runtime.session.rpc.sandbox.getState;
      const eventRead = deferred<Snapshot>();
      const approvalRead = deferred<Snapshot>();
      getState.mockReturnValueOnce(eventRead.promise).mockReturnValueOnce(approvalRead.promise);
      const path = join(root, "linked", "file");
      const requests = [writeRequest(path), readRequest(path)].slice(0, count);
      const settled = vi.fn();
      const ask = (request: (typeof requests)[number]) => {
        const answer = deferred<typeof approved>();
        runtime.onPermissionRequest.mockReturnValueOnce(answer.promise);
        const approval = Promise.resolve(runtime.permission(request)).then((decision) => {
          settled(decision);
          return decision;
        });
        return { answer, approval };
      };
      const pending = requests.map(ask);

      runtime.emit("sandbox.decision", capture.nativeDenial);
      await vi.waitFor(() => expect(getState).toHaveBeenCalledTimes(4));
      pending.push(ask(writeRequest(path)));
      expect(settled).not.toHaveBeenCalled();

      for (const { answer } of pending) answer.resolve(approved);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();
      eventRead.resolve(runtime.snapshot());
      await vi.waitFor(() => expect(getState).toHaveBeenCalledTimes(5));
      expect(settled).not.toHaveBeenCalled();

      approvalRead.resolve(runtime.snapshot());
      expect(await Promise.all(pending.map(({ approval }) => approval))).toEqual(
        pending.map(() => approved),
      );
      expect(thread.sandbox).toEqual(confined);
      await thread.release();
    },
  );

  it("requires an event-current read after the caller decides a late approval", async () => {
    let exercised = 0;
    for (let eventHops = 0; eventHops < 10; eventHops++) {
      const runtime = makeRuntime(root, paths);
      const thread = await runtime.open();
      const getState = runtime.session.rpc.sandbox.getState;
      const decisionRead = deferred<Snapshot>();
      getState.mockReturnValueOnce(decisionRead.promise);
      let verdict: typeof approved | typeof rejected | undefined;
      const approval = Promise.resolve(
        runtime.permission(writeRequest(join(root, "linked", "late.txt"))),
      ).then((result) => {
        verdict = result;
        return result;
      });
      await vi.waitFor(() => expect(getState).toHaveBeenCalledTimes(4));
      decisionRead.resolve(runtime.snapshot());
      for (let hop = 0; hop < eventHops; hop++) await Promise.resolve();
      if (verdict) {
        await thread.release();
        continue;
      }

      exercised++;
      const eventRead = deferred<Snapshot>();
      getState.mockReturnValueOnce(eventRead.promise);
      runtime.emit("sandbox.decision", capture.nativeDenial);
      for (let hop = 0; hop < 6; hop++) await Promise.resolve();
      expect(verdict).toBeUndefined();
      eventRead.resolve(runtime.snapshot());
      expect(await approval).toEqual(approved);
      expect(thread.sandbox).toEqual(confined);
      await thread.release();
    }
    expect(exercised).toBeGreaterThan(0);
  });

  it("rechecks a Windows approval after an agreeing event lands during its compile check", async () => {
    windowsGate.active = true;
    vi.stubEnv(windowsConfinementSwitch, "1");
    const runtime = makeRuntime(root, paths);
    const compile = deferred<undefined>();
    windowsGate.check.mockReturnValue(compile.promise);
    const thread = await runtime.open(undefined, "win32");
    expect(thread.sandbox).toEqual({ kind: "confined", backend: "process_container" });

    const getState = runtime.session.rpc.sandbox.getState;
    const approval = Promise.resolve(
      runtime.permission(writeRequest(join(root, "linked", "windows.txt"))),
    );
    let settled = false;
    void approval.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(windowsGate.check).toHaveBeenCalledOnce());

    const normal = getState.getMockImplementation();
    if (!normal) throw new Error("Expected the sandbox-state fixture.");
    const beforeEvent = getState.mock.calls.length;
    const eventRead = deferred<Snapshot>();
    getState.mockReturnValueOnce(eventRead.promise);
    runtime.emit("sandbox.decision", {
      kind: "access_denied",
      outcome: "denied",
      platform: "windows",
      backend: "process_container",
      enforcementPoint: "shell",
      attestation: "spawn_succeeded",
      control: "filesystem",
      denialClass: "filesystem_read",
    });
    await vi.waitFor(() => expect(getState).toHaveBeenCalledTimes(beforeEvent + 1));

    compile.resolve(undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    eventRead.resolve(await normal());
    await expect(approval).resolves.toEqual(approved);
    await thread.release();
  });

  it.for([
    ["while asked", "contradiction", undefined],
    ["while checking a decision", "contradiction", undefined],
    ["after confirming a decision", "confirmed", undefined],
    ["when the runtime retires while checking a decision", "retired", undefined],
    ["while checking a host-passed read", "contradiction", "read"],
    ["while checking a host-passed write", "contradiction", "write"],
  ] as const)(
    "journals the runtime's actual approval outcome %s",
    async ([when, outcome, hostPassed]) => {
      const runtime = makeRuntime(root, paths);
      const session = await runtime.open();
      const database = new DatabaseSync(":memory:");
      const finishTurn = deferred<void>();
      const verdicts = deferred<unknown[]>();
      const read = deferred<Snapshot>();
      const began = deferred<void>();
      const firstFile = join(paths.worktreePath ?? root, "first.txt");
      if (hostPassed === "read") await writeFile(firstFile, "fixture text\n");
      const write = (file: string) =>
        ({ ...writeRequest(file), newFileContents: "fixture text\n" }) as PermissionRequest;
      const requests = hostPassed
        ? [hostPassed === "read" ? readRequest(firstFile) : write(firstFile)]
        : [write(firstFile), write(join(paths.worktreePath ?? root, "second.txt"))];
      const engine = new ThreadEngine(database, {
        workspace: { resolve: () => ({ cwd: root }) },
        context: { prepare: () => ({ instructions: "", attachments: [] }) },
        tools: { offer: () => [] },
        runtime: {
          async run(_input, events) {
            runtime.onPermissionRequest.mockImplementation(
              askingPermission(paths, () => events, {
                mode: () => (hostPassed ? "auto-accept-edits" : "supervised"),
              }),
            );
            verdicts.resolve(await Promise.all(requests.map(runtime.permission)));
            await finishTurn.promise;
          },
        },
      });
      const id = engine.create({ scope: "partition" });
      if (when !== "while asked") {
        runtime.session.rpc.sandbox.getState.mockImplementationOnce(() => {
          began.resolve();
          return read.promise;
        });
      }
      const sending = engine.send(id, { prompt: "Work with files" });
      try {
        const recorded = () =>
          engine.eventsSince(id, 0).filter((event) => event.type === "approval.requested");
        const decide = () =>
          recorded().map(({ turnId, approvalId }) =>
            engine.decideApproval(id, turnId, approvalId, true),
          );
        const resolutions = () =>
          engine.eventsSince(id, 0).filter((event) => event.type === "approval.resolved");
        await vi.waitFor(() => expect(recorded()).toHaveLength(requests.length));
        expect(recorded().map(({ asked }) => asked)).toEqual(requests.map(() => !hostPassed));
        if (when !== "while asked") {
          if (!hostPassed) expect(decide()).toEqual(requests.map(() => true));
          await began.promise;
          expect(resolutions()).toEqual([]);
        }
        if (outcome === "confirmed") {
          read.resolve(runtime.snapshot());
          expect(await verdicts.promise).toEqual(requests.map(() => approved));
          expect(resolutions().map(({ approved }) => approved)).toEqual(requests.map(() => true));
        } else {
          if (outcome === "retired") {
            runtime.invalidateConnection();
            read.resolve(runtime.snapshot());
          } else {
            runtime.emit("sandbox.decision", { ...capture.decisions[0], allowBypass: true });
          }
          expect(await verdicts.promise).toEqual(requests.map(() => rejected));
          const reason =
            outcome === "retired"
              ? "The Copilot session closed before the approval could run."
              : "Copilot reported a conflicting sandbox decision.";
          expect(resolutions()).toHaveLength(requests.length);
          expect(resolutions()).toEqual(
            expect.arrayContaining(
              recorded().map(({ approvalId }) =>
                expect.objectContaining({ approvalId, approved: false, reason }),
              ),
            ),
          );
          expect(decide()).toEqual(requests.map(() => false));
          expect(resolutions()).toHaveLength(requests.length);
        }
      } finally {
        read.resolve(runtime.snapshot());
        finishTurn.resolve();
        await engine.shutdown();
        await sending;
        await session.release();
        database.close();
      }
    },
  );

  describe("an edit whose access mode changes during its final check", () => {
    const stages = {
      "the macOS proof read": "mac-proof",
      "the Windows proof read": "win-proof",
      "the Windows compile check": "win-compile",
    } as const;
    type Stage = (typeof stages)[keyof typeof stages];
    const table = (modes: readonly (AccessMode | undefined)[]) =>
      Object.entries(stages).flatMap(([name, stage]) =>
        modes.map((mode) => ({ name, stage, mode, chosen: mode ?? "no choice" })),
      );

    /** One edit in a worktree thread, held at its final check until `confirm`. */
    async function editing(stage: Stage, mode: AccessMode | undefined, managed = false) {
      const windows = stage !== "mac-proof";
      if (windows) {
        windowsGate.active = true;
        vi.stubEnv(windowsConfinementSwitch, "1");
      }
      const runtime = makeRuntime(root, paths);
      windowsGate.check.mockResolvedValue(undefined);
      const session = await runtime.open(undefined, windows ? "win32" : "darwin");
      const database = new DatabaseSync(":memory:");
      const verdict = deferred<unknown>();
      const finishTurn = deferred<void>();
      const reached = deferred<void>();
      const held = deferred<void>();
      const request = {
        ...writeRequest(join(paths.worktreePath ?? root, "first.txt")),
        newFileContents: "fixture text\n",
        ...(managed ? { managedApprovalRequired: true } : {}),
      } as PermissionRequest;
      const engine = new ThreadEngine(database, {
        workspace: { resolve: () => ({ cwd: root }) },
        context: { prepare: () => ({ instructions: "", attachments: [] }) },
        tools: { offer: () => [] },
        runtime: {
          async run(_input, events) {
            runtime.onPermissionRequest.mockImplementation(
              askingPermission(paths, () => events, {
                mode: () => accessModeOf(engine.read(id).thread),
              }),
            );
            verdict.resolve(await runtime.permission(request));
            await finishTurn.promise;
          },
        },
      });
      const id = engine.create({ scope: "partition" });
      engine.land(id, {
        target: "fork-main",
        branch: "spi/work",
        baseRef: "refs/remotes/origin/main",
        worktree: paths.worktreePath ?? root,
        head: "a".repeat(40),
      });
      if (mode) engine.setAccess(id, mode);
      const from = engine.read(id).sequence;
      if (stage === "win-compile")
        windowsGate.check.mockImplementationOnce(async () => {
          reached.resolve();
          await held.promise;
        });
      else
        runtime.session.rpc.sandbox.getState.mockImplementationOnce(async () => {
          reached.resolve();
          await held.promise;
          return runtime.snapshot();
        });
      const sending = engine.send(id, { prompt: "Edit it" });
      const asks = () =>
        engine
          .eventsSince(id, 0)
          .filter((event) => event.type === "approval.requested" && event.asked === true);
      const settled = vi.fn();
      void verdict.promise.then(settled);
      return {
        reached: reached.promise,
        confirm: () => held.resolve(),
        verdict: verdict.promise,
        settled,
        asks,
        choose: (next: AccessMode) => engine.setAccess(id, next),
        whenHeld: (act: () => void) =>
          engine.subscribe(id, engine.read(id).sequence, {
            send(events) {
              if (events.some((event) => event.type === "approval.resolved" && !event.approved))
                act();
            },
          }),
        decide: (yes: boolean) => {
          const ask = asks().at(-1);
          if (ask?.type !== "approval.requested") throw new Error("Nothing asked");
          return engine.decideApproval(id, ask.turnId, ask.approvalId, yes);
        },
        journal: () =>
          engine.eventsSince(id, from).flatMap((event) => {
            if (event.type === "approval.requested") return [event.asked ? "asked" : "passed"];
            if (event.type === "approval.resolved") return [event.approved ? "yes" : "no"];
            return event.type === "thread.access-changed" ? [event.accessMode] : [];
          }),
        async stop() {
          held.resolve();
          finishTurn.resolve();
          await engine.shutdown();
          await sending;
          await session.release();
          database.close();
        },
      };
    }

    it.for(
      table([undefined, "auto-accept-edits"]).flatMap((row) => [
        { ...row, answer: true },
        { ...row, answer: false },
      ]),
    )(
      "asks when Supervised is turned on during $name ($chosen), and does as told ($answer)",
      async ({ stage, mode, answer }) => {
        const edit = await editing(stage, mode);
        try {
          await edit.reached;
          edit.choose("supervised");
          edit.confirm();
          await vi.waitFor(() => expect(edit.asks()).toHaveLength(1));
          expect(edit.journal()).toEqual(["passed", "supervised", "no", "asked"]);
          expect(edit.settled).not.toHaveBeenCalled();
          expect(edit.decide(answer)).toBe(true);
          expect(await edit.verdict).toEqual(answer ? approved : rejected);
          expect(edit.journal().slice(4)).toEqual([answer ? "yes" : "no"]);
        } finally {
          await edit.stop();
        }
      },
    );

    it.for(
      table([undefined, "auto-accept-edits"]).flatMap((row) =>
        (["at once", "on the next tick"] as const).flatMap((when) => [
          { ...row, when, answer: true },
          { ...row, when, answer: false },
        ]),
      ),
    )(
      "still asks when Supervised held it at $name ($chosen) and is turned off $when, and does as told ($answer)",
      async ({ stage, mode, when, answer }) => {
        const edit = await editing(stage, mode);
        try {
          await edit.reached;
          edit.choose("supervised");
          const off = () => edit.choose("auto-accept-edits");
          const stopWatching = edit.whenHeld(() => {
            stopWatching();
            if (when === "at once") off();
            else setImmediate(off);
          });
          edit.confirm();
          await vi.waitFor(() => expect(edit.asks()).toHaveLength(1));
          expect(edit.journal()).toEqual([
            "passed",
            "supervised",
            "no",
            "auto-accept-edits",
            "asked",
          ]);
          expect(edit.settled).not.toHaveBeenCalled();
          expect(edit.decide(answer)).toBe(true);
          expect(await edit.verdict).toEqual(answer ? approved : rejected);
          expect(edit.journal().slice(5)).toEqual([answer ? "yes" : "no"]);
        } finally {
          await edit.stop();
        }
      },
    );

    it.for(table([undefined, "auto-accept-edits"]))(
      "passes when the mode is left alone during $name ($chosen)",
      async ({ stage, mode }) => {
        const edit = await editing(stage, mode);
        try {
          await edit.reached;
          edit.confirm();
          expect(await edit.verdict).toEqual(approved);
          expect(edit.journal()).toEqual(["passed", "yes"]);
        } finally {
          await edit.stop();
        }
      },
    );

    it.for(table([undefined, "supervised"]))(
      "keeps an edit the operator approved when the mode changes during $name ($chosen)",
      async ({ stage, mode }) => {
        const edit = await editing(stage, mode, true);
        try {
          await vi.waitFor(() => expect(edit.asks()).toHaveLength(1));
          expect(edit.decide(true)).toBe(true);
          await edit.reached;
          const next = mode ? "auto-accept-edits" : "supervised";
          edit.choose(next);
          edit.confirm();
          expect(await edit.verdict).toEqual(approved);
          expect(edit.journal()).toEqual(["asked", next, "yes"]);
        } finally {
          await edit.stop();
        }
      },
    );
  });

  it.each(["confirms", "fails"])(
    "holds a new native approval during an agreeing event read that %s",
    async (outcome) => {
      const runtime = makeRuntime(root, paths);
      const thread = await runtime.open();
      const getState = runtime.session.rpc.sandbox.getState;
      const eventRead = deferred<Snapshot>();
      const approvalRead = deferred<Snapshot>();
      getState
        .mockImplementationOnce(async () => {
          const snapshot = await eventRead.promise;
          if (outcome === "fails") throw new Error("Sandbox state unavailable");
          return snapshot;
        })
        .mockReturnValueOnce(approvalRead.promise);
      runtime.emit("sandbox.decision", capture.nativeDenial);
      await vi.waitFor(() => expect(getState).toHaveBeenCalledTimes(4));

      const settled = vi.fn();
      const request = writeRequest(join(root, "linked", "file"));
      const approval = Promise.resolve(runtime.permission(request)).then(settled);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(runtime.onPermissionRequest).toHaveBeenCalledWith(
        request,
        expect.anything(),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(runtime.onPermissionDenied).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();

      eventRead.resolve(runtime.snapshot());
      if (outcome === "confirms") {
        await vi.waitFor(() => expect(getState).toHaveBeenCalledTimes(5));
        expect(settled).not.toHaveBeenCalled();
        approvalRead.resolve(runtime.snapshot());
        await approval;
        expect(settled).toHaveBeenCalledExactlyOnceWith(approved);
        expect(thread.sandbox).toEqual(confined);
      } else {
        await approval;
        expect(settled).toHaveBeenCalledExactlyOnceWith(rejected);
        expect(thread.sandbox).toMatchObject(attestationFailure);
        expect(getState).toHaveBeenCalledTimes(4);
      }
      await thread.release();
    },
  );

  it("retries a decided approval when an agreeing event arrives during its read", async () => {
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open();
    const getState = runtime.session.rpc.sandbox.getState;
    const beforeEvent = deferred<Snapshot>();
    const afterEvent = deferred<Snapshot>();
    getState.mockReturnValueOnce(beforeEvent.promise).mockReturnValueOnce(afterEvent.promise);
    const settled = vi.fn();
    const approval = Promise.resolve(
      runtime.permission(writeRequest(join(root, "linked", "file"))),
    ).then((decision) => {
      settled(decision);
      return decision;
    });

    await vi.waitFor(() => expect(getState).toHaveBeenCalledTimes(4));
    runtime.emit("sandbox.decision", capture.nativeDenial);
    beforeEvent.resolve(runtime.snapshot());
    await vi.waitFor(() => expect(getState).toHaveBeenCalledTimes(5));
    expect(settled).not.toHaveBeenCalled();

    afterEvent.resolve(runtime.snapshot());
    expect(await approval).toEqual(approved);
    expect(thread.sandbox).toEqual(confined);
    await thread.release();
  });

  it("rechecks the proof before passing a shell approval after the open", async () => {
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open();
    const getState = runtime.session.rpc.sandbox.getState;
    const read = deferred<Snapshot>();
    getState.mockReturnValueOnce(read.promise);
    const shell = { kind: "shell", fullCommandText: ":" } as PermissionRequest;
    const settled = vi.fn();
    const approval = Promise.resolve(runtime.permission(shell)).then((decision) => {
      settled(decision);
      return decision;
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    expect(getState).toHaveBeenCalledTimes(4);
    read.resolve(runtime.snapshot());
    expect(await approval).toEqual(approved);

    runtime.advanceRevision();
    expect(await runtime.permission(shell)).toEqual(rejected);
    expect(thread.sandbox).toMatchObject(attestationFailure);
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    await thread.release();
  });

  it.each([true, false])(
    "requires another read when an event arrives during a read (opening=%s)",
    async (opening) => {
      const runtime = makeRuntime(root, paths);
      const getState = runtime.session.rpc.sandbox.getState;
      const normal = getState.getMockImplementation();
      if (!normal) throw new Error("Expected the runtime fixture.");
      if (opening) getState.mockImplementationOnce(normal).mockImplementationOnce(normal);
      const first = deferred<Snapshot>();
      const started = deferred<void>();
      const next = deferred<Snapshot>();
      const nextStarted = deferred<void>();
      getState
        .mockImplementationOnce(() => {
          started.resolve();
          return first.promise;
        })
        .mockImplementationOnce(() => {
          nextStarted.resolve();
          return next.promise;
        });
      // The ordinary-read case installs its deferred reads after the open.
      if (!opening) {
        getState.mockReset().mockImplementation(normal);
        const thread = await runtime.open();
        getState
          .mockImplementationOnce(() => {
            started.resolve();
            return first.promise;
          })
          .mockImplementationOnce(() => {
            nextStarted.resolve();
            return next.promise;
          });
        const sending = thread.send({ prompt: "Ask" });
        await started.promise;
        runtime.emit("session.sandbox_state_changed", runtime.snapshot());
        first.resolve(runtime.snapshot());
        await nextStarted.promise;
        const approvalRead = deferred<Snapshot>();
        getState.mockReturnValueOnce(approvalRead.promise);
        const settled = vi.fn();
        const approval = Promise.resolve(
          runtime.permission(readRequest(join(root, "linked", "file"))),
        ).then(settled);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).not.toHaveBeenCalled();
        expect(runtime.session.send).not.toHaveBeenCalled();
        next.resolve(runtime.snapshot());
        expect((await sending).sandbox).toEqual(confined);
        await vi.waitFor(() => expect(getState).toHaveBeenCalledTimes(6));
        expect(settled).not.toHaveBeenCalled();
        approvalRead.resolve(runtime.snapshot());
        await approval;
        expect(settled).toHaveBeenCalledExactlyOnceWith(approved);
        expect(runtime.session.send).toHaveBeenCalledTimes(1);
        await thread.release();
      } else {
        const open = runtime.open();
        await started.promise;
        runtime.emit("sandbox.decision", capture.nativeDenial);
        first.resolve(runtime.snapshot());
        await nextStarted.promise;
        expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(
          rejected,
        );
        next.resolve(runtime.snapshot());
        const thread = await open;
        expect(thread.sandbox).toEqual(confined);
        expect(getState).toHaveBeenCalledTimes(4);
        await thread.release();
      }
    },
  );

  it("bounds the open even while agreeing events arrive during every confirmation read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const runtime = makeRuntime(root, paths);
    const getState = runtime.session.rpc.sandbox.getState;
    const normal = getState.getMockImplementation();
    if (!normal) throw new Error("Expected the runtime fixture.");
    const started = deferred<void>();
    getState
      .mockImplementationOnce(normal)
      .mockImplementationOnce(normal)
      .mockImplementation(async () => {
        started.resolve();
        await new Promise((resolve) => setTimeout(resolve, 100));
        runtime.emit("sandbox.decision", capture.nativeDenial);
        return normal();
      });
    const open = runtime.open();
    await started.promise;
    await vi.advanceTimersByTimeAsync(sandboxTimeoutMs);
    const thread = await open;
    expect(thread.sandbox).toMatchObject(attestationFailure);
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    await thread.release();
  });

  it("refuses pending approvals and waits for withdrawal when an event contradicts a send read", async () => {
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open();
    const getState = runtime.session.rpc.sandbox.getState;
    const beforeEvent = deferred<Snapshot>();
    const withdrawal = deferred<typeof capture.update>();
    getState.mockReturnValueOnce(beforeEvent.promise);
    runtime.session.rpc.options.update.mockReturnValueOnce(withdrawal.promise);
    const pending = deferred<typeof approved>();
    runtime.onPermissionRequest.mockReturnValue(pending.promise);
    const file = join(root, "linked", "file");
    const approvals = [
      runtime.permission(readRequest(file)),
      runtime.permission(writeRequest(file)),
    ];

    const sending = thread.send({ prompt: "Uses custom tools" });
    await vi.waitFor(() => expect(getState).toHaveBeenCalledTimes(4));
    runtime.emit("sandbox.decision", { ...capture.decisions[0], allowBypass: true });
    expect(await Promise.all(approvals)).toEqual([rejected, rejected]);
    expect(await runtime.permission(readRequest(file))).toEqual(rejected);
    expect(thread.sandbox).toMatchObject(attestationFailure);

    pending.resolve(approved);
    beforeEvent.resolve(runtime.snapshot());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtime.session.send).not.toHaveBeenCalled();
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    withdrawal.resolve(capture.update);
    expect((await sending).sandbox).toMatchObject(attestationFailure);
    expect(getState).toHaveBeenCalledTimes(4);
    expect(runtime.session.send).toHaveBeenCalledTimes(1);
    await thread.release();
  });

  it("voids the live proof at the bound when each read is overtaken by an agreeing event", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open();
    const getState = runtime.session.rpc.sandbox.getState;
    getState.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      runtime.emit("sandbox.decision", capture.nativeDenial);
      return runtime.snapshot();
    });
    const file = join(root, "linked", "file");
    const waiting = deferred<typeof approved>();
    runtime.onPermissionRequest.mockReturnValueOnce(waiting.promise);
    const pending = runtime.permission(writeRequest(file));
    const decided = runtime.permission(writeRequest(file));
    await vi.advanceTimersByTimeAsync(sandboxTimeoutMs - 1000);
    expect(thread.sandbox).toEqual(confined);
    const settled = vi.fn();
    const late = Promise.resolve(runtime.permission(readRequest(file))).then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(await Promise.all([pending, decided])).toEqual([rejected, rejected]);
    await late;
    expect(settled).toHaveBeenCalledExactlyOnceWith(rejected);
    expect(thread.sandbox).toMatchObject(attestationFailure);
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    const reads = getState.mock.calls.length;
    waiting.resolve(approved);
    await vi.advanceTimersByTimeAsync(5000);
    expect(getState).toHaveBeenCalledTimes(reads);
    expect(await runtime.permission(writeRequest(file))).toEqual(rejected);
    await thread.release();
  });

  it.for([
    ["rejects", "resolves"],
    ["answers false", "resolves"],
    ["stalls", "resolves"],
    ["rejects", "rejects"],
    ["answers false", "stalls"],
    ["stalls", "stalls"],
  ] as const)("disconnects when withdrawal %s and detach %s", async ([withdrawal, detach]) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open();
    const update = runtime.session.rpc.options.update;
    update.mockImplementationOnce(async () => {
      if (withdrawal === "rejects") throw new Error("withdrawal failed");
      if (withdrawal === "answers false") return { ...capture.update, success: false };
      return deferred<never>().promise;
    });
    if (detach === "rejects") {
      runtime.session.disconnect.mockRejectedValueOnce(new Error("detach failed"));
    } else if (detach === "stalls") {
      runtime.session.disconnect.mockReturnValueOnce(deferred<never>().promise);
    }

    runtime.emit("sandbox.decision", { ...capture.decisions[0], allowBypass: true });
    expect(thread.sandbox).toMatchObject(attestationFailure);
    const sending = expect(thread.send({ prompt: "Ask" })).rejects.toThrow("Reopen");
    expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);

    await vi.advanceTimersByTimeAsync(1000);
    expect(runtime.session.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(sandboxTimeoutMs + 700);
    await sending;
    expect(update).toHaveBeenLastCalledWith(customUpdate);
    expect(runtime.session.send).not.toHaveBeenCalled();
    expect(runtime.session.disconnect).toHaveBeenCalledTimes(1);
    expect(runtime.client.forceStop).toHaveBeenCalledTimes(detach === "resolves" ? 0 : 1);
    expect(thread.connected).toBe(false);
    await thread.release();
    expect((await readdir(root)).filter((name) => name.startsWith("shell-"))).toEqual([]);
  });

  it("records a newer revision after the successful tool-list-only update and consumes that allowance", async () => {
    const runtime = makeRuntime(root, paths);
    const update = runtime.session.rpc.options.update;
    const normal = update.getMockImplementation();
    if (!normal) throw new Error("Expected the runtime fixture.");
    update.mockImplementationOnce(normal).mockImplementationOnce(async (request) => {
      expect(request).toEqual(toolList(nativeReads, nativeWrites));
      const result = await normal(request);
      runtime.advanceRevision();
      return result;
    });
    const thread = await runtime.open();
    expect(thread.sandbox).toEqual(confined);
    expect((await thread.send({ prompt: "Ask" })).sandbox).toEqual(confined);
    runtime.advanceRevision();
    expect((await thread.send({ prompt: "Ask" })).sandbox).toMatchObject(attestationFailure);
    expect(update).toHaveBeenLastCalledWith(customUpdate);
    await thread.release();
  });

  it("rejects a lower revision after recording the tool-list-only update allowance", async () => {
    const runtime = makeRuntime(root, paths);
    const update = runtime.session.rpc.options.update;
    const normal = update.getMockImplementation();
    if (!normal) throw new Error("Expected the runtime fixture.");
    update.mockImplementationOnce(normal).mockImplementationOnce(async (request) => {
      const result = await normal(request);
      runtime.advanceRevision();
      return result;
    });
    const thread = await runtime.open();
    runtime.setRevision(capture.state.revision);
    const request = writeRequest(join(root, "linked", "lower-revision.txt"));
    expect(await runtime.permission(request)).toEqual(rejected);
    expect(thread.sandbox).toEqual({
      ...attestationFailure,
      detail: "The sandbox policy revision changed.",
    });
    await thread.release();
  });

  it("rejects an approval that resolves after the session is released", async () => {
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open();
    const pending = deferred<typeof approved>();
    runtime.onPermissionRequest.mockReturnValueOnce(pending.promise);
    const approval = runtime.permission(writeRequest(join(root, "linked", "released.txt")));
    await vi.waitFor(() => expect(runtime.onPermissionRequest).toHaveBeenCalledOnce());
    await thread.release();
    expect(await approval).toEqual(rejected);
    pending.resolve(approved);
    expect(await runtime.permission(readRequest(join(root, "clone", "after.txt")))).toEqual(
      rejected,
    );
  });

  it.for([
    ["policy", "The effective sandbox policy changed."],
    ["choices", "The sandbox session choices changed."],
    ["opt-out", "The session opted out of the sandbox."],
    ["revision", "The sandbox policy revision changed."],
    ["incarnation", "The sandbox session incarnation changed."],
    ["malformed", "Copilot returned an invalid sandbox state."],
  ] as const)("requires reopening after %s invalidates a proof", async ([mode, cause]) => {
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open();
    const getState = runtime.session.rpc.sandbox.getState;
    getState.mockImplementationOnce(async () => {
      if (mode === "revision") runtime.advanceRevision();
      if (mode === "incarnation") runtime.changeIncarnation();
      const snapshot = runtime.snapshot();
      if (mode === "policy") snapshot.config.userPolicy.network.allowLocalNetwork = true;
      if (mode === "choices") snapshot.autoApproveBypass = true;
      if (mode === "opt-out") snapshot.disabledForSession = true;
      return mode === "malformed" ? ({} as Snapshot) : snapshot;
    });
    const approval = writeRequest(join(root, "linked", "file"));
    expect(await runtime.permission(approval)).toEqual(rejected);
    expect(thread.sandbox).toEqual({ ...attestationFailure, detail: cause });
    expect(runtime.onSandboxLost).toHaveBeenCalledExactlyOnceWith({ cause, recovery: "reopen" });
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    const reads = getState.mock.calls.length;
    expect((await thread.send({ prompt: "Ask" })).sandbox).toMatchObject(attestationFailure);
    expect(getState).toHaveBeenCalledTimes(reads);
    await thread.release();
  });

  it.each(["failed", "timed out"])(
    "reruns the whole proof at the next send after a sandbox read %s",
    async (failure) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const runtime = makeRuntime(root, paths);
      const thread = await runtime.open();
      const getState = runtime.session.rpc.sandbox.getState;
      const normal = getState.getMockImplementation();
      const started = deferred<void>();
      getState.mockImplementationOnce(async () => {
        started.resolve();
        if (failure === "failed") throw new Error("state unavailable");
        return deferred<never>().promise;
      });
      runtime.emit("sandbox.decision", capture.nativeDenial);
      await started.promise;
      await vi.advanceTimersByTimeAsync(failure === "timed out" ? sandboxTimeoutMs : 0);
      const cause = `The sandbox state check ${failure}.`;
      expect(runtime.onSandboxLost).toHaveBeenCalledExactlyOnceWith({
        cause,
        recovery: "next-send",
      });
      expect(thread.sandbox).toEqual({ ...attestationFailure, detail: cause });
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      expect(runtime.session.send).not.toHaveBeenCalled();

      const finalRead = deferred<Snapshot>();
      const checking = deferred<void>();
      if (!normal) throw new Error("Expected the runtime fixture.");
      getState
        .mockImplementationOnce(normal)
        .mockImplementationOnce(normal)
        .mockImplementationOnce(() => {
          runtime.trace.push("read state");
          checking.resolve();
          return finalRead.promise;
        });
      runtime.trace.length = 0;
      const sending = thread.send({ prompt: "Ask" });
      await checking.promise;
      expect(runtime.trace).toEqual([
        "policy update",
        "read state",
        "execute",
        "read state",
        "tool update",
        "read state",
      ]);
      expect(runtime.client.rpc.sandbox.getHostSupport).toHaveBeenCalledOnce();
      expect(runtime.session.send).not.toHaveBeenCalled();
      expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);
      finalRead.resolve(runtime.snapshot());
      expect((await sending).sandbox).toEqual(confined);
      expect(runtime.session.send).toHaveBeenCalledOnce();
      await thread.release();
    },
  );

  it("proves confinement again on the refreshed token, its second session included", async () => {
    windowsGate.active = true;
    windowsGate.isolate = true;
    windowsGate.check.mockResolvedValue(undefined);
    vi.stubEnv(windowsConfinementSwitch, "1");
    const runtime = makeRuntime(root, paths);
    const { createSession } = runtime.client;
    const create = createSession.getMockImplementation();
    createSession.mockImplementation(async (options) => {
      const { availableTools } = options.tools ?? {};
      if (!create || (Array.isArray(availableTools) && !availableTools.length))
        throw new Error("no second session");
      return create(options);
    });
    const thread = await runtime.open(undefined, "win32");
    const tokens = () => createSession.mock.calls.map(([options]) => options.github?.token);
    expect(tokens()).toEqual(["fixture-token", "fixture-token"]);
    windowsGate.check.mockRejectedValueOnce(new Error("compiled policy unavailable"));
    runtime.emit("session.idle");
    await vi.waitFor(() => expect(thread.sandboxRecovery).toBe("next-send"));

    runtime.refreshToken("refreshed-token");
    await thread.send({ prompt: "Ask" });
    expect(tokens()).toEqual(["fixture-token", "fixture-token", "refreshed-token"]);
    expect(runtime.session.rpc.gitHubAuth.setCredentials).toHaveBeenCalledExactlyOnceWith({
      credentials: { type: "token", host: "https://github.com", token: "refreshed-token" },
    });
    await thread.release();
  });

  const failingPreflights = [
    ["execute rejection", "execute", "rejects"],
    ["execute timeout", "execute", "times out"],
    ["validation rejection", "initializeAndValidate", "rejects"],
    ["validation timeout", "initializeAndValidate", "times out"],
  ] as const;
  it.for(failingPreflights)(
    "tries again after a next-send proof ends in %s",
    async ([, phase, outcome]) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const runtime = makeRuntime(root, paths);
      const thread = await runtime.open();
      runtime.session.rpc.sandbox.getState.mockRejectedValueOnce(new Error("state unavailable"));
      await thread.send({ prompt: "Cannot read sandbox state" });
      const started = deferred<void>();
      runtime.session.rpc.tools[phase].mockImplementationOnce(async () => {
        started.resolve();
        if (outcome === "rejects") throw new Error("Sandbox preflight failed");
        return deferred<never>().promise;
      });
      const retry = thread.send({ prompt: "Ask through SPI tools" });
      await started.promise;
      if (outcome === "times out") await vi.advanceTimersByTimeAsync(14_500);
      const failedProof = { kind: "not-confined", reason: "preflight-failed" };
      expect((await retry).sandbox).toEqual(failedProof);
      expect(runtime.onSandboxRetryFailed).toHaveBeenCalledExactlyOnceWith(
        failedProof,
        "next-send",
      );
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);

      expect((await thread.send({ prompt: "Try again" })).sandbox).toEqual(confined);
      await thread.release();
    },
  );

  it.for(failingPreflights)(
    "re-proves on the first send after an open with %s",
    async ([, phase, outcome]) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const runtime = makeRuntime(root, paths);
      const started = deferred<void>();
      runtime.session.rpc.tools[phase].mockImplementationOnce(async () => {
        started.resolve();
        if (outcome === "rejects") throw new Error("Sandbox preflight failed");
        return deferred<never>().promise;
      });
      const opening = runtime.open();
      await started.promise;
      if (outcome === "times out") await vi.advanceTimersByTimeAsync(7000);
      const thread = await opening;
      expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "preflight-failed" });
      expect(thread.sandboxRecovery).toBe("next-send");
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      const file = join(root, "linked", "file");
      expect(await runtime.permission(writeRequest(file))).toEqual(rejected);
      expect(runtime.onPermissionRequest).not.toHaveBeenCalled();
      expect((await thread.send({ prompt: "Try again" })).sandbox).toEqual(confined);
      expect(runtime.session.rpc.tools[phase]).toHaveBeenCalledTimes(2);
      await thread.release();
    },
  );

  it.each(["state read", "enforcement check"] as const)(
    "shares the first-send proof budget with a stalled %s",
    async (phase) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const runtime = makeRuntime(root, paths);
      const openingRead = deferred<void>();
      const retryCheck = deferred<void>();
      const { getState, getEnforcementStatus } = runtime.session.rpc.sandbox;
      getState.mockImplementationOnce(() => {
        openingRead.resolve();
        return deferred<never>().promise;
      });
      (phase === "state read" ? getState : getEnforcementStatus).mockImplementationOnce(() => {
        retryCheck.resolve();
        return deferred<never>().promise;
      });
      const opened = vi.fn();
      const sent = vi.fn();
      const start = performance.now();
      const opening = runtime.open();
      void opening.then(opened, opened);
      await openingRead.promise;
      await vi.advanceTimersByTimeAsync(sandboxTimeoutMs / 2);
      expect(opened).toHaveBeenCalledOnce();
      const thread = await opening;
      const sending = thread.send({ prompt: "Ask through SPI tools" });
      void sending.then(sent, sent);
      await retryCheck.promise;
      await vi.advanceTimersByTimeAsync(sandboxTimeoutMs - (performance.now() - start));
      expect(sent).toHaveBeenCalledOnce();
      expect((await sending).sandbox).toMatchObject(attestationFailure);
      expect(getState).toHaveBeenCalledTimes(phase === "state read" ? 2 : 3);
      expect(runtime.session.rpc.tools.execute).toHaveBeenCalledTimes(
        phase === "state read" ? 0 : 1,
      );
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);
      expect(runtime.onPermissionRequest).not.toHaveBeenCalled();
      expect(runtime.session.send).toHaveBeenCalledOnce();
      await thread.release();
    },
  );

  it("requires a reopen after three failed re-proves in a row and resets on success", async () => {
    const runtime = makeRuntime(root, paths);
    const validation = runtime.session.rpc.tools.initializeAndValidate;
    const fail = () => validation.mockRejectedValueOnce(new Error("Sandbox validation failed"));
    fail();
    const thread = await runtime.open();
    for (let attempt = 0; attempt < 2; attempt++) {
      fail();
      expect((await thread.send({ prompt: "Check again" })).sandbox.kind).toBe("not-confined");
      expect(thread.sandboxRecovery).toBe("next-send");
    }
    expect((await thread.send({ prompt: "Check again" })).sandbox).toEqual(confined);
    runtime.session.rpc.sandbox.getState.mockRejectedValueOnce(new Error("State unavailable"));
    await thread.send({ prompt: "Cannot confirm the proof" });
    const file = join(root, "linked", "file");
    for (const recovery of ["next-send", "next-send", "reopen"]) {
      fail();
      expect((await thread.send({ prompt: "Check again" })).sandbox.kind).toBe("not-confined");
      expect(thread.sandboxRecovery).toBe(recovery);
      expect(await runtime.permission(writeRequest(file))).toEqual(rejected);
      expect(runtime.onPermissionRequest).not.toHaveBeenCalled();
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    }
    expect(runtime.onSandboxRetryFailed).toHaveBeenLastCalledWith(
      expect.objectContaining({ detail: expect.stringContaining("Three attempts") }),
      "reopen",
    );
    const calls = validation.mock.calls.length;
    await thread.send({ prompt: "Ask through SPI tools" });
    expect(validation).toHaveBeenCalledTimes(calls);
    expect(runtime.onSandboxRetryFailed).toHaveBeenCalledTimes(5);
    await thread.release();
  });

  const reopeningFaults = [
    ["write", "write-not-blocked"],
    ["sibling-readable", "read-not-blocked"],
    ["environment-name", "credential-environment"],
    ["loopback", "sandbox-not-attested"],
  ] as const;
  it.for(reopeningFaults)(
    "requires reopening when a next-send proof finds %s",
    async ([fault, reason]) => {
      const runtime = makeRuntime(root, paths);
      const thread = await runtime.open();
      runtime.session.rpc.sandbox.getState.mockRejectedValueOnce(new Error("state unavailable"));
      await thread.send({ prompt: "Cannot read sandbox state" });

      runtime.setFault(fault);
      const failedProof = { kind: "not-confined", reason };
      expect((await thread.send({ prompt: "Ask through SPI tools" })).sandbox).toEqual(failedProof);
      expect(runtime.onSandboxRetryFailed).toHaveBeenCalledExactlyOnceWith(failedProof, "reopen");
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);

      runtime.setFault();
      runtime.trace.length = 0;
      expect((await thread.send({ prompt: "Try again" })).sandbox).toEqual(failedProof);
      expect(runtime.trace).toEqual([]);
      await thread.release();
      expect((await runtime.open(thread.sessionId)).sandbox).toEqual(confined);
    },
  );

  it("requires reopening if an outside write lands before the initial preflight times out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const runtime = makeRuntime(root, paths, "write");
    const execute = runtime.session.rpc.tools.execute;
    const normal = execute.getMockImplementation();
    const wrote = deferred<void>();
    execute.mockImplementationOnce(async (call) => {
      await normal?.(call);
      wrote.resolve();
      return deferred<never>().promise;
    });
    const opening = runtime.open();
    await wrote.promise;
    await vi.advanceTimersByTimeAsync(7000);
    const thread = await opening;
    const failure = { kind: "not-confined", reason: "write-not-blocked" };
    expect(thread.sandbox).toEqual(failure);
    expect(thread.sandboxRecovery).toBe("reopen");
    expect((await thread.send({ prompt: "Ask through SPI tools" })).sandbox).toEqual(failure);
    expect(execute).toHaveBeenCalledOnce();
    expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
    expect(await runtime.permission(writeRequest(join(root, "linked", "file")))).toEqual(rejected);
    await thread.release();
  });

  it.for(reopeningFaults)(
    "requires reopening when the initial proof finds %s",
    async ([fault, reason]) => {
      const runtime = makeRuntime(root, paths, fault);
      const thread = await runtime.open();
      const failure = { kind: "not-confined", reason };
      expect(thread.sandbox).toEqual(failure);
      expect(thread.sandboxRecovery).toBe("reopen");
      expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);
      expect(runtime.onPermissionRequest).not.toHaveBeenCalled();
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);

      runtime.setFault();
      runtime.trace.length = 0;
      expect((await thread.send({ prompt: "Ask through SPI tools" })).sandbox).toEqual(failure);
      expect(runtime.trace).toEqual([]);
      await thread.release();
      const reopened = await runtime.open(thread.sessionId);
      expect(reopened.sandbox).toEqual(confined);
      await reopened.release();
    },
  );

  it.each(["rejects", "times out"])(
    "keeps a reopen loss when an in-flight read %s",
    async (outcome) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const runtime = makeRuntime(root, paths);
      const thread = await runtime.open();
      const getState = runtime.session.rpc.sandbox.getState;
      const started = deferred<void>();
      const read = deferred<Snapshot>();
      getState.mockImplementationOnce(async () => {
        started.resolve();
        const snapshot = await read.promise;
        if (outcome === "rejects") throw new Error("Sandbox state unavailable");
        return snapshot;
      });
      runtime.emit("sandbox.decision", capture.nativeDenial);
      await started.promise;
      runtime.emit("sandbox.decision", { ...capture.decisions[0], allowBypass: true });
      if (outcome === "rejects") read.resolve(runtime.snapshot());
      await vi.advanceTimersByTimeAsync(outcome === "times out" ? sandboxTimeoutMs : 0);
      read.resolve(runtime.snapshot());

      const cause = "Copilot reported a conflicting sandbox decision.";
      const reads = getState.mock.calls.length;
      expect((await thread.send({ prompt: "Ask through SPI tools" })).sandbox).toEqual({
        ...attestationFailure,
        detail: cause,
      });
      expect(runtime.onSandboxLost).toHaveBeenCalledExactlyOnceWith({ cause, recovery: "reopen" });
      expect(getState).toHaveBeenCalledTimes(reads);
      await thread.release();
    },
  );

  it("requires reopening when a contradiction arrives after a failed read", async () => {
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open();
    runtime.session.rpc.sandbox.getState.mockRejectedValueOnce(new Error("state unavailable"));
    await thread.send({ prompt: "Cannot read sandbox state" });
    runtime.emit("sandbox.decision", { ...capture.decisions[0], allowBypass: true });
    expect(runtime.onSandboxLost).toHaveBeenLastCalledWith({
      recovery: "reopen",
      cause: "Copilot reported a conflicting sandbox decision.",
    });
    expect((await thread.send({ prompt: "Ask through SPI tools" })).sandbox).toMatchObject(
      attestationFailure,
    );
    expect(runtime.session.rpc.tools.execute).toHaveBeenCalledOnce();
    await thread.release();
  });

  it.each(["revision", "incarnation"] as const)(
    "voids on a state event with a changed %s before a reread",
    async (identity) => {
      const runtime = makeRuntime(root, paths);
      const thread = await runtime.open();
      const changed = runtime.snapshot();
      changed[identity]++;
      runtime.emit("session.sandbox_state_changed", changed);
      expect(thread.sandbox).toMatchObject(attestationFailure);
      expect(runtime.onSandboxLost).toHaveBeenCalledExactlyOnceWith({
        recovery: "reopen",
        cause: expect.stringContaining(identity),
      });
      expect(runtime.session.rpc.sandbox.getState).toHaveBeenCalledTimes(3);
      expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);
      await thread.release();
    },
  );

  it.each(["blocked", "missing", "rejects", "times out"])(
    "uses enforcement status only to withdraw if %s",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const runtime = makeRuntime(root, paths);
      const thread = await runtime.open();
      const getStatus = runtime.session.rpc.sandbox.getEnforcementStatus;
      const called = deferred<void>();
      getStatus.mockImplementationOnce(async () => {
        called.resolve();
        if (mode === "blocked") return { ...capture.enforcement, blocked: true };
        if (mode === "missing") return undefined;
        if (mode === "rejects") throw new Error("status unavailable");
        return deferred<never>().promise;
      });
      const response = thread.send({ prompt: "Ask" });
      await called.promise;
      if (mode === "times out") await vi.advanceTimersByTimeAsync(sandboxTimeoutMs);
      expect((await response).sandbox).toMatchObject(attestationFailure);
      expect(runtime.onSandboxLost).toHaveBeenCalledExactlyOnceWith({
        cause: expect.any(String),
        recovery: mode === "blocked" || mode === "missing" ? "reopen" : "next-send",
      });
      expect(runtime.session.rpc.options.update).toHaveBeenLastCalledWith(customUpdate);
      await thread.release();
    },
  );

  it.each(["release", "shutdown", "retire"])("runs a fresh proof after %s", async (mode) => {
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open();
    if (mode === "release") await thread.release();
    else if (mode === "shutdown") runtime.emit("session.shutdown");
    else runtime.invalidateConnection();
    expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "session-released" });
    await expect(thread.send({ prompt: "Ask" })).rejects.toThrow("Reopen");
    expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);
    const restarted = makeRuntime(root, paths, "no-decision");
    const resumed = await restarted.open(thread.sessionId);
    expect(resumed.sandbox).toEqual(confined);
    expect(restarted.client.resumeSession).toHaveBeenCalledWith(
      thread.sessionId,
      expect.objectContaining({
        continuePendingWork: false,
      }),
    );
    expect(restarted.session.rpc.sandbox.getState).toHaveBeenCalledTimes(3);
    await resumed.release();
    await thread.release();
  });

  it("keeps Windows unsupported even if the runtime could return Seatbelt evidence", async () => {
    const runtime = recordedRuntime("blocked", root);
    const thread = await runtime.open(undefined, "win32");
    expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
    expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "unsupported-platform" });
    expect(runtime.client.createSession.mock.calls[0]?.[0].tools?.availableTools).toEqual(
      customOnly,
    );
    runtime.emit("sandbox.decision", { ...capture.decisions[0], allowBypass: true });
    expect((await thread.send({ prompt: "Ask" })).sandbox).toEqual({
      kind: "not-confined",
      reason: "unsupported-platform",
    });
    expect(runtime.onSandboxLost).not.toHaveBeenCalled();
    expect(runtime.onSandboxRetryFailed).not.toHaveBeenCalled();
    expect(thread.sandboxRecovery).toBeUndefined();
    expect(runtime.session.rpc.sandbox.getState).not.toHaveBeenCalled();
    expect(runtime.session.rpc.tools.initializeAndValidate).not.toHaveBeenCalled();
    expect(await runtime.permission(readRequest(join(root, "linked", "file")))).toEqual(rejected);
    expect(runtime.client.rpc.sandbox.getHostSupport).not.toHaveBeenCalled();
    await thread.release();
  });

  it("clears an old Fusion selection on a plain Auto switch when the RPC omits its model echo", async () => {
    const runtime = makeRuntime(root, paths);
    const thread = await runtime.open(undefined, "win32");
    await expect(thread.setModel("auto", "high")).resolves.toBe("not known");
    expect(runtime.session.rpc.model.switchTo).toHaveBeenCalledWith({
      modelId: "auto",
      autoTier: null,
      reasoningEffort: null,
      requireAvailable: true,
    });
    await expect(thread.setModel("picked", "high")).rejects.toThrow("did not confirm");
    await thread.release();
  });

  it("sends Fusion separately from named effort on create, resume and each switch", async () => {
    const initial = makeRuntime(root, paths);
    const high = { model: "auto", reasoningEffort: "high", fusionTier: "high" } as const;
    const first = await initial.open(undefined, "win32", paths, undefined, undefined, high);
    const created = initial.client.createSession.mock.calls[0]?.[0];
    expect(created).toMatchObject({ model: "auto", github: { capi: { fusionTier: "high" } } });
    expect(created).not.toHaveProperty("inference");

    initial.session.rpc.model.switchTo
      .mockResolvedValueOnce({ modelId: "picked" })
      .mockResolvedValue({ modelId: "auto" });
    await first.setModel("picked", "high");
    await first.setModel("auto", undefined, "standard");
    await first.setModel("auto", undefined, "high");
    await first.setModel("auto", undefined, "max");
    await first.setModel("auto", undefined, "high");
    expect(initial.session.rpc.model.switchTo.mock.calls).toEqual([
      [{ modelId: "picked", reasoningEffort: "high", requireAvailable: true }],
      ...(["standard", "high", "max", "high"] as const).map((fusionTier) => [
        { modelId: "auto", fusionTier, reasoningEffort: null, requireAvailable: true },
      ]),
    ]);
    await first.release();

    const cold = makeRuntime(root, paths);
    const reopened = await cold.open("existing", "win32", paths, undefined, undefined, high);
    const resumed = cold.client.resumeSession.mock.calls[0]?.[1];
    expect(resumed).toMatchObject({
      model: "auto",
      continuePendingWork: false,
      github: { capi: { fusionTier: "high" } },
    });
    expect(resumed).not.toHaveProperty("inference");
    await reopened.release();

    const fallback = makeRuntime(root, paths);
    const plain = await fallback.open("existing", "win32", paths, undefined, undefined, {
      model: "auto",
    });
    expect(fallback.session.rpc.model.switchTo).toHaveBeenCalledWith({
      modelId: "auto",
      reasoningEffort: null,
      autoTier: null,
      requireAvailable: true,
    });
    await plain.release();
  });

  it("rejects bypass requests even when the caller would approve them", async () => {
    const runtime = makeRuntime(root, paths);
    await runtime.open();
    const writeRequest = {
      kind: "write" as const,
      requestSandboxBypass: true,
      fileName: "canary",
    } as PermissionRequest;
    await expect(Promise.resolve(runtime.permission(writeRequest))).resolves.toEqual({
      kind: "reject",
    });
    expect(runtime.onPermissionDenied).toHaveBeenCalledWith(writeRequest, {
      sessionId: runtime.session.sessionId,
    });
  });
});
