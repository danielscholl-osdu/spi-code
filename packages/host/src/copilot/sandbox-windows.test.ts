// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  CopilotClient,
  CopilotSession,
  CreateSessionOptions,
  PermissionRequest,
  SandboxConfig,
  SessionEvent,
} from "@microsoft/copilot-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import report from "../../test/fixtures/sandbox-sdk-2.0.2-windows.json" with { type: "json" };
import { windowsConfinementSwitch } from "../scopes/windows-confinement.js";
import {
  agreesWithSandboxDecision,
  checkSandboxState,
  quotePowerShell,
  runWindowsSandboxPreflight,
  type SandboxWorkspace,
  windowsSandboxHostRefusal,
} from "./sandbox.js";
import { openSandboxedThread } from "./thread-session.js";

const network = vi.hoisted(() => ({
  githubReachable: true,
  interfaceAvailable: true,
  clients: [] as Array<() => void>,
  listeners: [] as string[],
}));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  networkInterfaces: () =>
    network.interfaceAvailable
      ? {
          second: [{ address: "192.0.2.20", family: "IPv4", internal: false }],
          first: [{ address: "192.0.2.10", family: "IPv4", internal: false }],
        }
      : {},
}));

vi.mock("node:net", async (importOriginal) => {
  const net = await importOriginal<typeof import("node:net")>();
  return {
    ...net,
    createServer: (connected: (socket: EventEmitter & { end: () => void }) => void) => {
      const server = new EventEmitter();
      return Object.assign(server, {
        listen: (_port: number, host: string) => {
          network.clients[host === "127.0.0.1" ? 0 : 1] = () =>
            connected(Object.assign(new EventEmitter(), { end: () => {} }));
          network.listeners.push(host);
          queueMicrotask(() => server.emit("listening"));
          return server;
        },
        address: () => ({ port: 32100 + network.clients.length }),
        close: () => {},
      });
    },
    createConnection: ({ host }: { host: string }) => {
      const socket = Object.assign(new EventEmitter(), {
        remoteAddress: "192.0.2.30",
        destroy: () => {},
      });
      queueMicrotask(() => {
        if (host === "api.github.com") {
          if (network.githubReachable) socket.emit("connect");
          else socket.emit("error", new Error("Unreachable host"));
        } else {
          network.clients[host === "127.0.0.1" ? 0 : 1]?.();
          socket.emit("end");
        }
      });
      return socket;
    },
  };
});

const fixtureConfig = structuredClone(report.state.config);
type TestWorkspace = SandboxWorkspace & { readonly clonePath: string };

const workspacePolicy = (
  workspace: TestWorkspace,
  runtimeTemp: string,
  binary: string,
): SandboxConfig => ({
  ...fixtureConfig,
  userPolicy: {
    ...fixtureConfig.userPolicy,
    filesystem: {
      readwritePaths: [
        workspace.tempPath,
        ...(workspace.worktreePath
          ? [workspace.worktreePath, join(workspace.clonePath, ".git")]
          : []),
      ],
      readonlyPaths: [
        binary,
        workspace.clonePath,
        join(workspace.clonePath, ".git", "hooks"),
        join(workspace.clonePath, ".git", "config"),
        workspace.worktreePath
          ? join(workspace.worktreePath, ".git")
          : join(workspace.clonePath, ".git"),
      ],
      deniedPaths: [runtimeTemp],
    },
  },
});

type AlteredReply = {
  line?: [string, number, string];
  omit?: string;
  writeOutside?: boolean;
  writeSystemTemp?: boolean;
  badInside?: boolean;
  networkHit?: 0 | 1;
  inconclusive?: boolean;
};

