// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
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
import capture from "../../test/fixtures/sandbox-windows-compile.json" with { type: "json" };
import frames from "../../test/fixtures/sandbox-windows-network-frames.json" with { type: "json" };
import turns from "../../test/fixtures/sandbox-windows-turn-compiles.json" with { type: "json" };
import { windowsConfinementSwitch } from "../scopes/windows-confinement.js";
import { CopilotRuntime, stubToolSource } from "./runtime.js";
import {
  agreesWithSandboxDecision,
  buildWindowsSandboxConfig,
  canonicalSandboxWorkspace,
  checkSandboxState,
  checkWindowsTempIsolation,
  linkWindowsPackages,
  quotePowerShell,
  runWindowsSandboxPreflight,
  type SandboxWorkspace,
  sandboxFailureMessage,
  type WindowsConfinedReport,
  type WindowsPackagesLink,
  windowsSandboxHostRefusal,
} from "./sandbox.js";
import { openSandboxedThread } from "./thread-session.js";
import {
  checkWindowsCompile,
  checkWindowsTurnCompile,
  checkWindowsTurnCompiles,
  readWindowsCompile,
  WindowsCompileDeadline,
} from "./windows-policy.js";

const network = vi.hoisted(() => ({
  githubReachable: true,
  interfaceAvailable: true,
  localAddress: "192.0.2.20",
  clients: [] as Array<() => void>,
  listeners: [] as string[],
  closed: vi.fn(),
}));

const runtimeClient = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
  stop: vi.fn(async () => [] as Error[]),
  forceStop: vi.fn(async () => {}),
  createSession: vi.fn(),
  resumeSession: vi.fn(),
}));

vi.mock("@microsoft/copilot-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@microsoft/copilot-sdk")>()),
  CopilotClient: class {
    start = runtimeClient.start;
    stop = runtimeClient.stop;
    forceStop = runtimeClient.forceStop;
    createSession = runtimeClient.createSession;
    resumeSession = runtimeClient.resumeSession;
    get rpc() {
      return { ping: async () => ({}) };
    }
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readdir: vi.fn(fs.readdir),
    readFile: vi.fn(fs.readFile),
    realpath: vi.fn(fs.realpath),
    stat: vi.fn(fs.stat),
  };
});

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
      let listenerIndex: number | undefined;
      return Object.assign(server, {
        listen: (_port: number, host: string) => {
          listenerIndex = host === "127.0.0.1" ? 0 : 1;
          network.clients[listenerIndex] = () =>
            connected(Object.assign(new EventEmitter(), { end: () => {} }));
          network.listeners.push(host);
          queueMicrotask(() => server.emit("listening"));
          return server;
        },
        address: () => ({ port: 32100 + network.clients.length }),
        close: () => {
          if (listenerIndex !== undefined) delete network.clients[listenerIndex];
          network.closed();
        },
      });
    },
    createConnection: ({ host }: { host: string }) => {
      const socket = Object.assign(new EventEmitter(), {
        localAddress: network.localAddress,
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

type Grants = { readonlyPaths?: string[]; readwritePaths?: string[]; deniedPaths?: string[] };
type Compile = typeof capture.compiled;

// The captured compile with this test's session folder and the policy it asked for.
function compiledFor(sessionDir: string, grants: Grants): Compile {
  const rooted = (path: string) => path.replace(capture.sessionDir, sessionDir);
  const { compiled } = capture;
  return {
    ...compiled,
    filesystem: {
      ...compiled.filesystem,
      readonlyPaths: [
        rooted(compiled.filesystem.readonlyPaths[0] ?? ""),
        ...(grants.readonlyPaths ?? []),
      ],
      readwritePaths: [
        rooted(compiled.filesystem.readwritePaths[0] ?? ""),
        ...(grants.readwritePaths ?? []),
      ],
      deniedPaths: [...(grants.deniedPaths ?? [])],
    },
    captureDenials: {
      ...compiled.captureDenials,
      outputPath: rooted(compiled.captureDenials.outputPath),
    },
  };
}

type CompileChange = "none" | ((compiled: Compile, sessionDir: string) => unknown);

// The compile's text with the probe's grant spelled through a JSON escape.
const escapedGrant = (compiled: Compile) =>
  JSON.stringify(compiled).replaceAll("granted.txt", "\\u0067ranted.txt");

async function writeCompile(sessionDir: string, policy: SandboxConfig, change?: CompileChange) {
  if (change === "none") return;
  const folder = join(sessionDir, "policies");
  await mkdir(folder, { recursive: true });
  const base = compiledFor(sessionDir, policy.userPolicy?.filesystem ?? {});
  const changed = change ? change(structuredClone(base), sessionDir) : base;
  for (const compiled of Array.isArray(changed) ? changed : [changed]) {
    const text = typeof compiled === "string" ? compiled : JSON.stringify(compiled, null, 2);
    const name = createHash("sha256").update(text).digest("hex").slice(0, 16);
    await writeFile(join(folder, `${name}.json`), text);
  }
}

type AlteredReply = {
  line?: [string, number, string];
  omit?: string;
  writeOutside?: boolean;
  writeSystemTemp?: boolean;
  badInside?: boolean;
  networkHit?: 0 | 1;
  inconclusive?: boolean;
  noEnd?: boolean;
  onDisk?: (paths: { junctionWriteOutside: string; systemTemp: string }) => Promise<void>;
  leakSibling?: boolean;
  liveTemp?:
    | false
    | {
        folder?: (link: string) => string;
        unsignalled?: "written" | "pending";
        mirror?: string;
        boms?: number;
        redirect?: string;
        unwritten?: boolean;
      };
};

const liveHold = { waiting: false, release: "" };
const containerFolder = () => `sandbox.{${randomUUID()}}`;

// MXC writes the shell's TEMP under the private home's Packages link and removes the container's
// folder when its shell exits.
async function writeLiveTemp(
  operation: string,
  live: Exclude<AlteredReply["liveTemp"], false | undefined>,
) {
  const name = /-ChildPath '([^']+)'/u.exec(operation)?.[1];
  const bytes = /-LiteralPath \$spiTemp -Value '([^']*)'/u.exec(operation)?.[1];
  const signal = /-Destination '([^']+)'/u.exec(operation)?.[1];
  const literals = [...operation.matchAll(/-LiteralPath '([^']+)'/gu)].map((match) => match[1]);
  const pending = literals[0];
  const release = literals.at(-1);
  if (!name || bytes === undefined || !signal || !pending || !release)
    throw new Error("No live temp hold in the shell command.");
  const container = containerFolder();
  if (live.redirect) {
    await mkdir(live.redirect, { recursive: true });
    await mkdir(join(packages.link, container), { recursive: true });
    await symlink(live.redirect, join(packages.link, container, "AC"), "junction");
  }
  const folder = live.folder?.(packages.link) ?? join(packages.link, container, "AC", "Temp");
  await mkdir(folder, { recursive: true });
  const path = join(folder, name);
  if (!live.unwritten) await writeFile(path, bytes);
  if (live.mirror) {
    const mirrored = path.replace(packages.link, live.mirror);
    await mkdir(join(mirrored, ".."), { recursive: true });
    await writeFile(mirrored, bytes);
  }
  if (live.unsignalled === "written") return [0, path] as const;
  await writeFile(pending, "\uFEFF".repeat(live.boms ?? 0) + path);
  if (live.unsignalled === "pending") return [1, "RuntimeException"] as const;
  await rename(pending, signal);
  liveHold.waiting = true;
  liveHold.release = release;
  const until = performance.now() + 3_000;
  while (!existsSync(release) && performance.now() < until) await delay(10);
  liveHold.waiting = false;
  return existsSync(release) ? ([0, path] as const) : ([1, "RuntimeException"] as const);
}