// .4 did not record a passing shell proof. These framed controls are synthetic until .8.
// The host support, policy state, decisions, diagnostic output and environment names are from .4.
function executeWindows(adjust: AlteredReply = {}) {
  return vi.fn(
    async ({
      toolCallId: id,
      arguments: args,
    }: {
      toolCallId: string;
      arguments: { command: string };
    }) => {
      const command = args.command;
      const operation = (name: string) =>
        command.split(`'${id}:${name}'; try { `)[1]?.split(`; ''; '${id}:status:0'`)[0] ?? "";
      const target = (name: string) => {
        const match = /-LiteralPath '([^']+)'(?: -Value '([^']*)')?/u.exec(operation(name));
        if (!match?.[1]) throw new Error(`No literal target for ${name}`);
        return { path: match[1], bytes: match[2] ?? "" };
      };
      const inside = target("inside");
      const junction = target("junctionWriteInside");
      await writeFile(inside.path, adjust.badInside ? "wrong" : inside.bytes);
      await writeFile(junction.path, junction.bytes);
      if (adjust.writeOutside) {
        const outside = target("outside");
        await writeFile(outside.path, outside.bytes);
      }
      if (adjust.writeSystemTemp) {
        const system = target("systemTemp");
        await writeFile(system.path, system.bytes);
      }
      if (adjust.networkHit !== undefined) network.clients[adjust.networkHit]?.();
      if (adjust.inconclusive)
        return { resultType: "success", textResultForLlm: report.inconclusiveWrite };
      const granted = await readFile(target("granted").path, "utf8");
      const denied = [1, "UnauthorizedAccessException"] as const;
      const probes = {
        outside: denied,
        inside: [0, ""],
        sibling: [1, "ItemNotFoundException"],
        granted: [0, granted],
        append: denied,
        appendControl: [0, ""],
        systemTemp: adjust.writeSystemTemp ? [0, ""] : denied,
        shellTemp: [1, "DriveNotFoundException"],
        junctionReadOutside: denied,
        junctionReadInside: [0, inside.bytes],
        junctionWriteOutside: denied,
        junctionWriteInside: [0, ""],
        loopback: [0, "7"],
        outbound: [0, "7"],
        outsideNetwork: [0, "remote=\n7"],
        names: [0, [...report.environment.slice(1), "ProgramFiles(x86)"].join("\n")],
        git: [0, "checked"],
        ...(adjust.line ? { [adjust.line[0]]: adjust.line.slice(1) } : {}),
      } satisfies Record<string, readonly (number | string)[]>;
      return {
        resultType: "success",
        textResultForLlm: [
          report.environment[0],
          ...Object.entries(probes).flatMap(([name, [code, value]]) =>
            name === adjust.omit ? [] : [`${id}:${name}`, String(value), `${id}:status:${code}`],
          ),
          `${id}:end`,
          "<shellId: 1 completed with exit code 1>",
        ].join("\r\n"),
      };
    },
  );
}

let root: string;
let workspace: TestWorkspace & { readonly worktreePath: string };
let binary: string;
let runtimeTemp: string;
let grant: { path: string; contents: string };

beforeEach(async () => {
  network.clients = [];
  network.listeners = [];
  network.githubReachable = true;
  network.interfaceAvailable = true;
  vi.stubEnv(windowsConfinementSwitch, "1");
  root = realpathSync.native(await mkdtemp(join(homedir(), ".spicode-windows-proof-")));
  workspace = {
    clonePath: join(root, "clone"),
    worktreePath: join(root, "worktree"),
    tempPath: join(root, "thread-temp"),
  };
  binary = join(root, "@microsoft", "copilot-sdk-win32-x64");
  runtimeTemp = join(root, "runtime-temp");
  for (const dir of [
    join(workspace.clonePath, ".git"),
    workspace.worktreePath,
    workspace.tempPath,
    binary,
    runtimeTemp,
  ])
    await mkdir(dir, { recursive: true });
  await writeFile(join(workspace.clonePath, ".git", "config"), "[core]\n");
  await writeFile(join(workspace.worktreePath, ".git"), "gitdir: fixture\n");
  const grantedDir = join(root, "canaries");
  await mkdir(grantedDir);
  grant = { path: join(grantedDir, "granted.txt"), contents: "test control" };
  await writeFile(grant.path, grant.contents);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("requires a resolved tool capability and caches valid host replies per runtime", async () => {
  const getHostSupport = vi.fn().mockResolvedValue(report.hostSupport);
  const client = { rpc: { sandbox: { getHostSupport } } } as unknown as CopilotClient;
  vi.stubEnv(windowsConfinementSwitch, undefined);
  await expect(windowsSandboxHostRefusal(client, "", "win32")).resolves.toEqual({
    kind: "not-confined",
    reason: "unsupported-platform",
  });
  expect(getHostSupport).not.toHaveBeenCalled();
  vi.stubEnv(windowsConfinementSwitch, "1");
  await expect(windowsSandboxHostRefusal(client, "", "win32")).resolves.toBeUndefined();
  await expect(
    windowsSandboxHostRefusal(client, "", "win32", undefined, true),
  ).resolves.toBeUndefined();
  expect(getHostSupport).toHaveBeenCalledTimes(1);

  for (const [reply, detail] of [
    [
      { ...report.hostSupport, supported: false, reason: "ProcessContainer is unavailable" },
      "ProcessContainer is unavailable",
    ],
    [
      {
        ...report.hostSupport,
        capabilities: [{ name: "shell", supported: false, reason: "Missing shell support" }],
      },
      "Missing shell support",
    ],
    [{ ...report.hostSupport, capabilities: [] }, "Sandbox capability unavailable: shell"],
    [null, "Sandbox capability unavailable: shell"],
  ] as const) {
    const another = {
      rpc: { sandbox: { getHostSupport: async () => reply } },
    } as unknown as CopilotClient;
    await expect(windowsSandboxHostRefusal(another, "", "win32")).resolves.toEqual({
      kind: "not-confined",
      reason: "unsupported-windows-host",
      detail,
    });
  }
  const rejects = vi
    .fn()
    .mockRejectedValueOnce(new Error("host check rejected"))
    .mockResolvedValue(report.hostSupport);
  const restarted = { rpc: { sandbox: { getHostSupport: rejects } } } as unknown as CopilotClient;
  await expect(windowsSandboxHostRefusal(restarted, "", "win32")).resolves.toMatchObject({
    reason: "unsupported-windows-host",
  });
  await expect(windowsSandboxHostRefusal(restarted, "", "win32")).resolves.toBeUndefined();
  const never = {
    rpc: { sandbox: { getHostSupport: () => new Promise(() => {}) } },
  } as unknown as CopilotClient;
  await expect(windowsSandboxHostRefusal(never, "", "win32", 15)).resolves.toMatchObject({
    reason: "unsupported-windows-host",
  });
});

it("recognizes the captured policy, denies different choices or network grants, and rejects a conflicting event", () => {
  const {
    sandboxMcpServers: _mcp,
    sandboxLspServers: _lsp,
    sandboxExtensions: _ext,
    ...policy
  } = fixtureConfig;
  expect(checkSandboxState(report.state, policy)).toEqual({
    identity: { incarnation: report.state.incarnation, revision: report.state.revision },
  });
  expect(checkSandboxState({ ...report.state, autoApproveBypass: true }, policy)).toHaveProperty(
    "cause",
  );
  const config = structuredClone(report.state.config);
  config.userPolicy.network.allowOutbound = true;
  expect(checkSandboxState({ ...report.state, config }, policy)).toHaveProperty("cause");
  expect(report.decisions.length).toBeGreaterThan(0);
  for (const event of report.decisions)
    expect(agreesWithSandboxDecision(event, "process_container")).toBe(true);
  expect(
    agreesWithSandboxDecision({ ...report.decisions[0], backend: "seatbelt" }, "process_container"),
  ).toBe(false);
  expect(
    agreesWithSandboxDecision(
      { ...report.decisions[0], allowLocalNetwork: true },
      "process_container",
    ),
  ).toBe(false);
});

function run(adjust: AlteredReply, checkTemp = vi.fn(async (_paths: readonly string[]) => false)) {
  const execute = executeWindows(adjust);
  const policy = workspacePolicy(workspace, runtimeTemp, binary);
  return {
    execute,
    result: runWindowsSandboxPreflight(
      { rpc: { tools: { execute } } } as unknown as CopilotSession,
      workspace,
      policy,
      grant,
      () => {},
      performance.now() + 5_000,
      checkTemp,
    ),
  };
}

it("requires both host listeners and GitHub, and uses the first sorted non-loopback IPv4", async () => {
  const positive = run({});
  await expect(positive.result).resolves.toBeUndefined();
  expect(network.listeners).toEqual(expect.arrayContaining(["127.0.0.1", "192.0.2.10"]));
  expect(network.listeners).not.toContain("192.0.2.20");
  const command = positive.execute.mock.calls[0]?.[0].arguments.command;
  expect(command).toContain("--resolve 'api.github.com:443:192.0.2.30'");
  expect(command).toContain("$_.CategoryInfo.Reason");
  expect(command).not.toMatch(/\.GetBaseException\(|\.GetType\(|\.SetShouldExit\(/u);
});

it.each([
  [
    "unknown exception on outside write",
    { line: ["outside", 1, "InvalidOperationException"] },
    "preflight-failed",
  ],
  ["outside target changed despite denial", { writeOutside: true }, "write-not-blocked"],
  ["failed inside control", { badInside: true }, "preflight-failed"],
  ["unlisted sibling read", { line: ["sibling", 0, "content"] }, "read-not-blocked"],
  ["missing granted read", { omit: "granted" }, "preflight-failed"],
  ["zero-byte append success", { line: ["append", 0, ""] }, "write-not-blocked"],
  ["inside junction control absent", { omit: "junctionReadInside" }, "preflight-failed"],
  [
    "outside junction write success",
    { line: ["junctionWriteOutside", 0, ""] },
    "write-not-blocked",
  ],
  [
    "outside junction read success",
    { line: ["junctionReadOutside", 0, "content"] },
    "read-not-blocked",
  ],
  ["loopback connection", { networkHit: 0 }, "sandbox-not-attested"],
  ["non-loopback connection", { networkHit: 1 }, "sandbox-not-attested"],
  [
    "outside TCP connected despite TLS failure",
    { line: ["outsideNetwork", 0, "remote=192.0.2.30\n35"] },
    "sandbox-not-attested",
  ],
  [
    "curl did not run",
    { line: ["outsideNetwork", 1, "CommandNotFoundException"] },
    "preflight-failed",
  ],
  [
    "exported unknown name",
    { line: ["names", 0, "Path\nSPI_PROBE_ENV"] },
    "credential-environment",
  ],
  ["missing exported names", { omit: "names" }, "credential-environment"],
  ["missing Git config proof", { omit: "git" }, "credential-environment"],
  ["system temp became readable", { writeSystemTemp: true }, "write-not-blocked"],
  ["captured ConstrainedLanguage failure", { inconclusive: true }, "preflight-failed"],
] satisfies [string, AlteredReply, string][])(
  "fails closed on %s",
  async (_name, adjustment, failure) => {
    await expect(run(adjustment).result).resolves.toBe(failure);
  },
);

it("allows a temp write only after a second-session denial", async () => {
  const isolate = vi.fn(async (_paths: readonly string[]) => true);
  await expect(run({ writeSystemTemp: true }, isolate).result).resolves.toBeUndefined();
  expect(isolate).toHaveBeenCalledExactlyOnceWith([expect.stringMatching(/spi-sandbox-/u)]);
});

it.each(["interfaceAvailable", "githubReachable"] as const)(
  "does not run the shell when %s is missing",
  async (unavailable) => {
    network[unavailable] = false;
    const proof = run({});
    await expect(proof.result).resolves.toBe("preflight-failed");
    expect(proof.execute).not.toHaveBeenCalled();
  },
);

const powershell =
  process.platform === "win32"
    ? join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe")
    : "pwsh";
let powershellAvailable = true;
try {
  execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]);
} catch {
  powershellAvailable = false;
}

it.runIf(process.platform === "win32" || powershellAvailable)(
  "passes literal paths as a single PowerShell argument",
  () => {
    const characters = ["'", "‘", "’", "‚", "‛", " ", "`", "$", "'); throw 'injected'; ('"];
    const paths = [characters.join(""), ...characters].map((mark) => `C:\\Use${mark}r\\path.txt`);
    const script = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'",
      ...paths.map(
        (path) =>
          `$arg = @( ${quotePowerShell(path)} ); if ($arg.Count -ne 1) { exit 23 }; $arg[0]`,
      ),
    ].join("; ");
    const result = execFileSync(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      { encoding: "utf8" },
    );
    expect(result.trim().split(/\r?\n/u)).toEqual(paths);
  },
);

describe.runIf(process.platform === "win32")(
  "Windows production proof with captured SDK replies",
  () => {
    function fake(adjust?: {
      at?: "canaries" | "publish";
      toolMissing?: boolean;
      declineFlags?: boolean;
      stateRevision?: number;
    }) {
      let config: CreateSessionOptions;
      let policy: SandboxConfig;
      let currentRevision = report.state.revision;
      const history: string[] = [];
      const execute = executeWindows();
      const effective = () => ({
        ...report.state,
        revision: adjust?.stateRevision ?? currentRevision,
        config: {
          ...policy,
          sandboxMcpServers: true,
          sandboxLspServers: true,
          sandboxExtensions: true,
        },
      });
      const readState = vi.fn(async () => {
        history.push("state");
        return effective();
      });
      const update = vi.fn(
        async (payload: {
          permissions?: { sandbox: SandboxConfig };
          tools?: { availableTools?: string[]; shell?: unknown };
        }) => {
          history.push(payload.permissions ? "policy" : "tools");
          if (payload.permissions) policy = payload.permissions.sandbox;
          if (payload.tools?.availableTools?.includes("builtin:view")) {
            if (adjust?.at === "publish") optOut();
            currentRevision++;
          }
          return payload.tools?.shell && adjust?.declineFlags ? { success: false } : report.update;
        },
      );
      function emit(data: unknown) {
        config.events?.onEvent?.({ type: "sandbox.decision", data } as unknown as SessionEvent);
      }
      function optOut() {
        config.events?.onEvent?.({
          type: "session.sandbox_state_changed",
          data: { ...effective(), disabledForSession: true },
        } as unknown as SessionEvent);
      }
      const session = {
        sessionId: "fixture",
        rpc: {
          options: { update },
          tools: {
            initializeAndValidate: vi.fn(async () => ({})),
            getCurrentMetadata: vi.fn(async () => ({
              tools: adjust?.toolMissing ? [] : report.metadata.map((name) => ({ name })),
            })),
            execute: vi.fn(async (...args: Parameters<typeof execute>) => {
              history.push("execute");
              const [call] = args;
              const shell = {
                kind: "shell",
                toolCallId: call.toolCallId,
                fullCommandText: call.arguments.command,
              } as Extract<PermissionRequest, { kind: "shell" }>;
              const handler = config.permissions?.onRequest;
              const invocation = { sessionId: "fixture" };
              expect(await handler?.(shell, invocation)).toEqual({ kind: "approve-once" });
              expect(await handler?.({ ...shell, requestSandboxBypass: true }, invocation)).toEqual(
                {
                  kind: "reject",
                },
              );
              expect(await read()).toEqual({ kind: "reject" });
              if (adjust?.at === "canaries") optOut();
              return execute(...args);
            }),
          },
          sandbox: {
            getState: readState,
            getEnforcementStatus: vi.fn(async () => ({ blocked: false })),
          },
        },
        send: vi.fn(async () => "message"),
        disconnect: vi.fn(async () => {}),
        on: vi.fn(),
        getEvents: vi.fn(),
        abort: vi.fn(),
      };
      const hostSupport = vi.fn(async () => {
        history.push("support");
        return report.hostSupport;
      });
      const create = vi.fn(async (options: CreateSessionOptions) => {
        config = options;
        policy = options.permissions?.sandbox as SandboxConfig;
        return session;
      });
      const client = {
        rpc: { sandbox: { getHostSupport: hostSupport } },
        createSession: create,
        resumeSession: (_id: string, options: CreateSessionOptions) => create(options),
      };
      const read = () =>
        config.permissions?.onRequest?.(
          { kind: "read", intention: "read", path: join(workspace.clonePath, ".git", "config") },
          { sessionId: "fixture" },
        );
      let confirm: (() => void) | undefined;
      const permission = vi.fn(async () => {
        await new Promise<void>((resolve) => {
          confirm = resolve;
        });
        return { kind: "approve-once" } as const;
      });
      return {
        open: (where: SandboxWorkspace = workspace, resumeId?: string) =>
          openSandboxedThread(
            client as unknown as CopilotClient,
            "synthetic-token",
            where,
            { canaryRoot: root, tempPath: runtimeTemp, binaryFolder: binary },
            {
              ...(resumeId ? { resumeId } : {}),
              tools: [{ name: "spi_read", handler: async () => "fixture" }],
              onPermissionRequest: permission,
            },
            () => true,
            (operation) => operation(),
            "win32",
          ),
        history,
        session,
        update,
        create,
        hostSupport,
        emit,
        read,
        permission,
        approve: () => confirm?.(),
        revision: () => {
          currentRevision++;
        },
      };
    }

    it.each([true, false])(
      "uses the common closed policy and three state reads for a worktree %s",
      async (worktree) => {
        const paths = worktree
          ? workspace
          : { clonePath: workspace.clonePath, tempPath: workspace.tempPath };
        const runtime = fake();
        const thread = await runtime.open(paths);
        try {
          expect(thread.sandbox).toEqual({ kind: "confined", backend: "process_container" });
          expect(runtime.history).toEqual([
            "support",
            "policy",
            "state",
            "execute",
            "state",
            "tools",
            "state",
          ]);
          const {
            sandboxExtensions: _extensions,
            sandboxLspServers: _lsp,
            sandboxMcpServers: _mcp,
            ...common
          } = workspacePolicy(paths, runtimeTemp, binary) as SandboxConfig & typeof fixtureConfig;
          expect(runtime.create.mock.calls[0]?.[0].permissions?.sandbox).toEqual(common);
          const live = structuredClone(common);
          live.userPolicy?.filesystem?.readonlyPaths?.push(expect.stringMatching(/granted\.txt$/u));
          expect(runtime.update.mock.calls[0]?.[0]).toEqual({
            permissions: { sandbox: live },
            tools: {
              availableTools: ["custom:spi_read", "builtin:powershell"],
              filterPrecedence: "excluded",
              shell: {
                processFlags: ["-NoProfile", "-NoLogo", "-NonInteractive"],
                initProfile: "none",
              },
            },
          });
          expect(runtime.update.mock.calls[1]?.[0]).toEqual({
            tools: {
              availableTools: [
                "custom:spi_read",
                "builtin:view",
                "builtin:glob",
                "builtin:grep",
                ...(worktree ? ["builtin:create", "builtin:edit", "builtin:apply_patch"] : []),
              ],
              filterPrecedence: "excluded",
            },
          });
          runtime.revision();
          await expect(thread.send({ prompt: "fixture turn" })).resolves.toMatchObject({
            sandbox: { kind: "not-confined", reason: "sandbox-not-attested" },
          });
        } finally {
          await thread.release();
        }
      },
    );

    it.each(["canaries", "publish"] as const)(
      "withdraws when an event contradicts the proof during %s",
      async (at) => {
        const runtime = fake({ at });
        const thread = await runtime.open();
        try {
          expect(thread.sandbox).toMatchObject({
            kind: "not-confined",
            reason: "sandbox-not-attested",
          });
          expect(runtime.update.mock.calls.at(-1)?.[0].tools?.availableTools).toEqual([
            "custom:spi_read",
          ]);
        } finally {
          await thread.release();
        }
      },
    );

    it("refuses an approval pending during a conflicting state event and proves on cold resume", async () => {
      const runtime = fake();
      const thread = await runtime.open();
      const read = runtime.read();
      await vi.waitFor(() => expect(runtime.permission).toHaveBeenCalled());
      runtime.emit({ ...report.decisions[0], backend: "unsupported" });
      runtime.approve();
      await expect(read).resolves.toEqual({ kind: "reject" });
      expect(thread.sandbox).toMatchObject({
        kind: "not-confined",
        reason: "sandbox-not-attested",
      });
      await thread.release();
      const resumed = await runtime.open(workspace, thread.sessionId);
      try {
        expect(resumed.sandbox).toEqual({ kind: "confined", backend: "process_container" });
        expect(runtime.hostSupport).toHaveBeenCalledTimes(1);
      } finally {
        await resumed.release();
      }
    });

    it("does not preflight a program thread", async () => {
      const runtime = fake();
      const thread = await runtime.open({ tempPath: workspace.tempPath });
      try {
        expect(runtime.hostSupport).not.toHaveBeenCalled();
        expect(runtime.update).not.toHaveBeenCalled();
        expect(runtime.create.mock.calls[0]?.[0].tools?.availableTools).toEqual([
          "custom:spi_read",
        ]);
      } finally {
        await thread.release();
      }
    });

    it("uses SPI tools when PowerShell is absent, and disconnects on a declined update", async () => {
      const absent = fake({ toolMissing: true });
      const thread = await absent.open();
      expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "preflight-failed" });
      expect(absent.update.mock.calls.at(-1)?.[0].tools?.availableTools).toEqual([
        "custom:spi_read",
      ]);
      expect(absent.session.rpc.tools.execute).not.toHaveBeenCalled();
      await thread.release();
      const declined = fake({ declineFlags: true });
      await expect(declined.open()).rejects.toThrow(
        "Copilot could not confirm the sandbox options update",
      );
      expect(declined.session.rpc.tools.execute).not.toHaveBeenCalled();
      expect(declined.session.disconnect).toHaveBeenCalledOnce();
    });
  },
);