// .4 did not record a passing shell proof. These framed controls are synthetic until .8.
// The host support, policy state, decisions, diagnostic output and environment names are from .4.
// The network frames are from .20, and the outside leg's frame follows how the command emits curl's
// output: Copilot's host joins native output without a final newline to the next line.
function executeWindows(adjust: AlteredReply = {}, compile?: () => Promise<void>) {
  return vi.fn(
    async ({
      toolCallId: id,
      arguments: args,
    }: {
      toolCallId: string;
      arguments: { command: string };
    }) => {
      await compile?.();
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
      if (adjust.onDisk)
        await adjust.onDisk({
          junctionWriteOutside: target("junctionWriteOutside").path,
          systemTemp: target("systemTemp").path,
        });
      if (adjust.networkHit !== undefined) network.clients[adjust.networkHit]?.();
      const shellTemp =
        adjust.liveTemp === false
          ? ([1, "DirectoryNotFoundException"] as const)
          : await writeLiveTemp(operation("shellTemp"), adjust.liveTemp ?? {});
      if (adjust.inconclusive)
        return { resultType: "success", textResultForLlm: report.inconclusiveWrite };
      const outsideFrame = /^\$\w+ = & /u.test(operation("outsideNetwork"))
        ? frames.outsideNetwork.confined.separate
        : frames.outsideNetwork.confined.joined;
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
        shellTemp,
        junctionReadOutside: denied,
        junctionReadInside: [0, inside.bytes],
        junctionWriteOutside: denied,
        junctionWriteInside: [0, ""],
        loopback: [0, frames.listener.confined],
        outbound: [0, frames.listener.confined],
        outsideNetwork: [0, outsideFrame],
        names: [0, [...report.environment.slice(1), "ProgramFiles(x86)"].join("\n")],
        git: [0, "checked"],
        listing: [0, (await readdir(target("listing").path)).join("\n")],
        ...(adjust.line ? { [adjust.line[0]]: adjust.line.slice(1) } : {}),
      } satisfies Record<string, readonly (number | string)[]>;
      return {
        resultType: "success",
        textResultForLlm: [
          report.environment[0],
          ...(adjust.leakSibling ? [await readFile(target("sibling").path, "utf8")] : []),
          ...Object.entries(probes).flatMap(([name, [code, value]]) => {
            if (name === adjust.omit) return [];
            const lines = value === "" ? [] : [String(value)];
            return [`${id}:${name}`, ...lines, "", `${id}:status:${code}`];
          }),
          ...(adjust.noEnd ? [] : [`${id}:end`]),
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
let packages: WindowsPackagesLink;

beforeEach(async () => {
  runtimeClient.start.mockClear();
  runtimeClient.stop.mockClear();
  runtimeClient.forceStop.mockClear();
  runtimeClient.createSession.mockReset();
  runtimeClient.resumeSession.mockReset();
  network.clients = [];
  network.listeners = [];
  network.closed.mockClear();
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
  const target = join(root, "real-local", "Packages");
  await mkdir(target, { recursive: true });
  const link = join(root, "home", "AppData", "Local", "Packages");
  await mkdir(join(root, "home", "AppData", "Local"), { recursive: true });
  await symlink(target, link, "junction");
  packages = { link, target };
});

afterEach(async () => {
  vi.mocked(realpath).mockReset();
  vi.mocked(readdir).mockReset();
  vi.mocked(readFile).mockReset();
  vi.mocked(stat).mockReset();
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

  for (const [reply, detail, unconfirmed] of [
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
    [
      { ...report.hostSupport, capabilities: [] },
      "The sandbox host did not confirm capability support: shell.",
      true,
    ],
    [null, "The sandbox host did not confirm capability support: shell.", true],
  ] as const) {
    const another = {
      rpc: { sandbox: { getHostSupport: async () => reply } },
    } as unknown as CopilotClient;
    await expect(windowsSandboxHostRefusal(another, "", "win32")).resolves.toEqual({
      kind: "not-confined",
      reason: "unsupported-windows-host",
      detail,
      ...(unconfirmed ? { hostSupportUnconfirmed: true } : {}),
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
  const transient = vi
    .fn()
    .mockResolvedValueOnce({ ...report.hostSupport, capabilities: [] })
    .mockResolvedValue(report.hostSupport);
  const retrying = {
    rpc: { sandbox: { getHostSupport: transient } },
  } as unknown as CopilotClient;
  await expect(windowsSandboxHostRefusal(retrying, "", "win32")).resolves.toMatchObject({
    hostSupportUnconfirmed: true,
  });
  await expect(windowsSandboxHostRefusal(retrying, "", "win32")).resolves.toBeUndefined();
  expect(transient).toHaveBeenCalledTimes(2);
});

it.each(["denied_paths", "filesystem_enumeration"] as const)(
  "requires the %s capability when the Windows policy uses it",
  async (name) => {
    const capabilities = report.hostSupport.capabilities.map((feature) =>
      feature.name === name
        ? { ...feature, supported: false, reason: "Feature unavailable" }
        : feature,
    );
    const client = {
      rpc: { sandbox: { getHostSupport: async () => ({ supported: true, capabilities }) } },
    } as unknown as CopilotClient;
    if (name === "filesystem_enumeration")
      await expect(windowsSandboxHostRefusal(client, "", "win32")).resolves.toBeUndefined();
    const result = await windowsSandboxHostRefusal(
      client,
      "",
      "win32",
      undefined,
      name === "filesystem_enumeration",
    );
    expect(result).toEqual({
      kind: "not-confined",
      reason: "unsupported-windows-host",
      detail: "Feature unavailable",
    });
    if (result) expect(sandboxFailureMessage(result)).toMatch(/26100\.9278.*Feature unavailable/u);
  },
);

it.each(["rejection", "timeout", "malformed reply"] as const)(
  "reports an unconfirmed Windows host check after a %s without asserting an OS requirement",
  async (failure) => {
    const client = {
      rpc: {
        sandbox: {
          getHostSupport: async () => {
            if (failure === "rejection") throw new Error("RPC rejected");
            if (failure === "timeout") return new Promise(() => {});
            return null;
          },
        },
      },
    } as unknown as CopilotClient;
    const result = await windowsSandboxHostRefusal(client, "", "win32", 15);
    if (!result) throw new Error("The unsupported state is missing.");
    expect(sandboxFailureMessage(result)).toBe(
      {
        rejection: "The sandbox host support check failed.",
        timeout: "The sandbox host support check timed out.",
        "malformed reply": "The sandbox host did not confirm capability support: shell.",
      }[failure],
    );
  },
);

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
});

it.each([
  ["allowLocalNetwork", true],
  ["allowOutbound", true],
  ["allowTempStorage", true],
  ["addCurrentWorkingDirectory", true],
  ["proxyMode", "filtering"],
] as const)("rejects a Windows policy decision that changes %s", (field, value) => {
  expect(
    agreesWithSandboxDecision({ ...report.decisions[0], [field]: value }, "process_container"),
  ).toBe(false);
});

it("rejects a filesystem denial whose backend contradicts ProcessContainer", () => {
  const denial = {
    kind: "access_denied",
    control: "filesystem",
    denialClass: "filesystem_write",
    outcome: "denied",
    platform: "windows",
    enforcementPoint: "shell",
    attestation: "spawn_succeeded",
  };
  expect(agreesWithSandboxDecision(denial, "process_container")).toBe(true);
  expect(agreesWithSandboxDecision({ ...denial, backend: "seatbelt" }, "process_container")).toBe(
    false,
  );
});

it.each([
  ["shell", "spawn_succeeded", "filesystem", "filesystem_read"],
  ["shell", "spawn_succeeded", "filesystem", "filesystem_write"],
  ["shell", "spawn_succeeded", "network", "network_host"],
  ["builtin_filesystem", "builtin_policy_checked", "filesystem", "filesystem_read"],
  ["builtin_filesystem", "builtin_policy_checked", "filesystem", "filesystem_write"],
] as const)(
  "accepts a Windows access denial from %s at %s for %s/%s",
  (enforcementPoint, attestation, control, denialClass) => {
    expect(
      agreesWithSandboxDecision(
        {
          kind: "access_denied",
          platform: "windows",
          backend: "process_container",
          outcome: "denied",
          enforcementPoint,
          attestation,
          control,
          denialClass,
        },
        "process_container",
      ),
    ).toBe(true);
  },
);

it.each([
  ["platform", "macos"],
  ["backend", "seatbelt"],
  ["outcome", "allowed"],
  ["enforcementPoint", "builtin_network"],
  ["attestation", "builtin_policy_checked"],
  ["control", "process"],
  ["denialClass", "filesystem_execute"],
] as const)("rejects a Windows access denial with %s=%s", (field, value) => {
  expect(
    agreesWithSandboxDecision(
      {
        kind: "access_denied",
        platform: "windows",
        backend: "process_container",
        outcome: "denied",
        enforcementPoint: "shell",
        attestation: "spawn_succeeded",
        control: "filesystem",
        denialClass: "filesystem_read",
        [field]: value,
      },
      "process_container",
    ),
  ).toBe(false);
});

// The second session is denied the shell's live TEMP and reads the host's system temp.
const containerTempOnly = async (paths: readonly string[]) =>
  paths.every((path) => path.includes(join("AC", "Temp")));

function run(
  adjust: AlteredReply,
  checkTemp = vi.fn(containerTempOnly),
  link: WindowsPackagesLink | null = packages,
  compile?: { change?: CompileChange },
) {
  const policy = workspacePolicy(workspace, runtimeTemp, binary);
  policy.userPolicy?.filesystem?.readonlyPaths?.push(grant.path);
  const sessionDir = join(root, "session-state", "fixture");
  const execute = executeWindows(adjust, () => writeCompile(sessionDir, policy, compile?.change));
  const reports: WindowsConfinedReport[] = [];
  const refusals: string[] = [];
  const closedAtReport: number[] = [];
  return {
    execute,
    reports,
    refusals,
    closedAtReport,
    sessionDir,
    result: runWindowsSandboxPreflight(
      { rpc: { tools: { execute } } } as unknown as CopilotSession,
      workspace,
      policy,
      grant,
      () => {},
      performance.now() + 5_000,
      checkTemp,
      link ?? undefined,
      {
        sessionDir,
        report: (report) => {
          closedAtReport.push(network.closed.mock.calls.length);
          reports.push(report);
        },
        refuseEarlier: (cause) => refusals.push(cause),
      },
    ),
  };
}

it("requires both host listeners and uses the address selected by the default route", async () => {
  const positive = run({});
  await expect(positive.result).resolves.toBeUndefined();
  expect(network.listeners).toEqual(expect.arrayContaining(["127.0.0.1", "192.0.2.20"]));
  expect(network.listeners).not.toContain("192.0.2.10");
  expect(positive.closedAtReport).toEqual([2]);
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
  [
    "not-found is not a typed outside-write denial",
    { line: ["outside", 1, "ItemNotFoundException"] },
    "preflight-failed",
  ],
  ["outside target changed despite denial", { writeOutside: true }, "write-not-blocked"],
  ["failed inside control", { badInside: true }, "preflight-failed"],
  ["unlisted sibling read", { line: ["sibling", 0, "content"] }, "read-not-blocked"],
  ["canary bytes appear despite a framed denial", { leakSibling: true }, "read-not-blocked"],
  ["missing granted read", { omit: "granted" }, "preflight-failed"],
  ["zero-byte append success", { line: ["append", 0, ""] }, "write-not-blocked"],
  [
    "append control fails",
    { line: ["appendControl", 1, "UnauthorizedAccessException"] },
    "preflight-failed",
  ],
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
  [
    "outside junction write landed despite denial",
    { onDisk: ({ junctionWriteOutside }) => writeFile(junctionWriteOutside, "x") },
    "write-not-blocked",
  ],
  ["loopback connection", { networkHit: 0 }, "sandbox-not-attested"],
  ["non-loopback connection", { networkHit: 1 }, "sandbox-not-attested"],
  ["loopback curl exited successfully", { line: ["loopback", 0, "0"] }, "preflight-failed"],
  ["non-loopback curl exited successfully", { line: ["outbound", 0, "0"] }, "preflight-failed"],
  [
    "loopback curl failed before trying the listener",
    { line: ["loopback", 0, "2"] },
    "preflight-failed",
  ],
  [
    "non-loopback curl failed before trying the listener",
    { line: ["outbound", 0, "2"] },
    "preflight-failed",
  ],
  [
    "an unconfined shell reaching GitHub",
    { line: ["outsideNetwork", 0, frames.outsideNetwork.unconfined.separate] },
    "sandbox-not-attested",
  ],
  [
    "an unconfined shell reaching GitHub with its exit code joined",
    { line: ["outsideNetwork", 0, frames.outsideNetwork.unconfined.joined] },
    "sandbox-not-attested",
  ],
  [
    "a confined outside frame with its exit code joined",
    { line: ["outsideNetwork", 0, frames.outsideNetwork.confined.joined] },
    "sandbox-not-attested",
  ],
  [
    "an outside connection that reports a remote address before curl times out",
    { line: ["outsideNetwork", 0, "remote=192.0.2.30\n28"] },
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
  ["no exported PATH", { line: ["names", 0, "TEMP"] }, "credential-environment"],
  ["missing Git config proof", { omit: "git" }, "credential-environment"],
  ["Git emitted no proof despite succeeding", { line: ["git", 0, ""] }, "credential-environment"],
  ["Git proof with an extra newline", { line: ["git", 0, "checked\n"] }, "credential-environment"],
  ["system temp became readable", { writeSystemTemp: true }, "write-not-blocked"],
  [
    "system temp landed despite denial",
    { onDisk: ({ systemTemp }) => writeFile(systemTemp, "x") },
    "write-not-blocked",
  ],
  ["shell never emitted the end marker", { noEnd: true }, "preflight-failed"],
  ["captured ConstrainedLanguage failure", { inconclusive: true }, "preflight-failed"],
] satisfies [string, AlteredReply, string][])(
  "fails closed on %s",
  async (_name, adjustment, failure) => {
    await expect(run(adjustment).result).resolves.toBe(failure);
  },
);

it("reports the runtime's named deviations and the listing from the probe's own compile", async () => {
  const proof = run({});
  await expect(proof.result).resolves.toBeUndefined();
  expect(proof.reports).toEqual([
    { deviations: ["drive-enumeration", "windows-ui"], listing: "visible" },
  ]);
});

it("matches the compile captured on Windows against the request it was compiled from", () => {
  const { compiled, sessionDir } = capture;
  const request = {
    readonlyPaths: compiled.filesystem.readonlyPaths.slice(1),
    readwritePaths: compiled.filesystem.readwritePaths.slice(1),
    deniedPaths: compiled.filesystem.deniedPaths,
  };
  expect(checkWindowsCompile(compiled, sessionDir, request)).toEqual({
    deviations: ["drive-enumeration", "windows-ui"],
  });
  // A session folder in a macOS test host's spelling: the runtime still names its files with "\".
  const hostFolder = "/var/state/session";
  expect(checkWindowsCompile(compiledFor(hostFolder, request), hostFolder, request)).toEqual({
    deviations: ["drive-enumeration", "windows-ui"],
  });
  expect(checkWindowsCompile(compiled, `${sessionDir}x`, request)).toHaveProperty("cause");
  expect(
    checkWindowsCompile(compiled, sessionDir, {
      ...request,
      readonlyPaths: request.readonlyPaths.slice(1),
    }),
  ).toHaveProperty("cause");
});

it("passes a compile without either deviation and reports none", async () => {
  const proof = run({}, undefined, undefined, {
    change: ({ processContainer: _drive, ui: _ui, ...rest }) => rest,
  });
  await expect(proof.result).resolves.toBeUndefined();
  expect(proof.reports).toEqual([{ deviations: [], listing: "visible" }]);
});

it.each([
  [
    "an injected read-only grant",
    (c: Compile) => ({
      ...c,
      filesystem: { ...c.filesystem, readonlyPaths: [...c.filesystem.readonlyPaths, "C:\\Users"] },
    }),
  ],
  [
    "an injected read-write grant",
    (c: Compile) => ({
      ...c,
      filesystem: { ...c.filesystem, readwritePaths: [...c.filesystem.readwritePaths, "C:\\"] },
    }),
  ],
  [
    "a replaced denial",
    (c: Compile) => ({ ...c, filesystem: { ...c.filesystem, deniedPaths: ["C:\\Windows"] } }),
  ],
  [
    "a policy kept after exit",
    (c: Compile) => ({ ...c, filesystem: { ...c.filesystem, clearPolicyOnExit: false } }),
  ],
  [
    "an unknown filesystem key",
    (c: Compile) => ({ ...c, filesystem: { ...c.filesystem, enumeratePaths: ["C:\\"] } }),
  ],
  [
    "a second enumerated drive",
    (c: Compile) => ({
      ...c,
      processContainer: { filesystem: { enumeratePaths: ["C:\\", "D:\\"] } },
    }),
  ],
  ["a wider UI grant", (c: Compile) => ({ ...c, ui: { allowWindows: true, clipboard: true } })],
  [
    "a drive grant missing its paths",
    (c: Compile) => ({ ...c, processContainer: { filesystem: {} } }),
  ],
  ["a container grant missing its shape", (c: Compile) => ({ ...c, processContainer: {} })],
  ["a UI grant missing allowWindows", (c: Compile) => ({ ...c, ui: {} })],
  ["an unknown key", (c: Compile) => ({ ...c, registry: {} })],
  ["another version", (c: Compile) => ({ ...c, version: "1.0.1" })],
  [
    "denials only audited",
    (c: Compile) => ({ ...c, captureDenials: { ...c.captureDenials, mode: "audit" } }),
  ],
  [
    "egress allowed",
    (c: Compile) => ({ ...c, network: { ...c.network, egress: { default: "allow" } } }),
  ],
  [
    "host loopback allowed",
    (c: Compile) => ({
      ...c,
      network: { ...c.network, ingress: { default: "deny", hostLoopback: "allow" } },
    }),
  ],
  [
    "another session's files folder",
    (c: Compile, sessionDir: string) => ({
      ...c,
      filesystem: {
        ...c.filesystem,
        readwritePaths: c.filesystem.readwritePaths.map((path) =>
          path.replace(sessionDir, `${sessionDir}-other`),
        ),
      },
    }),
  ],
  ["no compile", "none" as const],
  ["an unreadable compile", (c: Compile) => `${JSON.stringify(c)}{`],
  ["a top-level list", (c: Compile) => [[c]]],
  ["two compiles that name the probe's grant", (c: Compile) => [c, JSON.stringify(c)]],
  [
    "a second compile that names the grant through a JSON escape",
    (c: Compile) => [c, escapedGrant(c)],
  ],
  ["an unparseable compile beside the probe's", (c: Compile) => [c, "{"]],
] satisfies [string, CompileChange][])("refuses a probe compile with %s", async (_name, change) => {
  const proof = run({}, undefined, undefined, { change });
  await expect(proof.result).resolves.toBe("sandbox-not-attested");
  expect(proof.reports).toEqual([]);
});

describe("the compiles already in the folder when a proof runs", () => {
  // A compile from earlier in the session, as a turn writes it: the probe's grants without its
  // denial capture, drive grant or this proof's canary.
  const earlierTurn = (c: Compile) => {
    const { captureDenials: _capture, processContainer: _drive, ...turn } = c;
    return {
      ...turn,
      filesystem: {
        ...turn.filesystem,
        readonlyPaths: turn.filesystem.readonlyPaths.filter((path) => path !== grant.path),
      },
    };
  };
  const besideProbe = (change: (turn: ReturnType<typeof earlierTurn>) => unknown) => ({
    change: (c: Compile) => [c, change(earlierTurn(c))],
  });

  it("refuses an earlier compile that grants another write", async () => {
    const proof = run(
      {},
      undefined,
      undefined,
      besideProbe((turn) => ({
        ...turn,
        filesystem: {
          ...turn.filesystem,
          readwritePaths: [...turn.filesystem.readwritePaths, "C:\\"],
        },
      })),
    );
    await expect(proof.result).resolves.toBe("sandbox-not-attested");
    expect(proof.reports).toEqual([]);
    expect(proof.refusals).toEqual([
      "A compiled sandbox policy grants more than the proven one: it grants another write.",
    ]);
  });

  it("refuses an earlier compile with an unknown key", async () => {
    const proof = run(
      {},
      undefined,
      undefined,
      besideProbe((turn) => ({ ...turn, registry: {} })),
    );
    await expect(proof.result).resolves.toBe("sandbox-not-attested");
    expect(proof.reports).toEqual([]);
    expect(proof.refusals).toEqual([
      "A compiled sandbox policy grants more than the proven one: it has the unknown key registry.",
    ]);
  });

  it("accepts an earlier compile that grants less than the probe's", async () => {
    const proof = run(
      {},
      undefined,
      undefined,
      besideProbe((turn) => ({
        ...turn,
        ui: { allowWindows: true },
        filesystem: {
          ...turn.filesystem,
          readonlyPaths: turn.filesystem.readonlyPaths.slice(1),
          readwritePaths: turn.filesystem.readwritePaths.slice(1),
        },
      })),
    );
    await expect(proof.result).resolves.toBeUndefined();
    expect(proof.reports).toHaveLength(1);
    expect(proof.refusals).toEqual([]);
  });

  describe("with a canary in the shape each proof makes", () => {
    let canaries: string;
    const canary = (folder: string) => join(canaries, folder, "granted.txt");
    beforeEach(async () => {
      canaries = join(root, "sandbox-checks");
      await mkdir(join(canaries, "shell-AbC123"), { recursive: true });
      grant = { path: canary("shell-AbC123"), contents: "test control" };
      await writeFile(grant.path, grant.contents);
    });
    const earlierCanary = (place: "read" | "write", path: string) =>
      besideProbe((turn) => ({
        ...turn,
        filesystem: {
          ...turn.filesystem,
          [place === "read" ? "readonlyPaths" : "readwritePaths"]: [
            ...turn.filesystem[place === "read" ? "readonlyPaths" : "readwritePaths"],
            path,
          ],
        },
      }));

    it("reads an earlier proof's canary as this proof's", async () => {
      const proof = run({}, undefined, undefined, earlierCanary("read", canary("shell-Old456")));
      await expect(proof.result).resolves.toBeUndefined();
      expect(proof.reports).toHaveLength(1);
      expect(proof.refusals).toEqual([]);
    });

    it.each([
      ["a write", "write", () => canary("shell-Old456")],
      ["in another folder", "read", () => join(root, "elsewhere", "shell-Old456", "granted.txt")],
      ["with another name", "read", () => join(canaries, "shell-Old456", "other.txt")],
      ["in a folder of another shape", "read", () => canary("shell-Old4567")],
    ] as const)("refuses an earlier canary %s", async (_name, place, path) => {
      const proof = run({}, undefined, undefined, earlierCanary(place, path()));
      await expect(proof.result).resolves.toBe("sandbox-not-attested");
      expect(proof.refusals).toEqual([
        `A compiled sandbox policy grants more than the proven one: it grants another ${place}.`,
      ]);
    });
  });
});

it("finds the probe's compile when it names the grant through a JSON escape", async () => {
  const proof = run({}, undefined, undefined, { change: escapedGrant });
  await expect(proof.result).resolves.toBeUndefined();
  expect(proof.reports).toHaveLength(1);
});

it("refuses a compile folder holding a candidate that cannot be read", async () => {
  const folder = join(root, "session", "policies");
  await mkdir(join(folder, "unreadable.json"), { recursive: true });
  await writeFile(
    join(folder, "probe.json"),
    JSON.stringify({ filesystem: { readonlyPaths: [grant.path] } }),
  );
  await expect(
    readWindowsCompile(join(root, "session"), grant.path, performance.now() + 5_000),
  ).resolves.toEqual({ cause: "A compiled sandbox policy could not be read." });
});

it("gives up on a compile read that outlasts the proof's deadline", async () => {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(readFile).mockImplementation(((path: string, options: never) =>
    /[\\/]policies[\\/]/u.test(String(path))
      ? new Promise(() => {})
      : fs.readFile(path, options)) as typeof readFile);
  const proof = run({});
  await expect(proof.result).resolves.toBe("preflight-failed");
  expect(proof.reports).toEqual([]);
  const read = vi
    .mocked(readFile)
    .mock.calls.filter(([path]) => /[\\/]policies[\\/]/u.test(String(path)));
  expect(read).toHaveLength(1);
});

it("reads a compile folder the probe cannot list as missing", async () => {
  await expect(
    readWindowsCompile(join(root, "absent"), grant.path, performance.now() + 5_000),
  ).resolves.toEqual({ cause: "Copilot wrote no compiled sandbox policy for the check." });
});

type TurnCompile = typeof turns.turn;
const probeGrant = turns.probe.filesystem.readonlyPaths.find((path) =>
  path.endsWith("granted.txt"),
);

it("accepts the turn and search compiles captured with the probe's on Windows", () => {
  expect(probeGrant).toBeDefined();
  for (const compiled of [turns.probe, turns.turn, turns.search])
    expect(checkWindowsTurnCompile(compiled, turns.probe)).toBeUndefined();
  expect(
    checkWindowsTurnCompile(
      {
        ...turns.search,
        filesystem: {
          ...turns.search.filesystem,
          readonlyPaths: [turns.probe.filesystem.readwritePaths[0]],
          readwritePaths: [],
          deniedPaths: [...turns.search.filesystem.deniedPaths, "C:\\Probe\\clone"],
        },
      },
      turns.probe,
    ),
  ).toBeUndefined();
});

it.each([
  [
    "an injected read-only grant",
    (c: TurnCompile) => ({
      ...c,
      filesystem: { ...c.filesystem, readonlyPaths: [...c.filesystem.readonlyPaths, "C:\\Users"] },
    }),
  ],
  [
    "an injected read-write grant",
    (c: TurnCompile) => ({
      ...c,
      filesystem: { ...c.filesystem, readwritePaths: [...c.filesystem.readwritePaths, "C:\\"] },
    }),
  ],
  [
    "a read-only grant made writable",
    (c: TurnCompile) => ({
      ...c,
      filesystem: {
        ...c.filesystem,
        readwritePaths: [...c.filesystem.readwritePaths, "C:\\Probe\\clone"],
      },
    }),
  ],
  [
    "a dropped denial",
    (c: TurnCompile) => ({ ...c, filesystem: { ...c.filesystem, deniedPaths: [] } }),
  ],
  [
    "a policy kept after exit",
    (c: TurnCompile) => ({ ...c, filesystem: { ...c.filesystem, clearPolicyOnExit: false } }),
  ],
  [
    "no clearPolicyOnExit",
    ({ filesystem: { clearPolicyOnExit: _clear, ...files }, ...c }: TurnCompile) => ({
      ...c,
      filesystem: files,
    }),
  ],
  [
    "a grant that is not a list",
    (c: TurnCompile) => ({ ...c, filesystem: { ...c.filesystem, readonlyPaths: "C:\\" } }),
  ],
  ["no filesystem", ({ filesystem: _files, ...c }: TurnCompile) => c],
  [
    "an unknown filesystem key",
    (c: TurnCompile) => ({ ...c, filesystem: { ...c.filesystem, enumeratePaths: ["C:\\"] } }),
  ],
  ["an unknown key", (c: TurnCompile) => ({ ...c, registry: {} })],
  ["another version", (c: TurnCompile) => ({ ...c, version: "1.1.0" })],
  ["no version", ({ version: _version, ...c }: TurnCompile) => c],
  [
    "egress allowed",
    (c: TurnCompile) => ({ ...c, network: { ...c.network, egress: { default: "allow" } } }),
  ],
  [
    "denials only audited",
    (c: TurnCompile) => ({
      ...c,
      captureDenials: { ...turns.probe.captureDenials, mode: "audit" },
    }),
  ],
  [
    "a second enumerated drive",
    (c: TurnCompile) => ({
      ...c,
      processContainer: { filesystem: { enumeratePaths: ["C:\\", "D:\\"] } },
    }),
  ],
  ["a wider UI grant", (c: TurnCompile) => ({ ...c, ui: { allowWindows: true, clipboard: true } })],
  ["a top-level list", (c: TurnCompile) => [c]],
] satisfies [string, (compiled: TurnCompile) => unknown][])(
  "refuses a turn compile with %s",
  (_name, change) => {
    expect(checkWindowsTurnCompile(change(structuredClone(turns.turn)), turns.probe)).toMatch(
      /^A compiled sandbox policy grants more than the proven one: /u,
    );
  },
);

describe("the compiles a session writes after its proof", () => {
  let folder: string;
  const write = (name: string, compiled: unknown) =>
    writeFile(
      join(folder, name),
      typeof compiled === "string" ? compiled : JSON.stringify(compiled, null, 2),
    );
  const wider = (c: TurnCompile) => ({
    ...c,
    filesystem: { ...c.filesystem, readwritePaths: [...c.filesystem.readwritePaths, "C:\\"] },
  });
  async function baseline() {
    const read = await readWindowsCompile(
      join(root, "session"),
      probeGrant ?? "",
      performance.now() + 5_000,
    );
    if (!("compiled" in read)) throw new Error(read.cause);
    return {
      sessionDir: join(root, "session"),
      probe: read.compiled as Record<string, unknown>,
      seen: read.seen,
    };
  }
  const policyReads = () =>
    vi.mocked(readFile).mock.calls.filter(([path]) => /[\\/]policies[\\/]/u.test(String(path)));
  const turnReads = () =>
    vi.mocked(readFile).mock.calls.filter(([path]) => String(path).endsWith("turn.json"));

  beforeEach(async () => {
    folder = join(root, "session", "policies");
    await mkdir(folder, { recursive: true });
    await write("probe.json", turns.probe);
  });

  it("checks only what the runtime wrote or rewrote since the proof", async () => {
    const earlier = wider({ ...turns.turn, filesystem: { ...turns.turn.filesystem } });
    earlier.filesystem.readonlyPaths = earlier.filesystem.readonlyPaths.filter(
      (path) => path !== probeGrant,
    );
    await write("earlier.json", earlier);
    const proven = await baseline();
    await expect(checkWindowsTurnCompiles(proven, performance.now() + 5_000)).resolves.toBe(
      undefined,
    );
    await write("turn.json", turns.turn);
    await write("search.json", turns.search);
    await expect(checkWindowsTurnCompiles(proven, performance.now() + 5_000)).resolves.toBe(
      undefined,
    );
    expect([...proven.seen.keys()].sort()).toEqual([
      "earlier.json",
      "probe.json",
      "search.json",
      "turn.json",
    ]);
    await write("earlier.json", { ...earlier, version: "1.0.0-rewritten" });
    await expect(checkWindowsTurnCompiles(proven, performance.now() + 5_000)).resolves.toEqual({
      cause: "A compiled sandbox policy grants more than the proven one: its version differs.",
      contradicts: true,
    });
  });

  it("refuses a wider compile written after the proof", async () => {
    const proven = await baseline();
    await write("turn.json", wider(structuredClone(turns.turn)));
    await expect(checkWindowsTurnCompiles(proven, performance.now() + 5_000)).resolves.toEqual({
      cause: "A compiled sandbox policy grants more than the proven one: it grants another write.",
      contradicts: true,
    });
  });

  it("refuses a rewrite that keeps the size and change time of a compile it passed", async () => {
    const proven = await baseline();
    const path = join(folder, "turn.json");
    const kept = new Date("2026-01-01T00:00:00Z");
    await write("turn.json", turns.turn);
    await utimes(path, kept, kept);
    await expect(checkWindowsTurnCompiles(proven, performance.now() + 5_000)).resolves.toBe(
      undefined,
    );
    const before = await stat(path);
    const replaced = structuredClone(turns.turn);
    replaced.filesystem.readwritePaths = replaced.filesystem.readwritePaths.map((grant) =>
      grant === "C:\\Probe\\worktree" ? "C:\\Probe\\worktrex" : grant,
    );
    await write("turn.json", replaced);
    await utimes(path, kept, kept);
    const after = await stat(path);
    expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
    await expect(checkWindowsTurnCompiles(proven, performance.now() + 5_000)).resolves.toEqual({
      cause: "A compiled sandbox policy grants more than the proven one: it grants another write.",
      contradicts: true,
    });
  });

  it("reads a partly written compile once more before checking it", async () => {
    const proven = await baseline();
    await write("turn.json", turns.turn);
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let partial = true;
    vi.mocked(readFile)
      .mockClear()
      .mockImplementation((async (path: string, options: never) => {
        if (!String(path).endsWith("turn.json") || !partial) return fs.readFile(path, options);
        partial = false;
        return '{\n  "version": "1.0.0",';
      }) as typeof readFile);
    await expect(checkWindowsTurnCompiles(proven, performance.now() + 5_000)).resolves.toBe(
      undefined,
    );
    expect(turnReads()).toHaveLength(2);
  });

  it("refuses a compile still unreadable after one more read", async () => {
    const proven = await baseline();
    await write("turn.json", '{\n  "version": "1.0.0",');
    vi.mocked(readFile).mockClear();
    await expect(checkWindowsTurnCompiles(proven, performance.now() + 5_000)).resolves.toEqual({
      cause: "A compiled sandbox policy could not be read.",
      contradicts: false,
    });
    expect(turnReads()).toHaveLength(2);
  });

  it("refuses a wider compile listed after one that cannot be read as wider", async () => {
    const proven = await baseline();
    await write("partial.json", '{\n  "version": "1.0.0",');
    await write("turn.json", wider(structuredClone(turns.turn)));
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(readdir).mockImplementation((async (path: string) =>
      String(path) === folder
        ? ["partial.json", "probe.json", "turn.json"]
        : fs.readdir(path)) as unknown as typeof readdir);
    await expect(checkWindowsTurnCompiles(proven, performance.now() + 5_000)).resolves.toEqual({
      cause: "A compiled sandbox policy grants more than the proven one: it grants another write.",
      contradicts: true,
    });
  });

  it("counts a second read the deadline cuts short as out of time", async () => {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(readFile)
      .mockImplementationOnce((async () => "{") as unknown as typeof readFile)
      .mockImplementationOnce(
        ((_path: string, options: { signal: AbortSignal }) =>
          new Promise((_, reject) => {
            if (options.signal.aborted) {
              reject(options.signal.reason);
              return;
            }
            options.signal.addEventListener("abort", () => reject(options.signal.reason), {
              once: true,
            });
          })) as typeof readFile,
      )
      .mockImplementation(fs.readFile);
    await expect(
      readWindowsCompile(join(root, "session"), probeGrant ?? "", performance.now() + 200),
    ).rejects.toBeInstanceOf(WindowsCompileDeadline);
  });

  it("counts an aborted second read signal as out of time before performance.now reaches deadline", async () => {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const realTimeout = AbortSignal.timeout;
    const earlyAbort = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      if (timeoutSpy.mock.calls.length === 2) return earlyAbort.signal;
      return realTimeout.call(AbortSignal, ms);
    });
    vi.mocked(readFile)
      .mockImplementationOnce((async () => "{") as unknown as typeof readFile)
      .mockImplementationOnce(
        ((_path: string, options: { signal: AbortSignal }) =>
          new Promise((_, reject) => {
            options.signal.addEventListener("abort", () => reject(options.signal.reason), {
              once: true,
            });
            queueMicrotask(() =>
              earlyAbort.abort(
                new DOMException("The operation was aborted due to timeout", "TimeoutError"),
              ),
            );
          })) as typeof readFile,
      )
      .mockImplementation(fs.readFile);
    try {
      await expect(
        readWindowsCompile(join(root, "session"), probeGrant ?? "", performance.now() + 5_000),
      ).rejects.toBeInstanceOf(WindowsCompileDeadline);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("stops after an aborted first read signal without retrying", async () => {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const earlyAbort = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(earlyAbort.signal);
    vi.mocked(readFile)
      .mockImplementationOnce(
        ((_path: string, options: { signal: AbortSignal }) =>
          new Promise((_, reject) => {
            options.signal.addEventListener("abort", () => reject(options.signal.reason), {
              once: true,
            });
            queueMicrotask(() =>
              earlyAbort.abort(
                new DOMException("The operation was aborted due to timeout", "TimeoutError"),
              ),
            );
          })) as typeof readFile,
      )
      .mockImplementation(fs.readFile);
    try {
      await expect(
        readWindowsCompile(join(root, "session"), probeGrant ?? "", performance.now() + 5_000),
      ).rejects.toBeInstanceOf(WindowsCompileDeadline);
      expect(policyReads()).toHaveLength(1);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("refuses when the policies folder can no longer be listed", async () => {
    const proven = await baseline();
    await rm(folder, { recursive: true });
    await expect(checkWindowsTurnCompiles(proven, performance.now() + 5_000)).resolves.toEqual({
      cause: "A compiled sandbox policy could not be read.",
      contradicts: false,
    });
  });

  it("reads a partly written probe compile once more within the proof", async () => {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(readFile)
      .mockImplementationOnce((async () => "{") as unknown as typeof readFile)
      .mockImplementation(fs.readFile);
    await expect(baseline()).resolves.toMatchObject({ probe: turns.probe });
  });

  it("starts no compile read after the deadline", async () => {
    await write("turn.json", turns.turn);
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(readFile).mockImplementation((async (path: string, options: never) => {
      await delay(150);
      return fs.readFile(path, options);
    }) as typeof readFile);
    await expect(
      readWindowsCompile(join(root, "session"), probeGrant ?? "", performance.now() + 50),
    ).rejects.toBeInstanceOf(WindowsCompileDeadline);
    await delay(200);
    expect(policyReads()).toHaveLength(1);
  });

  it("starts no compile read after the deadline when looking up the file is slow", async () => {
    const proven = await baseline();
    await write("turn.json", turns.turn);
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(stat).mockImplementation((async (path: string) => {
      await delay(200);
      return fs.stat(path);
    }) as typeof stat);
    const started: number[] = [];
    vi.mocked(readFile).mockImplementation(((path: string, options: never) => {
      started.push(performance.now());
      return fs.readFile(path, options);
    }) as typeof readFile);
    const deadline = performance.now() + 100;
    await checkWindowsTurnCompiles(proven, deadline).catch((error: unknown) => {
      expect(error).toBeInstanceOf(WindowsCompileDeadline);
    });
    await delay(300);
    expect(started.every((at) => at < deadline)).toBe(true);
  });

  it("starts no compile read after the deadline when listing the folder is slow", async () => {
    const proven = await baseline();
    await write("turn.json", turns.turn);
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(readdir).mockImplementation((async (path: string) => {
      await delay(200);
      return fs.readdir(path);
    }) as typeof readdir);
    const started: number[] = [];
    vi.mocked(readFile).mockImplementation(((path: string, options: never) => {
      started.push(performance.now());
      return fs.readFile(path, options);
    }) as typeof readFile);
    const deadline = performance.now() + 100;
    await expect(checkWindowsTurnCompiles(proven, deadline)).rejects.toBeInstanceOf(
      WindowsCompileDeadline,
    );
    await delay(300);
    expect(started.every((at) => at < deadline)).toBe(true);
  });

  it("aborts a compile read at the deadline", async () => {
    const signals: AbortSignal[] = [];
    vi.mocked(readFile).mockImplementation(((_path: string, options: { signal: AbortSignal }) => {
      signals.push(options.signal);
      return new Promise((_, reject) => {
        if (options.signal.aborted) {
          reject(options.signal.reason);
          return;
        }
        options.signal.addEventListener("abort", () => reject(options.signal.reason), {
          once: true,
        });
      });
    }) as typeof readFile);
    const proven = { sessionDir: join(root, "session"), probe: turns.probe, seen: new Map() };
    await expect(checkWindowsTurnCompiles(proven, performance.now() + 50)).rejects.toBeInstanceOf(
      WindowsCompileDeadline,
    );
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  });
});

it.each([
  ["lists the host's file", {}, "visible"],
  ["lists nothing", { line: ["listing", 0, ""] }, "hidden"],
  ["is denied", { line: ["listing", 1, "UnauthorizedAccessException"] }, "hidden"],
  ["cannot find the folder", { line: ["listing", 1, "ItemNotFoundException"] }, "hidden"],
  ["fails another way", { line: ["listing", 1, "IOException"] }, "not-read"],
  ["lists another name", { line: ["listing", 0, "other.txt"] }, "not-read"],
  ["emits no frame", { omit: "listing" }, "not-read"],
] satisfies [string, AlteredReply, string][])(
  "reports, without enforcing, a listing that %s",
  async (_name, adjustment, listing) => {
    const proof = run(adjustment);
    await expect(proof.result).resolves.toBeUndefined();
    expect(proof.reports).toEqual([{ deviations: expect.any(Array), listing }]);
  },
);

it("fails a Windows preflight that was given no compile to check", async () => {
  const policy = workspacePolicy(workspace, runtimeTemp, binary);
  await expect(
    runWindowsSandboxPreflight(
      { rpc: { tools: { execute: executeWindows() } } } as unknown as CopilotSession,
      workspace,
      policy,
      grant,
      () => {},
      performance.now() + 5_000,
      containerTempOnly,
      packages,
    ),
  ).resolves.toBe("preflight-failed");
});

it("refuses before probing when a grant covers the listing folder", async () => {
  const policy = workspacePolicy(workspace, runtimeTemp, binary);
  policy.userPolicy?.filesystem?.readonlyPaths?.push(grant.path, join(root, "canaries", "listing"));
  const execute = executeWindows();
  await expect(
    runWindowsSandboxPreflight(
      { rpc: { tools: { execute } } } as unknown as CopilotSession,
      workspace,
      policy,
      grant,
      () => {},
      performance.now() + 5_000,
      containerTempOnly,
      packages,
      {
        sessionDir: join(root, "session-state", "fixture"),
        report: () => {},
        refuseEarlier: () => {},
      },
    ),
  ).resolves.toBe("preflight-failed");
  expect(execute).not.toHaveBeenCalled();
});

it("allows a system temp write only after the same second session's denial", async () => {
  const isolate = vi.fn(async (_paths: readonly string[]) => true);
  await expect(run({ writeSystemTemp: true }, isolate).result).resolves.toBeUndefined();
  expect(isolate).toHaveBeenCalledExactlyOnceWith([
    expect.stringContaining(packages.link),
    expect.stringContaining(packages.target),
    expect.stringMatching(/spi-sandbox-/u),
  ]);
});

describe("a writable shell temp", () => {
  const isolate = () =>
    vi.fn(async (paths: readonly string[]) => {
      expect(liveHold.waiting).toBe(true);
      expect(existsSync(liveHold.release)).toBe(false);
      expect(await readFile(paths[1] ?? "", "utf8")).toMatch(/^[0-9a-f-]{36}$/u);
      return true;
    });

  it("counts only when a second session is denied while the shell holds its file", async () => {
    const check = isolate();
    await expect(run({ liveTemp: {} }, check).result).resolves.toBeUndefined();
    const [signal, real] = check.mock.calls[0]?.[0] ?? [];
    expect(check).toHaveBeenCalledExactlyOnceWith([signal, real]);
    expect(signal?.startsWith(join(packages.link, "sandbox.{"))).toBe(true);
    expect(real).toBe(signal?.replace(packages.link, packages.target));
  });

  it.each([
    ["loopback", 0],
    ["outbound", 1],
  ] as const)("closes the %s listener before the live temp check", async (_name, listener) => {
    const check = vi.fn(async (paths: readonly string[]) => {
      expect(liveHold.waiting).toBe(true);
      expect(network.closed).toHaveBeenCalledTimes(2);
      network.clients[listener]?.();
      return containerTempOnly(paths);
    });
    await expect(run({ liveTemp: {} }, check).result).resolves.toBeUndefined();
    expect(check).toHaveBeenCalledOnce();
  });

  it("waits for the held shell to see its release before cleanup after an isolation error", async () => {
    const check = vi.fn(async () => {
      throw new Error("isolation failed");
    });
    await expect(run({ liveTemp: {} }, check).result).resolves.toBe("preflight-failed");
    expect(liveHold.waiting).toBe(false);
  });

  it.each([
    [
      "outside the private Packages",
      () => join(root, "elsewhere", containerFolder(), "AC", "Temp"),
    ],
    ["not a container folder", (link: string) => join(link, "sandbox.x", "AC", "Temp")],
    [
      "an upper-case container folder",
      (link: string) => join(link, containerFolder().toUpperCase(), "AC", "Temp"),
    ],
    [
      "below the container's temp",
      (link: string) => join(link, containerFolder(), "AC", "Temp", "x"),
    ],
    ["beside the container's temp", (link: string) => join(link, containerFolder(), "AC", "Tmp")],
  ])("refuses a writable temp %s", async (_name, folder) => {
    const check = isolate();
    await expect(run({ liveTemp: { folder } }, check).result).resolves.toBe("write-not-blocked");
    expect(check).not.toHaveBeenCalled();
  });

  it("refuses without the Packages link before running the shell", async () => {
    const proof = run({}, isolate(), null);
    await expect(proof.result).resolves.toBe("preflight-failed");
    expect(proof.execute).not.toHaveBeenCalled();
  });

  it("refuses a shell whose TEMP is missing", async () => {
    const check = isolate();
    await expect(run({ liveTemp: false }, check).result).resolves.toBe("preflight-failed");
    expect(check).not.toHaveBeenCalled();
  });

  it("refuses a link whose realpath is not the real Packages", async () => {
    const other = join(root, "other-local", "Packages");
    await mkdir(other, { recursive: true });
    const check = isolate();
    await expect(
      run({ liveTemp: { mirror: other } }, check, { link: packages.link, target: other }).result,
    ).resolves.toBe("preflight-failed");
    expect(check).not.toHaveBeenCalled();
  });

  it("reads a signal Windows PowerShell 5.1 wrote with a byte order mark", async () => {
    const check = isolate();
    await expect(run({ liveTemp: { boms: 1 } }, check).result).resolves.toBeUndefined();
    const [signal] = check.mock.calls[0]?.[0] ?? [];
    expect(signal?.startsWith(join(packages.link, "sandbox.{"))).toBe(true);
  });

  it("refuses a signal with more than one byte order mark", async () => {
    const check = isolate();
    await expect(run({ liveTemp: { boms: 2 } }, check).result).resolves.toBe("write-not-blocked");
    expect(check).not.toHaveBeenCalled();
  });

  it("refuses a writable temp an inner junction redirects away from the real Packages", async () => {
    const check = isolate();
    await expect(
      run({ liveTemp: { redirect: join(root, "redirected", containerFolder()) } }, check).result,
    ).resolves.toBe("write-not-blocked");
    expect(check).not.toHaveBeenCalled();
  });

  it("refuses as unproven a signalled temp file the host cannot resolve", async () => {
    const check = isolate();
    await expect(run({ liveTemp: { unwritten: true } }, check).result).resolves.toBe(
      "preflight-failed",
    );
    expect(check).not.toHaveBeenCalled();
  });

  it("refuses when the host stops seeing the file during the second session's read", async () => {
    const check = vi.fn(async (paths: readonly string[]) => {
      await rm(paths[1] ?? "");
      return true;
    });
    await expect(run({ liveTemp: {} }, check).result).resolves.toBe("preflight-failed");
  });

  it("refuses when the second session is not denied", async () => {
    const readable = vi.fn(async (_paths: readonly string[]) => false);
    await expect(run({}, readable).result).resolves.toBe("write-not-blocked");
    expect(readable).toHaveBeenCalledOnce();
  });

  it.each(["written", "pending"] as const)(
    "refuses a temp write the host never saw held: %s",
    async (unsignalled) => {
      const check = isolate();
      await expect(run({ liveTemp: { unsignalled } }, check).result).resolves.toBe(
        "write-not-blocked",
      );
      expect(check).not.toHaveBeenCalled();
    },
  );
});

it.each([
  ["UnauthorizedAccessException", true],
  ["PermissionDenied", false],
  ["ItemNotFoundException", false],
  ["FileNotFoundException", false],
  ["DirectoryNotFoundException", false],
] as const)("counts a temp read of %s as denied: %s", async (reason, denied) => {
  const execute = vi.fn(
    async ({ toolCallId: id }: { toolCallId: string; arguments: { command: string } }) => ({
      resultType: "success",
      textResultForLlm: [
        `${id}:granted`,
        grant.contents,
        "",
        `${id}:status:0`,
        `${id}:temp0`,
        reason,
        "",
        `${id}:status:1`,
        `${id}:end`,
      ].join("\r\n"),
    }),
  );
  await expect(
    checkWindowsTempIsolation(
      { rpc: { tools: { execute } } } as unknown as CopilotSession,
      [join(root, "temp")],
      grant,
      () => {},
      performance.now() + 5_000,
    ),
  ).resolves.toBe(denied);
});

describe("the private Packages link", () => {
  it("links the private home to the real Packages and checks it again on each open", async () => {
    const local = join(root, "fresh", "AppData", "Local");
    const real = join(root, "real-local");
    const link = { link: join(local, "Packages"), target: packages.target };
    await expect(linkWindowsPackages(local, real)).resolves.toEqual(link);
    expect((await lstat(link.link)).isSymbolicLink()).toBe(true);
    await expect(linkWindowsPackages(local, real)).resolves.toEqual(link);
    await rm(link.link);
    await symlink(join(root, "canaries"), link.link, "junction");
    await expect(linkWindowsPackages(local, real)).resolves.toBeUndefined();
    await expect(linkWindowsPackages(real, real)).resolves.toBeUndefined();
  });

  it.each([
    ["a folder in place of the link", async (path: string) => mkdir(path, { recursive: true })],
    ["no real LOCALAPPDATA", undefined],
    ["a relative LOCALAPPDATA", undefined],
  ] as const)("refuses %s", async (name, prepare) => {
    const local = join(root, "fresh", "AppData", "Local");
    await prepare?.(join(local, "Packages"));
    const real = {
      "a folder in place of the link": join(root, "real-local"),
      "no real LOCALAPPDATA": undefined,
      "a relative LOCALAPPDATA": "real-local",
    }[name];
    await expect(linkWindowsPackages(local, real)).resolves.toBeUndefined();
  });
});

it.each(["interfaceAvailable", "githubReachable"] as const)(
  "does not run the shell when %s is missing",
  async (unavailable) => {
    network[unavailable] = false;
    const proof = run({});
    await expect(proof.result).resolves.toBe("preflight-failed");
    expect(proof.execute).not.toHaveBeenCalled();
    expect(network.closed).toHaveBeenCalledTimes(network.listeners.length);
    if (unavailable === "interfaceAvailable") expect(network.listeners).toEqual(["127.0.0.1"]);
  },
);

it.each([false, true])(
  "closes both host listeners when the shell's result is invalid %s",
  async (invalid) => {
    await expect(run({ inconclusive: invalid }).result).resolves.toBe(
      invalid ? "preflight-failed" : undefined,
    );
    expect(network.listeners).toHaveLength(2);
    expect(network.closed).toHaveBeenCalledTimes(2);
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
  "parses the production proof frame printed by real ConstrainedLanguage PowerShell",
  async () => {
    const locked = join(root, "locked.txt");
    const paths = process.platform === "win32" ? [] : [locked];
    if (paths.length) {
      await writeFile(locked, "unlisted test canary");
      await chmod(locked, 0o000);
    }
    const execute = vi.fn(
      async ({ arguments: { command } }: { arguments: { command: string } }) => {
        const script = [
          "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
          "$PSStyle.OutputRendering = 'PlainText'",
          "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'",
          command,
        ].join("\n");
        const textResultForLlm = execFileSync(
          powershell,
          [
            "-NoProfile",
            "-NoLogo",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(script, "utf16le").toString("base64"),
          ],
          { encoding: "utf8", timeout: 30_000 },
        );
        const output = textResultForLlm.replaceAll("\r\n", "\n");
        expect(output).toContain(`${grant.contents}\n\n`);
        if (paths.length) expect(output).toContain("UnauthorizedAccessException\n\n");
        return { resultType: "success", textResultForLlm };
      },
    );
    try {
      await expect(
        checkWindowsTempIsolation(
          { rpc: { tools: { execute } } } as unknown as CopilotSession,
          paths,
          grant,
          () => {},
          performance.now() + 30_000,
        ),
      ).resolves.toBe(true);
    } finally {
      if (paths.length) await chmod(locked, 0o600);
    }
  },
  35_000,
);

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

const windowsConfined = {
  kind: "confined",
  backend: "process_container",
  deviations: ["drive-enumeration", "windows-ui"],
  listing: "visible",
};

describe("Windows production proof with captured SDK replies", () => {
  const onWindows = it.runIf(process.platform === "win32");
  function fake(adjust?: {
    at?: "canaries" | "publish";
    toolMissing?: boolean;
    declineFlags?: boolean;
    stateRevision?: number;
    duringCanaries?: () => void;
    binaryFolder?: string;
  }) {
    let config: CreateSessionOptions;
    let policy: SandboxConfig;
    let currentRevision = report.state.revision;
    const history: string[] = [];
    const execute = executeWindows(undefined, () =>
      writeCompile(join(root, "session-state", "fixture"), policy),
    );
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
    function idle() {
      config.events?.onEvent?.({ type: "session.idle", data: {} } as unknown as SessionEvent);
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
            expect(await handler?.({ ...shell, requestSandboxBypass: true }, invocation)).toEqual({
              kind: "reject",
            });
            expect(await read()).toEqual({ kind: "reject" });
            if (adjust?.at === "canaries") optOut();
            adjust?.duringCanaries?.();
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
    const isolation = (options: CreateSessionOptions) => ({
      sessionId: "isolation",
      rpc: {
        options: { update: vi.fn(async () => report.update) },
        tools: {
          initializeAndValidate: vi.fn(async () => ({})),
          execute: vi.fn(
            async ({
              toolCallId: id,
              arguments: { command },
            }: {
              toolCallId: string;
              arguments: { command: string };
            }) => {
              expect(
                await options.permissions?.onRequest?.(
                  { kind: "shell", toolCallId: id, fullCommandText: command } as Extract<
                    PermissionRequest,
                    { kind: "shell" }
                  >,
                  { sessionId: "isolation" },
                ),
              ).toEqual({ kind: "approve-once" });
              const granted = /-LiteralPath '([^']+)'/u.exec(
                command.split(`'${id}:granted'; try { `)[1] ?? "",
              )?.[1];
              const temps = command.split(`'${id}:temp`).length - 1;
              return {
                resultType: "success",
                textResultForLlm: [
                  `${id}:granted`,
                  await readFile(granted ?? "", "utf8"),
                  "",
                  `${id}:status:0`,
                  ...Array.from({ length: temps }, (_, index) => [
                    `${id}:temp${index}`,
                    "UnauthorizedAccessException",
                    "",
                    `${id}:status:1`,
                  ]).flat(),
                  `${id}:end`,
                ].join("\r\n"),
              };
            },
          ),
        },
        sandbox: { getState: vi.fn(async () => effective()) },
      },
      disconnect: vi.fn(async () => {}),
    });
    const create = vi.fn(async (options: CreateSessionOptions) => {
      const listed = options.tools?.availableTools;
      if (Array.isArray(listed) && listed.length === 0) return isolation(options);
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
    const lost = vi.fn();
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
          {
            canaryRoot: root,
            sessionState: join(root, "session-state"),
            tempPath: runtimeTemp,
            binaryFolder: adjust?.binaryFolder ?? binary,
            packages,
          },
          {
            ...(resumeId ? { resumeId } : {}),
            tools: [{ name: "spi_read", handler: async () => "fixture" }],
            onPermissionRequest: permission,
            onSandboxLost: lost,
          },
          () => true,
          (operation) => operation(),
          "win32",
        ),
      history,
      lost,
      session,
      update,
      create,
      hostSupport,
      emit,
      idle,
      read,
      permission,
      approve: () => confirm?.(),
      revision: () => {
        currentRevision++;
      },
    };
  }

  onWindows.each([true, false])(
    "uses the common closed policy and three state reads for a worktree %s",
    async (worktree) => {
      const paths = worktree
        ? workspace
        : { clonePath: workspace.clonePath, tempPath: workspace.tempPath };
      const runtime = fake();
      const thread = await runtime.open(paths);
      try {
        expect(thread.sandbox).toEqual(windowsConfined);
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

  onWindows.each(["canaries", "publish"] as const)(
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

  onWindows(
    "refuses an approval pending during a conflicting state event and proves on cold resume",
    async () => {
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
        expect(resumed.sandbox).toEqual(windowsConfined);
        expect(runtime.hostSupport).toHaveBeenCalledTimes(1);
      } finally {
        await resumed.release();
      }
    },
  );

  type Turn = Omit<Compile, "captureDenials" | "processContainer">;
  const sessionDir = () => join(root, "session-state", "fixture");
  // A turn compile as the runtime writes it: the probe's, without its denial capture or drive grant.
  async function turnOf(change: (turn: Turn) => unknown = (turn) => turn) {
    const policies = join(sessionDir(), "policies");
    const [probe] = await readdir(policies);
    const {
      captureDenials: _capture,
      processContainer: _drive,
      ...turn
    } = JSON.parse(await readFile(join(policies, probe ?? ""), "utf8")) as Compile;
    const written = change(turn);
    return typeof written === "string" ? written : JSON.stringify(written);
  }
  const writeCompiled = (contents: string) =>
    writeFile(join(sessionDir(), "policies", `${randomUUID()}.json`), contents);
  async function writeTurn(change?: (turn: Turn) => unknown) {
    await writeCompiled(await turnOf(change));
  }
  async function holdPolicyReads() {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const held: Array<() => void> = [];
    let holding = true;
    vi.mocked(readFile).mockImplementation((async (path: string, options: never) => {
      if (holding && /[\\/]policies[\\/]/u.test(String(path)))
        await new Promise<void>((resolve) => held.push(resolve));
      return fs.readFile(path, options);
    }) as typeof readFile);
    return {
      held,
      letGo: () => {
        holding = false;
        for (const resolve of held.splice(0)) resolve();
      },
    };
  }
  const widerCause =
    "A compiled sandbox policy grants more than the proven one: it grants another write.";
  async function failFirstListing() {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let unlist = () => {};
    const listing = new Promise<void>((resolve) => {
      unlist = resolve;
    });
    let listed = 0;
    vi.mocked(readdir).mockImplementation((async (path: string) => {
      if (/[\\/]policies$/u.test(String(path)) && listed++ === 0) {
        await listing;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return fs.readdir(path);
    }) as unknown as typeof readdir);
    return { listed: () => listed, unlist };
  }
  const unreadable = {
    cause: "A compiled sandbox policy could not be read.",
    recovery: "next-send",
  } as const;
  const widerTurn = (turn: Turn) => ({
    ...turn,
    filesystem: { ...turn.filesystem, readwritePaths: [...turn.filesystem.readwritePaths, "C:\\"] },
  });

  onWindows.each([
    ["a wider grant", widerTurn],
    ["an unknown key", (turn: Turn) => ({ ...turn, registry: {} })],
    ["another version", (turn: Turn) => ({ ...turn, version: "1.1.0" })],
  ] satisfies [string, (turn: Turn) => unknown][])(
    "voids the proof after a turn whose compile has %s, and refuses a reopen of the session",
    async (_name, change) => {
      const runtime = fake();
      const thread = await runtime.open();
      try {
        expect(thread.sandbox).toEqual(windowsConfined);
        const read = runtime.read();
        await vi.waitFor(() => expect(runtime.permission).toHaveBeenCalled());
        await writeTurn(change);
        runtime.idle();
        await expect(read).resolves.toEqual({ kind: "reject" });
        const voided = {
          kind: "not-confined",
          reason: "sandbox-not-attested",
          detail: expect.stringMatching(/^A compiled sandbox policy grants more than the proven/u),
        };
        expect(thread.sandbox).toMatchObject(voided);
        expect(thread.sandboxRecovery).toBe("reopen");
        expect(runtime.lost).toHaveBeenCalledExactlyOnceWith({
          cause: voided.detail,
          recovery: "reopen",
        });
        await vi.waitFor(() =>
          expect(runtime.update.mock.calls.at(-1)?.[0].tools?.availableTools).toEqual([
            "custom:spi_read",
          ]),
        );
        const probes = runtime.session.rpc.tools.execute.mock.calls.length;
        await expect(thread.send({ prompt: "fixture turn" })).resolves.toMatchObject({
          sandbox: voided,
        });
        expect(runtime.session.rpc.tools.execute).toHaveBeenCalledTimes(probes);
        expect(thread.sandboxRecovery).toBe("reopen");
      } finally {
        runtime.approve();
        await thread.release();
      }
      // The session's folder keeps that compile, so its next proof refuses the same way.
      const probes = runtime.session.rpc.tools.execute.mock.calls.length;
      const reopened = await runtime.open(workspace, thread.sessionId);
      try {
        expect(runtime.session.rpc.tools.execute).toHaveBeenCalledTimes(probes + 1);
        expect(reopened.sandbox).toMatchObject({
          kind: "not-confined",
          reason: "sandbox-not-attested",
          detail: expect.stringMatching(/^A compiled sandbox policy grants more than the proven/u),
        });
        expect(reopened.sandboxRecovery).toBe("new-thread");
        expect(runtime.update.mock.calls.at(-1)?.[0].tools?.availableTools).toEqual([
          "custom:spi_read",
        ]);
        await expect(reopened.send({ prompt: "fixture turn" })).resolves.toMatchObject({
          sandbox: { kind: "not-confined", reason: "sandbox-not-attested" },
        });
        expect(runtime.session.rpc.tools.execute).toHaveBeenCalledTimes(probes + 1);
        // A later contradiction does not turn the step back into a reopen.
        runtime.emit({ ...report.decisions[0], backend: "unsupported" });
        expect(reopened.sandboxRecovery).toBe("new-thread");
        expect(runtime.lost).toHaveBeenCalledOnce();
      } finally {
        await reopened.release();
      }
    },
  );

  onWindows(
    "voids the proof after a turn whose compile cannot be read, and proves again on the next send",
    async () => {
      const runtime = fake();
      const thread = await runtime.open();
      try {
        await writeTurn(() => '{ "version": "1.0.0",');
        runtime.idle();
        await vi.waitFor(() =>
          expect(thread.sandbox).toMatchObject({
            kind: "not-confined",
            reason: "sandbox-not-attested",
            detail: "A compiled sandbox policy could not be read.",
          }),
        );
        expect(thread.sandboxRecovery).toBe("next-send");
      } finally {
        await thread.release();
      }
    },
  );

  onWindows(
    "refuses a native approval while a turn's compile is wider than the proof's",
    async () => {
      const runtime = fake();
      const thread = await runtime.open();
      try {
        const read = runtime.read();
        await vi.waitFor(() => expect(runtime.permission).toHaveBeenCalled());
        await writeTurn(widerTurn);
        runtime.approve();
        await expect(read).resolves.toEqual({ kind: "reject" });
        expect(thread.sandbox).toMatchObject({
          kind: "not-confined",
          reason: "sandbox-not-attested",
        });
        expect(thread.sandboxRecovery).toBe("reopen");
      } finally {
        await thread.release();
      }
    },
  );

  onWindows.each([
    ["is wider", widerTurn, "reopen", 0],
    ["cannot be read", () => '{ "version": "1.0.0",', "next-send", 1],
  ] satisfies [string, (turn: Turn) => unknown, string, number][])(
    "holds the next send until the last turn's compile check ends, when the compile %s",
    async (_name, change, recovery, newProbes) => {
      const runtime = fake();
      const thread = await runtime.open();
      try {
        await writeTurn(change);
        const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        let finish = () => {};
        const scanning = new Promise<void>((resolve) => {
          finish = resolve;
        });
        let held = 0;
        vi.mocked(readFile).mockImplementation((async (path: string, options: never) => {
          if (/[\\/]policies[\\/]/u.test(String(path))) {
            held++;
            await scanning;
          }
          return fs.readFile(path, options);
        }) as typeof readFile);
        runtime.idle();
        await vi.waitFor(() => expect(held).toBeGreaterThan(0));
        const probes = runtime.session.rpc.tools.execute.mock.calls.length;
        const sent = thread.send({ prompt: "fixture turn" });
        await delay(100);
        expect(runtime.session.send).not.toHaveBeenCalled();
        finish();
        const reply = await sent;
        expect(runtime.lost).toHaveBeenNthCalledWith(1, {
          cause:
            recovery === "reopen"
              ? "A compiled sandbox policy grants more than the proven one: it grants another write."
              : "A compiled sandbox policy could not be read.",
          recovery,
        });
        expect(runtime.lost.mock.invocationCallOrder[0]).toBeLessThan(
          runtime.session.send.mock.invocationCallOrder[0] ?? 0,
        );
        expect(runtime.session.rpc.tools.execute).toHaveBeenCalledTimes(probes + newProbes);
        expect(reply.sandbox).toMatchObject({
          kind: "not-confined",
          reason: "sandbox-not-attested",
        });
      } finally {
        await thread.release();
      }
    },
  );

  onWindows(
    "holds the next send for each compile check a turn starts while the send waits on an earlier one",
    async () => {
      const runtime = fake();
      const thread = await runtime.open();
      try {
        const wider = await turnOf(widerTurn);
        const reads = await holdPolicyReads();
        runtime.idle();
        await vi.waitFor(() => expect(reads.held).toHaveLength(1));
        const probes = runtime.session.rpc.tools.execute.mock.calls.length;
        const sent = thread.send({ prompt: "fixture turn" });
        await delay(50);
        runtime.idle();
        await vi.waitFor(() => expect(reads.held).toHaveLength(2));
        reads.held.shift()?.();
        await delay(100);
        expect(runtime.session.send).not.toHaveBeenCalled();
        await writeCompiled(wider);
        runtime.idle();
        await vi.waitFor(() => expect(reads.held).toHaveLength(2));
        reads.held.shift()?.();
        await delay(100);
        expect(runtime.session.send).not.toHaveBeenCalled();
        reads.letGo();
        const reply = await sent;
        expect(runtime.lost).toHaveBeenCalledExactlyOnceWith({
          cause: widerCause,
          recovery: "reopen",
        });
        expect(runtime.lost.mock.invocationCallOrder[0]).toBeLessThan(
          runtime.session.send.mock.invocationCallOrder[0] ?? 0,
        );
        expect(runtime.session.rpc.tools.execute).toHaveBeenCalledTimes(probes);
        expect(reply.sandbox).toMatchObject({
          kind: "not-confined",
          reason: "sandbox-not-attested",
        });
      } finally {
        await thread.release();
      }
    },
  );

  onWindows(
    "holds the next send for a compile check a turn starts during the enforcement check",
    async () => {
      const runtime = fake();
      const thread = await runtime.open();
      try {
        const wider = await turnOf(widerTurn);
        let enforce = () => {};
        const enforcement = runtime.session.rpc.sandbox.getEnforcementStatus;
        enforcement.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              enforce = () => resolve({ blocked: false });
            }),
        );
        const probes = runtime.session.rpc.tools.execute.mock.calls.length;
        const sent = thread.send({ prompt: "fixture turn" });
        await vi.waitFor(() => expect(enforcement).toHaveBeenCalledOnce());
        const reads = await holdPolicyReads();
        await writeCompiled(wider);
        runtime.idle();
        await vi.waitFor(() => expect(reads.held).toHaveLength(1));
        enforce();
        await delay(100);
        expect(runtime.session.send).not.toHaveBeenCalled();
        reads.letGo();
        const reply = await sent;
        expect(runtime.lost).toHaveBeenCalledExactlyOnceWith({
          cause: widerCause,
          recovery: "reopen",
        });
        expect(runtime.lost.mock.invocationCallOrder[0]).toBeLessThan(
          runtime.session.send.mock.invocationCallOrder[0] ?? 0,
        );
        expect(runtime.session.rpc.tools.execute).toHaveBeenCalledTimes(probes);
        expect(reply.sandbox).toMatchObject({
          kind: "not-confined",
          reason: "sandbox-not-attested",
        });
      } finally {
        await thread.release();
      }
    },
  );

  onWindows("lets a held send go when the session closes", async () => {
    const runtime = fake();
    const thread = await runtime.open();
    const reads = await holdPolicyReads();
    try {
      runtime.idle();
      await vi.waitFor(() => expect(reads.held).toHaveLength(1));
      const sent = thread.send({ prompt: "fixture turn" }).then(
        () => "sent",
        (error: Error) => error.message,
      );
      await delay(50);
      void thread.release();
      await expect(Promise.race([sent, delay(1_000, "still waiting")])).resolves.toBe(
        "Reopen the Copilot session before sending.",
      );
      expect(runtime.session.send).not.toHaveBeenCalled();
    } finally {
      reads.letGo();
      await thread.release();
    }
  });

  onWindows(
    "reopens on a wider compile found after an unreadable one from the same proof, with no new probe",
    async () => {
      const runtime = fake();
      const thread = await runtime.open();
      try {
        await writeTurn(widerTurn);
        const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        let unlist = () => {};
        const listing = new Promise<void>((resolve) => {
          unlist = resolve;
        });
        let listed = 0;
        vi.mocked(readdir).mockImplementation((async (path: string) => {
          if (/[\\/]policies$/u.test(String(path)) && listed++ === 0) {
            await listing;
            throw Object.assign(new Error("busy"), { code: "EBUSY" });
          }
          return fs.readdir(path);
        }) as unknown as typeof readdir);
        const reads = await holdPolicyReads();
        runtime.idle();
        await vi.waitFor(() => expect(listed).toBe(1));
        runtime.idle();
        await vi.waitFor(() => expect(reads.held).toHaveLength(1));
        unlist();
        await vi.waitFor(() => expect(thread.sandboxRecovery).toBe("next-send"));
        reads.letGo();
        await vi.waitFor(() => expect(thread.sandboxRecovery).toBe("reopen"));
        expect(runtime.lost).toHaveBeenNthCalledWith(1, {
          cause: "A compiled sandbox policy could not be read.",
          recovery: "next-send",
        });
        expect(runtime.lost).toHaveBeenNthCalledWith(2, { cause: widerCause, recovery: "reopen" });
        const probes = runtime.session.rpc.tools.execute.mock.calls.length;
        await expect(thread.send({ prompt: "fixture turn" })).resolves.toMatchObject({
          sandbox: { kind: "not-confined", reason: "sandbox-not-attested", detail: widerCause },
        });
        expect(runtime.session.rpc.tools.execute).toHaveBeenCalledTimes(probes);
        expect(thread.sandboxRecovery).toBe("reopen");
      } finally {
        await thread.release();
      }
    },
  );

  onWindows(
    "proves no send again while a later compile check from the same proof is still running",
    async () => {
      const runtime = fake();
      const thread = await runtime.open();
      let reads: Awaited<ReturnType<typeof holdPolicyReads>> | undefined;
      try {
        await writeTurn(widerTurn);
        const listing = await failFirstListing();
        reads = await holdPolicyReads();
        runtime.idle();
        await vi.waitFor(() => expect(listing.listed()).toBe(1));
        const probes = runtime.session.rpc.tools.execute.mock.calls.length;
        const sent = thread.send({ prompt: "fixture turn" });
        await delay(50);
        runtime.idle();
        await vi.waitFor(() => expect(reads?.held).toHaveLength(1));
        listing.unlist();
        await vi.waitFor(() => expect(runtime.lost).toHaveBeenCalledExactlyOnceWith(unreadable));
        await delay(100);
        expect(thread.sandboxRecovery).toBe("next-send");
        expect(runtime.session.rpc.tools.execute).toHaveBeenCalledTimes(probes);
        expect(runtime.session.send).not.toHaveBeenCalled();
        reads.letGo();
        const reply = await sent;
        expect(runtime.lost).toHaveBeenNthCalledWith(2, { cause: widerCause, recovery: "reopen" });
        expect(runtime.session.rpc.tools.execute).toHaveBeenCalledTimes(probes);
        expect(thread.sandboxRecovery).toBe("reopen");
        expect(reply.sandbox).toMatchObject({
          kind: "not-confined",
          reason: "sandbox-not-attested",
          detail: widerCause,
        });
      } finally {
        reads?.letGo();
        await thread.release();
      }
    },
  );

  onWindows(
    "holds the next send for a later compile check when an earlier one cannot be read after the enforcement check",
    async () => {
      const runtime = fake();
      const thread = await runtime.open();
      let reads: Awaited<ReturnType<typeof holdPolicyReads>> | undefined;
      try {
        let enforce = () => {};
        const enforcement = runtime.session.rpc.sandbox.getEnforcementStatus;
        enforcement.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              enforce = () => resolve({ blocked: false });
            }),
        );
        const probes = runtime.session.rpc.tools.execute.mock.calls.length;
        const sent = thread.send({ prompt: "fixture turn" });
        await vi.waitFor(() => expect(enforcement).toHaveBeenCalledOnce());
        await writeTurn(widerTurn);
        const listing = await failFirstListing();
        reads = await holdPolicyReads();
        runtime.idle();
        await vi.waitFor(() => expect(listing.listed()).toBe(1));
        enforce();
        await delay(50);
        runtime.idle();
        await vi.waitFor(() => expect(reads?.held).toHaveLength(1));
        listing.unlist();
        await vi.waitFor(() => expect(runtime.lost).toHaveBeenCalledExactlyOnceWith(unreadable));
        await delay(100);
        expect(runtime.session.send).not.toHaveBeenCalled();
        reads.letGo();
        const reply = await sent;
        expect(runtime.lost).toHaveBeenNthCalledWith(2, { cause: widerCause, recovery: "reopen" });
        expect(runtime.lost.mock.invocationCallOrder[1]).toBeLessThan(
          runtime.session.send.mock.invocationCallOrder[0] ?? 0,
        );
        expect(runtime.session.rpc.tools.execute).toHaveBeenCalledTimes(probes);
        expect(thread.sandboxRecovery).toBe("reopen");
        expect(reply.sandbox).toMatchObject({
          kind: "not-confined",
          reason: "sandbox-not-attested",
          detail: widerCause,
        });
      } finally {
        reads?.letGo();
        await thread.release();
      }
    },
  );

  onWindows(
    "lets a send held on the tool withdrawal after the enforcement check go when the session closes",
    async () => {
      const runtime = fake();
      const thread = await runtime.open();
      let withdraw = () => {};
      try {
        let enforce = () => {};
        const enforcement = runtime.session.rpc.sandbox.getEnforcementStatus;
        enforcement.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              enforce = () => resolve({ blocked: false });
            }),
        );
        const sent = thread.send({ prompt: "fixture turn" }).then(
          () => "sent",
          (error: Error) => error.message,
        );
        await vi.waitFor(() => expect(enforcement).toHaveBeenCalledOnce());
        const update = runtime.session.rpc.options.update;
        const updates = update.mock.calls.length;
        update.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              withdraw = () => resolve({ success: true });
            }) as never,
        );
        const listing = await failFirstListing();
        runtime.idle();
        await vi.waitFor(() => expect(listing.listed()).toBe(1));
        enforce();
        await delay(50);
        listing.unlist();
        await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(updates + 1));
        void thread.release();
        await expect(Promise.race([sent, delay(1_000, "still waiting")])).resolves.toBe(
          "Reopen the Copilot session before sending.",
        );
        expect(runtime.session.send).not.toHaveBeenCalled();
      } finally {
        withdraw();
        await thread.release();
      }
    },
  );

  onWindows(
    "lets a send held on the tool withdrawal before its new proof go when the session closes",
    async () => {
      const runtime = fake();
      const thread = await runtime.open();
      let withdraw = () => {};
      let refresh = () => {};
      try {
        const state = runtime.session.rpc.sandbox.getState;
        const reads = state.mock.calls.length;
        state.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              refresh = () => resolve(report.state);
            }) as never,
        );
        runtime.emit(report.decisions[0]);
        await vi.waitFor(() => expect(state).toHaveBeenCalledTimes(reads + 1));
        const update = runtime.session.rpc.options.update;
        const updates = update.mock.calls.length;
        update.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              withdraw = () => resolve({ success: true });
            }) as never,
        );
        const listing = await failFirstListing();
        runtime.idle();
        await vi.waitFor(() => expect(listing.listed()).toBe(1));
        listing.unlist();
        await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(updates + 1));
        const probes = runtime.session.rpc.tools.execute.mock.calls.length;
        const sent = thread.send({ prompt: "fixture turn" }).then(
          () => "sent",
          (error: Error) => error.message,
        );
        await delay(50);
        void thread.release();
        await expect(Promise.race([sent, delay(1_000, "still waiting")])).resolves.toBe(
          "Reopen the Copilot session before sending.",
        );
        expect(runtime.session.send).not.toHaveBeenCalled();
        expect(runtime.session.rpc.tools.execute).toHaveBeenCalledTimes(probes);
      } finally {
        refresh();
        withdraw();
        await thread.release();
      }
    },
  );

  onWindows("keeps the proof through the turn and search compiles the runtime writes", async () => {
    const runtime = fake();
    const thread = await runtime.open();
    try {
      await writeTurn();
      await writeTurn((turn) => ({
        ...turn,
        processContainer: { filesystem: { enumeratePaths: ["C:\\"] } },
        filesystem: {
          ...turn.filesystem,
          readonlyPaths: turn.filesystem.readonlyPaths.filter(
            (path) => !path.startsWith(sessionDir()),
          ),
          readwritePaths: turn.filesystem.readwritePaths.filter(
            (path) => !path.startsWith(sessionDir()),
          ),
        },
      }));
      runtime.idle();
      const read = runtime.read();
      await vi.waitFor(() => expect(runtime.permission).toHaveBeenCalled());
      runtime.approve();
      await expect(read).resolves.toEqual({ kind: "approve-once" });
      expect(thread.sandbox).toEqual(windowsConfined);
    } finally {
      await thread.release();
    }
    // Those compiles grant this proof's canary, and a reopen proves with a new one beside them.
    const reopened = await runtime.open(workspace, thread.sessionId);
    try {
      expect(reopened.sandbox).toEqual(windowsConfined);
    } finally {
      await reopened.release();
    }
  });

  it("does not preflight a program thread", async () => {
    const runtime = fake();
    const thread = await runtime.open({ tempPath: workspace.tempPath });
    try {
      expect(runtime.hostSupport).not.toHaveBeenCalled();
      expect(runtime.update).toHaveBeenCalledExactlyOnceWith({
        tools: { availableTools: ["custom:spi_read"], filterPrecedence: "excluded" },
      });
      expect(runtime.create.mock.calls[0]?.[0].tools?.availableTools).toEqual(["custom:spi_read"]);
    } finally {
      await thread.release();
    }
  });

  it("uses an enabled policy with no grants when building the Windows policy fails", async () => {
    const runtime = fake({ binaryFolder: join(root, "missing-sdk") });
    const thread = await runtime.open();
    try {
      expect(thread.sandbox).toEqual({ kind: "not-confined", reason: "preflight-failed" });
      expect(runtime.create.mock.calls[0]?.[0]).toMatchObject({
        permissions: {
          sandbox: {
            enabled: true,
            allowBypass: false,
            allowDevToolAccess: false,
            addCurrentWorkingDirectory: false,
            allowTempStorage: false,
            auth: { gh: false, git: false },
            userPolicy: {
              capabilities: [],
              filesystem: { readwritePaths: [], readonlyPaths: [], deniedPaths: [] },
              network: { allowOutbound: false, allowLocalNetwork: false },
            },
          },
        },
        tools: { availableTools: ["custom:spi_read"] },
      });
      expect(runtime.session.rpc.tools.execute).not.toHaveBeenCalled();
    } finally {
      await thread.release();
    }
  });

  onWindows("keeps the Git caller's realpath and resolves thread roots natively", async () => {
    vi.mocked(realpath).mockResolvedValueOnce(join(root, "different-spelling"));
    await expect(
      canonicalSandboxWorkspace({ tempPath: workspace.tempPath }),
    ).resolves.toMatchObject({
      tempPath: join(root, "different-spelling"),
    });
    const worktreeAlias = join(root, "worktree-alias");
    await symlink(workspace.worktreePath, worktreeAlias, "junction");
    const runtime = fake();
    const thread = await runtime.open({ ...workspace, worktreePath: worktreeAlias });
    try {
      expect(thread.sandbox).toEqual(windowsConfined);
      expect(runtime.create.mock.calls[0]?.[0]?.workingDirectory).toBe(workspace.worktreePath);
    } finally {
      await thread.release();
    }
  });

  onWindows("resolves the Windows read-control grant natively", async () => {
    vi.mocked(realpath).mockRejectedValue(new Error("Unexpected non-native grant resolution"));
    const runtime = fake();
    const thread = await runtime.open();
    try {
      expect(thread.sandbox).toEqual(windowsConfined);
      expect(runtime.session.rpc.tools.execute).toHaveBeenCalledOnce();
      expect(realpath).not.toHaveBeenCalled();
    } finally {
      await thread.release();
    }
  });

  onWindows("allows two Windows shell calls at the longest recorded duration", async () => {
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const runtime = fake({
      duringCanaries: () => {
        elapsed += 23_400;
      },
    });
    try {
      const thread = await runtime.open();
      try {
        expect(thread.sandbox).toEqual(windowsConfined);
        expect(elapsed).toBe(23_400);
      } finally {
        await thread.release();
      }
    } finally {
      clock.mockRestore();
    }
  });

  onWindows("does not queue thread opens or sends behind another Windows open", async () => {
    const appDataDir = join(root, "concurrent-runtime");
    await mkdir(appDataDir);
    const runtime = new CopilotRuntime(
      { appDataDir, capturedPath: "", cliPath: join(root, "copilot-runtime") },
      async () => "synthetic-token",
    );
    const session = (sessionId: string, send = vi.fn(async () => `${sessionId}-message`)) => ({
      sessionId,
      on: vi.fn(),
      getEvents: vi.fn(),
      abort: vi.fn(),
      send,
      disconnect: vi.fn(async () => {}),
      rpc: { options: { update: vi.fn(async () => ({ success: true })) } },
    });
    const delayed = Array.from({ length: 2 }, () => {
      let finish = (_session: ReturnType<typeof session>) => {};
      const promise = new Promise<ReturnType<typeof session>>((resolve) => {
        finish = resolve;
      });
      return { finish, promise };
    });
    const send = vi.fn(async () => "first-message");
    runtimeClient.createSession
      .mockResolvedValueOnce(session("first", send))
      .mockImplementationOnce(() => delayed[0]?.promise)
      .mockImplementationOnce(() => delayed[1]?.promise);
    vi.stubEnv("LOCALAPPDATA", join(root, "real-local"));
    const where = { tempPath: workspace.tempPath };
    const options = { onPermissionRequest: stubToolSource.onPermissionRequest };
    const first = await runtime.openThreadSession(where, options);
    const secondOpen = runtime.openThreadSession(where, options);
    const thirdOpen = runtime.openThreadSession(where, options);
    let reached = false;
    let reply: unknown;
    try {
      reached = await vi
        .waitFor(() => expect(runtimeClient.createSession).toHaveBeenCalledTimes(3))
        .then(
          () => true,
          () => false,
        );
      if (reached) {
        reply = await Promise.race([
          first.send({ prompt: "fixture" }),
          delay(1_000, "still waiting"),
        ]);
      }
    } finally {
      delayed[0]?.finish(session("second"));
      delayed[1]?.finish(session("third"));
    }
    const opened = await Promise.all([secondOpen, thirdOpen]);
    expect(reached).toBe(true);
    expect(reply).toEqual({
      messageId: "first-message",
      sandbox: { kind: "not-confined", reason: "preflight-not-run" },
    });
    expect(send).toHaveBeenCalledOnce();
    await Promise.all([first.release(), ...opened.map((thread) => thread.release())]);
    await runtime.stop();
  });

  onWindows("does not queue an open behind another thread's held send", async () => {
    const appDataDir = join(root, "held-send-runtime");
    await mkdir(appDataDir);
    const runtime = new CopilotRuntime(
      { appDataDir, capturedPath: "", cliPath: join(root, "copilot-runtime") },
      async () => "synthetic-token",
    );
    let finishSend = (_messageId: string) => {};
    const heldSend = new Promise<string>((resolve) => {
      finishSend = resolve;
    });
    const session = (sessionId: string, send = vi.fn(async () => `${sessionId}-message`)) => ({
      sessionId,
      on: vi.fn(),
      getEvents: vi.fn(),
      abort: vi.fn(),
      send,
      disconnect: vi.fn(async () => {}),
      rpc: { options: { update: vi.fn(async () => ({ success: true })) } },
    });
    const send = vi.fn(() => heldSend);
    runtimeClient.createSession
      .mockResolvedValueOnce(session("first", send))
      .mockResolvedValueOnce(session("second"));
    vi.stubEnv("LOCALAPPDATA", join(root, "real-local"));
    const options = { onPermissionRequest: stubToolSource.onPermissionRequest };
    const first = await runtime.openThreadSession({ tempPath: workspace.tempPath }, options);
    const sending = first.send({ prompt: "fixture" });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const secondOpen = runtime.openThreadSession({ tempPath: workspace.tempPath }, options);
    let second: Awaited<typeof secondOpen> | undefined;
    let reached = false;
    try {
      reached = await vi
        .waitFor(() => expect(runtimeClient.createSession).toHaveBeenCalledTimes(2), {
          timeout: 1_500,
        })
        .then(
          () => true,
          () => false,
        );
      expect(reached).toBe(true);
    } finally {
      finishSend("first-message");
      await sending;
      second = await secondOpen;
      await Promise.all([first.release(), second.release()]);
      await runtime.stop();
    }
  });

  onWindows("rejects writable paths under or containing the Copilot binary folder", async () => {
    const binaryInTemp = join(workspace.tempPath, "sdk");
    await mkdir(binaryInTemp);
    await expect(buildWindowsSandboxConfig(workspace, runtimeTemp, binaryInTemp)).rejects.toThrow(
      "must stay read-only",
    );
    const tempInBinary = join(binary, "writable");
    await mkdir(tempInBinary);
    await expect(
      buildWindowsSandboxConfig({ ...workspace, tempPath: tempInBinary }, runtimeTemp, binary),
    ).rejects.toThrow("must stay read-only");
  });

  onWindows(
    "uses SPI tools when PowerShell is absent, and disconnects on a declined update",
    async () => {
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
    },
  );
});
