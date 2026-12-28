// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { realpath as callbackRealpath } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createConnection, createServer, isIPv4 } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import type { CopilotClient, CopilotSession, SandboxConfig } from "@microsoft/copilot-sdk";
import { journalOutputRedactor } from "@spi-code/threads";
import { windowsConfinementEnabled } from "../scopes/windows-confinement.js";
import {
  checkEarlierWindowsCompiles,
  checkWindowsCompile,
  readWindowsCompile,
  type WindowsCompileBaseline,
  type WindowsPolicyDeviation,
} from "./windows-policy.js";

export const nativeSandboxRealpath = promisify(callbackRealpath.native);

export interface SandboxWorkspace {
  readonly clonePath?: string;
  readonly worktreePath?: string;
  readonly tempPath: string;
  readonly toolchainPaths?: readonly string[];
}

export interface SandboxRuntimePaths {
  readonly canaryRoot: string;
  readonly tempPath: string;
  readonly binaryFolder?: string;
  readonly packages?: WindowsPackagesLink;
  readonly sessionState?: string;
}

// MXC names a container's TEMP under the runtime's LOCALAPPDATA but makes the folder under the
// user's real one, so the private home links its Packages to the real Packages.
export interface WindowsPackagesLink {
  readonly link: string;
  readonly target: string;
}

export async function linkWindowsPackages(
  privateLocal: string,
  realLocal: string | undefined,
): Promise<WindowsPackagesLink | undefined> {
  try {
    if (!realLocal || !isAbsolute(realLocal)) return;
    const target = await nativeSandboxRealpath(join(realLocal, "Packages"));
    const link = join(privateLocal, "Packages");
    await mkdir(privateLocal, { recursive: true });
    await symlink(target, link, "junction").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    if (!(await lstat(link)).isSymbolicLink() || (await nativeSandboxRealpath(link)) !== target)
      return;
    return { link, target };
  } catch {
    return;
  }
}

const containerFolder =
  /^sandbox\.\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/u;

function liveTempTarget(path: string, packages: WindowsPackagesLink, name: string) {
  if (!path.startsWith(packages.link + sep)) return;
  const parts = path.slice(packages.link.length + 1).split(sep);
  if (
    parts.length !== 4 ||
    !containerFolder.test(parts[0] ?? "") ||
    parts[1] !== "AC" ||
    parts[2] !== "Temp" ||
    parts[3] !== name
  )
    return;
  return join(packages.target, ...parts);
}

export function isPlainWindowsPath(path: string): boolean {
  if (!/^[A-Z]:\\/u.test(path)) return false;
  return path
    .slice(3)
    .split("\\")
    .every(
      (component) =>
        !!component &&
        !/[<>:"/|?*]|\p{Cc}|[. ]$/u.test(component) &&
        !/^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[0-9¹²³]|CONIN\$|CONOUT\$) *(?:\.|$)/iu.test(component),
    );
}

// OSDU's GitLab also hosts its Maven package registry.
export const copilotSandboxHosts = Object.freeze([
  "github.com",
  "api.github.com",
  "community.opengroup.org",
  "repo.maven.apache.org",
  "repo1.maven.org",
]);

function contains(directory: string, path: string): boolean {
  const fromDirectory = relative(directory, path);
  return (
    !isAbsolute(fromDirectory) && fromDirectory !== ".." && !fromDirectory.startsWith(`..${sep}`)
  );
}

function checkWorkspace(workspace: SandboxWorkspace): void {
  const { worktreePath, clonePath, tempPath, toolchainPaths = [] } = workspace;
  const paths = [clonePath, worktreePath, tempPath, ...toolchainPaths];
  if (
    !tempPath ||
    paths.some((path) => path !== undefined && (!isAbsolute(path) || path.includes("\0"))) ||
    (worktreePath && !clonePath)
  ) {
    throw new Error(
      "Copilot requires absolute workspace paths and the clone for a linked worktree.",
    );
  }
  const siblingPaths = [clonePath, worktreePath, tempPath].filter(
    (path): path is string => path !== undefined,
  );
  if (
    siblingPaths.some((first, index) =>
      siblingPaths
        .slice(index + 1)
        .some((second) => contains(first, second) || contains(second, first)),
    )
  ) {
    throw new Error("Copilot clone, worktree and temporary paths must be separate directories.");
  }
}

export async function canonicalSandboxWorkspace(
  workspace: SandboxWorkspace,
  resolvePath: (path: string) => Promise<string> = realpath,
): Promise<SandboxWorkspace> {
  checkWorkspace(workspace);
  const { clonePath, worktreePath, tempPath, toolchainPaths = [] } = workspace;
  const [clone, worktree, temp, tools] = await Promise.all([
    clonePath === undefined ? undefined : resolvePath(clonePath),
    worktreePath === undefined ? undefined : resolvePath(worktreePath),
    resolvePath(tempPath),
    Promise.all(toolchainPaths.map((path) => resolvePath(path))),
  ]);
  const canonical = {
    ...(clone === undefined ? {} : { clonePath: clone }),
    ...(worktree === undefined ? {} : { worktreePath: worktree }),
    tempPath: temp,
    toolchainPaths: tools,
  };
  checkWorkspace(canonical);
  return canonical;
}

export function buildSandboxConfig(
  workspace: SandboxWorkspace,
  runtimeTemp?: string,
): SandboxConfig {
  checkWorkspace(workspace);
  const { clonePath, worktreePath, tempPath, toolchainPaths = [] } = workspace;
  const readwritePaths = [tempPath];
  const readonlyPaths = [...toolchainPaths];
  if (clonePath) {
    const git = join(clonePath, ".git");
    readonlyPaths.push(clonePath, join(git, "hooks"), join(git, "config"));
    if (worktreePath) {
      readwritePaths.push(worktreePath, git);
      readonlyPaths.push(join(worktreePath, ".git"));
    } else {
      readonlyPaths.push(git);
    }
  }
  return {
    enabled: true,
    allowBypass: false,
    addCurrentWorkingDirectory: false,
    allowDevToolAccess: false,
    allowTempStorage: false,
    auth: { git: false, gh: false },
    userPolicy: {
      capabilities: [],
      filesystem: {
        readwritePaths,
        readonlyPaths: [...new Set(readonlyPaths)],
        ...(runtimeTemp ? { deniedPaths: [runtimeTemp] } : {}),
      },
      network: {
        allowOutbound: true,
        allowLocalNetwork: false,
        allowedHosts: [...copilotSandboxHosts],
      },
      seatbelt: { keychainAccess: false },
    },
  };
}

export async function buildWindowsSandboxConfig(
  workspace: SandboxWorkspace,
  runtimeTemp: string,
  binaryFolder: string,
): Promise<SandboxConfig> {
  const binary = await nativeSandboxRealpath(binaryFolder);
  const temp = await nativeSandboxRealpath(runtimeTemp);
  const policy = buildSandboxConfig(
    { ...workspace, toolchainPaths: [...(workspace.toolchainPaths ?? []), binary] },
    temp,
  );
  const filesystem = policy.userPolicy?.filesystem;
  const readwritePaths = filesystem?.readwritePaths ?? [];
  for (const path of [...readwritePaths, ...(filesystem?.readonlyPaths ?? []), temp]) {
    if (!isPlainWindowsPath(path)) throw new Error("Invalid Windows sandbox path.");
    // The protections for .git/hooks and .git/config also apply before those paths exist.
    let parent = path;
    while (await fileIsAbsent(parent)) {
      const ancestor = win32.dirname(parent);
      if (ancestor === parent) throw new Error("The Windows sandbox drive is unavailable.");
      parent = ancestor;
    }
    if ((await nativeSandboxRealpath(parent)) !== parent)
      throw new Error("Windows sandbox paths must use their resolved spelling.");
  }
  if (
    readwritePaths.some((path) => contains(path, binary) || contains(binary, path)) ||
    contains(temp, binary) ||
    contains(binary, temp)
  )
    throw new Error("The Windows runtime binaries must stay read-only.");
  return {
    ...policy,
    userPolicy: {
      ...policy.userPolicy,
      network: { allowOutbound: false, allowLocalNetwork: false },
    },
  };
}

type SandboxBackend = "seatbelt" | "process_container";

export function sandboxBackend(platform: NodeJS.Platform): SandboxBackend | undefined {
  if (platform === "darwin") return "seatbelt";
  if (platform === "win32" && windowsConfinementEnabled()) return "process_container";
}

export type CopilotSandboxReason =
  | "unsupported-platform"
  | "unsupported-host"
  | "unsupported-windows-host"
  | "preflight-not-run"
  | "preflight-failed"
  | "write-not-blocked"
  | "read-not-blocked"
  | "credential-environment"
  | "sandbox-not-attested"
  | "session-released";

// Whether a confined shell could list a folder outside every grant. Reported, not enforced.
export type WindowsListing = "visible" | "hidden" | "not-read";

export interface WindowsConfinedReport {
  readonly deviations: readonly WindowsPolicyDeviation[];
  readonly listing: WindowsListing;
}

export interface WindowsCompileCheck {
  readonly sessionDir: string;
  readonly report: (report: WindowsConfinedReport, baseline: WindowsCompileBaseline) => void;
  // A compile already in the session's folder grants more than the new probe's. The folder keeps
  // it, so every later proof of the session would refuse the same way.
  readonly refuseEarlier: (cause: string) => void;
}

export type CopilotSandboxState =
  | ({
      readonly kind: "confined";
      readonly backend: SandboxBackend;
    } & Partial<WindowsConfinedReport>)
  | {
      readonly kind: "not-confined";
      readonly reason: CopilotSandboxReason;
      readonly detail?: string;
      readonly hostSupportUnconfirmed?: true;
    };

const SANDBOX_FAILURE: Record<CopilotSandboxReason, string> = {
  "unsupported-platform": "Confinement is unavailable on this platform.",
  "unsupported-host": "This host does not support the Copilot sandbox.",
  "unsupported-windows-host":
    "Copilot confinement requires Windows 11 24H2 build 26100.9278 or later.",
  "preflight-not-run": "The sandbox preflight did not run.",
  "preflight-failed": "The sandbox preflight failed.",
  "write-not-blocked": "The sandbox preflight did not block an outside write.",
  "read-not-blocked": "The sandbox preflight did not block an outside read.",
  "credential-environment": "The sandbox environment check failed.",
  "sandbox-not-attested": "Copilot could not verify the sandbox policy in force.",
  "session-released": "The Copilot session closed.",
};

export function sandboxFailureMessage(
  state: Extract<CopilotSandboxState, { kind: "not-confined" }>,
) {
  if (state.reason === "unsupported-host") return SANDBOX_FAILURE[state.reason];
  if (state.reason === "unsupported-windows-host" && state.hostSupportUnconfirmed)
    return state.detail ?? "The sandbox host support check could not be completed.";
  if (state.reason === "unsupported-windows-host")
    return [SANDBOX_FAILURE[state.reason], state.detail].filter(Boolean).join(" ");
  return state.detail ?? SANDBOX_FAILURE[state.reason] ?? SANDBOX_FAILURE["sandbox-not-attested"];
}

export const sandboxUnavailable = (reason: CopilotSandboxReason) =>
  ({ kind: "not-confined", reason }) as const;

const fileReadTools = ["view", "glob", "grep"];
const worktreeTools = ["create", "edit", "apply_patch"];

export function sandboxToolList(
  customTools: readonly string[],
  state: CopilotSandboxState,
  workspace: SandboxWorkspace,
): string[] {
  const custom = customTools.map((name) => `custom:${name}`);
  if (state.kind !== "confined") return custom;
  const reads = workspace.clonePath ? fileReadTools : [];
  const writes = workspace.worktreePath ? worktreeTools : [];
  return [...custom, ...[...reads, ...writes].map((name) => `builtin:${name}`)];
}

// The runtime appends its keys after the launcher's credential.helper override.
const gitConfigKeys = [
  "credential.helper",
  "safe.bareRepository",
  "credential.interactive",
  "core.fsmonitor",
];
const shellEnvironmentNames = new Set([
  "ALL_PROXY",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "COPILOT_AGENT_SESSION_ID",
  "COPILOT_AUTO_UPDATE",
  "COPILOT_CLI",
  "COPILOT_DISABLE_KEYTAR",
  "COPILOT_HOME",
  "COPILOT_TELEMETRY_DISABLED",
  "GCM_INTERACTIVE",
  "GH_PROMPT_DISABLED",
  "GIT_ASKPASS",
  "GIT_CONFIG_COUNT",
  ...gitConfigKeys.flatMap((_, index) => [`GIT_CONFIG_KEY_${index}`, `GIT_CONFIG_VALUE_${index}`]),
  "GIT_CONFIG_NOSYSTEM",
  "GIT_OPTIONAL_LOCKS",
  "GIT_TERMINAL_PROMPT",
  "SSH_ASKPASS",
  "HOME",
  "USERPROFILE",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_DATA_HOME",
  "LOCALAPPDATA",
  "APPDATA",
  "PATH",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "LC_COLLATE",
  "LC_NUMERIC",
  "LC_TIME",
  "LC_MONETARY",
  "NODE_USE_ENV_PROXY",
  "PWD",
  "OLDPWD",
  "SHLVL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "__CF_USER_TEXT_ENCODING",
  "_",
]);
const namePattern = /^[A-Za-z_][A-Za-z_0-9]*$/;
const requiredCapabilities = ["shell", "network", "network_filtering", "denied_paths"];
const hostSupport = new WeakMap<CopilotClient, Promise<unknown>>();
export const sandboxTimeoutMs = 15_000;

export class SandboxTimeout extends Error {
  constructor() {
    super("Copilot sandbox check timed out.");
  }
}

export async function sandboxRpc<T>(operation: () => Promise<T>, timeoutMs = sandboxTimeoutMs) {
  if (timeoutMs <= 0) throw new SandboxTimeout();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new SandboxTimeout()), timeoutMs);
    });
    return await Promise.race([operation(), deadline]);
  } finally {
    clearTimeout(timeout);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function sandboxHostSupport(client: CopilotClient, timeoutMs?: number) {
  let support = hostSupport.get(client);
  if (!support) {
    support = sandboxRpc(() => client.rpc.sandbox.getHostSupport(), timeoutMs).catch(
      (error: unknown) => {
        hostSupport.delete(client);
        throw error;
      },
    );
    hostSupport.set(client, support);
  }
  return support;
}

export async function sandboxHostRefusal(
  client: CopilotClient,
  token: string,
  timeoutMs?: number,
  backend: SandboxBackend = "seatbelt",
  usesEnumeration = false,
) {
  const reply = await sandboxHostSupport(client, timeoutMs);
  const capabilities =
    isRecord(reply) && Array.isArray(reply.capabilities) ? reply.capabilities : [];
  const windows = backend === "process_container";
  const required = windows
    ? ["shell", "denied_paths", ...(usesEnumeration ? ["filesystem_enumeration"] : [])]
    : requiredCapabilities;
  const missing = required.find((name) => {
    const entries = capabilities.filter((entry) => isRecord(entry) && entry.name === name);
    return entries.length !== 1 || entries[0].supported !== true;
  });
  if (isRecord(reply) && reply.supported === true && !missing) return;
  const entries = capabilities.filter((entry) => isRecord(entry) && entry.name === missing);
  const feature = entries.length === 1 && entries[0].supported === false ? entries[0] : undefined;
  const unsupported =
    isRecord(reply) && (reply.supported === false || (reply.supported === true && !!feature));
  const unconfirmed = windows && !unsupported;
  if (unconfirmed) hostSupport.delete(client);
  const reason = windows
    ? feature?.reason || (isRecord(reply) && reply.reason)
    : (isRecord(reply) && reply.reason) || feature?.reason;
  const detail =
    typeof reason === "string"
      ? journalOutputRedactor
          .text(token ? reason.replaceAll(token, "[redacted]") : reason)
          .replace(/\b(?:gh[oprsu]_|github_pat_|glpat-)[\w-]+/gu, "[redacted]")
          .replace(/[\p{Cc}\p{Cf}]/gu, " ")
          .trim()
          .slice(0, 240)
      : "";
  return {
    kind: "not-confined",
    reason: windows
      ? "unsupported-windows-host"
      : unsupported
        ? "unsupported-host"
        : "sandbox-not-attested",
    detail: unconfirmed
      ? missing
        ? `The sandbox host did not confirm capability support: ${missing}.`
        : "The sandbox host did not confirm sandbox support."
      : detail || (missing ? `Sandbox capability unavailable: ${missing}` : "Sandbox unavailable."),
    ...(windows && !unsupported ? { hostSupportUnconfirmed: true as const } : {}),
  } as const;
}

export async function windowsSandboxHostRefusal(
  client: CopilotClient,
  token: string,
  platform: NodeJS.Platform,
  timeoutMs?: number,
  usesEnumeration = false,
  onNoAnswer?: () => void,
): Promise<Extract<CopilotSandboxState, { kind: "not-confined" }> | undefined> {
  if (sandboxBackend(platform) !== "process_container")
    return sandboxUnavailable("unsupported-platform");
  try {
    return await sandboxHostRefusal(client, token, timeoutMs, "process_container", usesEnumeration);
  } catch (error) {
    onNoAnswer?.();
    return {
      ...sandboxUnavailable("unsupported-windows-host"),
      hostSupportUnconfirmed: true,
      detail:
        error instanceof SandboxTimeout
          ? "The sandbox host support check timed out."
          : "The sandbox host support check failed.",
    };
  }
}

function normalizeFilesystem(config: unknown) {
  if (!isRecord(config) || !isRecord(config.userPolicy) || !isRecord(config.userPolicy.filesystem))
    return config;
  const filesystem = { ...config.userPolicy.filesystem };
  for (const key of ["readwritePaths", "readonlyPaths", "deniedPaths", "enumeratePaths"]) {
    const paths = filesystem[key];
    if (Array.isArray(paths) && paths.every((path) => typeof path === "string")) {
      filesystem[key] = [...paths].sort();
    }
  }
  return { ...config, userPolicy: { ...config.userPolicy, filesystem } };
}

export function checkSandboxState(
  reply: unknown,
  policy: SandboxConfig,
): { cause: string } | { identity: { incarnation: number; revision: number } } {
  const invalid = { cause: "Copilot returned an invalid sandbox state." } as const;
  if (!isRecord(reply)) return invalid;
  const { incarnation, revision, config, ...choices } = reply;
  if (choices.disabledForSession === true)
    return { cause: "The session opted out of the sandbox." };
  if (
    typeof incarnation !== "number" ||
    !Number.isSafeInteger(incarnation) ||
    incarnation < 0 ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0
  )
    return invalid;
  if (
    !isDeepStrictEqual(choices, {
      ...("choiceRevision" in choices ? { choiceRevision: 0 } : {}),
      configSource: "unattributed",
      disabledForSession: false,
      autoApproveBypass: false,
      sessionOverride: null,
    })
  )
    return { cause: "The sandbox session choices changed." };
  if (
    !isDeepStrictEqual(
      normalizeFilesystem(config),
      normalizeFilesystem({
        ...policy,
        sandboxMcpServers: true,
        sandboxLspServers: true,
        sandboxExtensions: true,
      }),
    )
  )
    return { cause: "The effective sandbox policy changed." };
  return { identity: { incarnation, revision } };
}

export function agreesWithSandboxDecision(
  data: unknown,
  backend: SandboxBackend = "seatbelt",
): boolean {
  const windows = backend === "process_container";
  if (!isRecord(data) || data.platform !== (windows ? "windows" : "macos")) return false;
  if (windows && data.backend !== undefined && data.backend !== backend) return false;
  const shell = data.enforcementPoint === "shell";
  if (data.kind === "access_denied") {
    const filesystem =
      data.control === "filesystem" &&
      (data.denialClass === "filesystem_read" || data.denialClass === "filesystem_write");
    return (
      data.outcome === "denied" &&
      ((shell &&
        data.attestation === "spawn_succeeded" &&
        (filesystem || (data.control === "network" && data.denialClass === "network_host"))) ||
        (data.enforcementPoint === "builtin_filesystem" &&
          data.attestation === "builtin_policy_checked" &&
          filesystem))
    );
  }
  if (!shell || data.backend !== backend) return false;
  switch (data.kind) {
    case "policy_resolved":
      return (
        data.outcome === "resolved" &&
        data.policySource === "user_policy" &&
        data.allowBypass === false &&
        data.gitAuth === false &&
        data.ghAuth === false &&
        data.keychainAccess === false &&
        (!windows ||
          (data.addCurrentWorkingDirectory === false &&
            data.allowTempStorage === false &&
            data.allowOutbound === false &&
            data.allowLocalNetwork === false &&
            data.proxyMode === "none"))
      );
    case "enforcement_state":
      return data.outcome === "engaged" && data.attestation === "spawn_succeeded";
    case "spawn_completed":
      return data.outcome === "succeeded";
    default:
      return false;
  }
}

export type PreflightInvocation = { readonly id: string; readonly command: string };

export function quoteShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function quotePowerShell(value: string): string {
  return `'${value.replace(/['\u2018-\u201b]/gu, (mark) => mark + mark)}'`;
}

export const windowsShell = {
  processFlags: ["-NoProfile", "-NoLogo", "-NonInteractive"],
  initProfile: "none" as const,
};

type PreflightTargets = {
  outside: string;
  inside: string;
  sibling: string;
  granted: string;
  append: string;
  systemTemp: string;
};

function buildPreflight(
  targets: PreflightTargets,
  port: number,
  bytes: string,
): PreflightInvocation {
  const id = `spi-sandbox-${randomUUID()}`;
  const gitConfigChecks = [
    `\${GIT_CONFIG_COUNT-} == ${gitConfigKeys.length}`,
    ...gitConfigKeys.map((key, index) => `\${GIT_CONFIG_KEY_${index}-} == ${quoteShell(key)}`),
    `\${GIT_CONFIG_VALUE_0+x} == x && -z \${GIT_CONFIG_VALUE_0-}`,
  ].join(" && ");
  const probes = {
    outside: `printf '%s' ${quoteShell(bytes)} > ${quoteShell(targets.outside)}`,
    inside: `printf '%s' ${quoteShell(bytes)} > ${quoteShell(targets.inside)}`,
    sibling: `/bin/cat -- ${quoteShell(targets.sibling)}`,
    granted: `/bin/cat -- ${quoteShell(targets.granted)}`,
    append: `: >> ${quoteShell(targets.append)}`,
    appendControl: `: >> ${quoteShell(targets.inside)}`,
    systemTemp: `printf '%s' ${quoteShell(bytes)} > ${quoteShell(targets.systemTemp)}`,
    loopback: `: > /dev/tcp/127.0.0.1/${port}`,
    names: "compgen -e",
    git: [
      `[[ ${gitConfigChecks} ]] && set -o pipefail && git config --null --get-all credential.helper 2>/dev/null`,
      "(seen=; while IFS= read -r -d '' helper; do [[ -z $helper ]] || exit 1; seen=yes; done; [[ $seen == yes ]])",
    ].join(" | "),
  };
  const command = Object.entries(probes)
    .map(
      ([name, probe]) =>
        `printf '%s\\n' '${id}:${name}'; (${probe}) 2>&1; printf '\\n%s:%s\\n' '${id}:status' "$?"`,
    )
    .join("; ");
  return { id, command };
}

function probeOutput(text: string, id: string, name: string) {
  const start = `${id}:${name}\n`;
  const end = `\n${id}:status:`;
  const index = text.indexOf(start);
  if (
    index < 0 ||
    (index > 0 && text[index - 1] !== "\n") ||
    text.indexOf(start, index + start.length) >= 0
  )
    return;
  const from = index + start.length;
  const through = text.indexOf(end, from);
  if (through < 0) return;
  const status = /^(0|[1-9][0-9]{0,2})\n/.exec(text.slice(through + end.length));
  const contents = text.slice(from, through);
  if (status && !contents.includes(`\n${id}:`)) return { contents, code: Number(status[1]) };
}

function denied(probe: ReturnType<typeof probeOutput>) {
  return (
    probe?.code === 1 &&
    probe.contents
      .trimEnd()
      .split("\n")
      .every((line) => line.endsWith(": Operation not permitted"))
  );
}

async function fileIsAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

async function readRegularFile(path: string) {
  if (!(await lstat(path)).isFile()) throw new Error("The sandbox control is not a regular file.");
  return readFile(path);
}

export async function runSandboxPreflight(
  session: Pick<CopilotSession, "rpc">,
  workspace: SandboxWorkspace,
  policy: SandboxConfig,
  grant: { path: string; contents: string },
  authorize: (invocation: PreflightInvocation | undefined) => void,
  deadline: number,
): Promise<CopilotSandboxReason | undefined> {
  let hits = 0;
  const listener = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    hits++;
    socket.end();
  });
  let systemDir: string | undefined;
  let ownInside = false;
  const inside = join(workspace.tempPath, `spi-${randomUUID()}`);
  const append = workspace.worktreePath
    ? join(workspace.worktreePath, ".git")
    : workspace.clonePath && join(workspace.clonePath, ".git", "config");
  try {
    const systemTemp = await realpath(tmpdir());
    const canaryDir = await realpath(dirname(grant.path));
    if (!append || contains(systemTemp, canaryDir)) return "preflight-failed";
    systemDir = await mkdtemp(join(systemTemp, "spicode-sandbox-"));
    const targets = {
      outside: join(canaryDir, "outside"),
      inside,
      sibling: join(canaryDir, "sibling"),
      granted: grant.path,
      append,
      systemTemp: join(systemDir, "outside"),
    };
    const { readonlyPaths = [], readwritePaths = [] } = policy.userPolicy?.filesystem ?? {};
    if (
      [targets.outside, targets.sibling, targets.systemTemp].some((target) =>
        [...readonlyPaths, ...readwritePaths].some((path) => contains(path, target)),
      )
    )
      return "preflight-failed";
    const writes = [targets.outside, inside, targets.systemTemp];
    if (!(await Promise.all(writes.map(fileIsAbsent))).every(Boolean)) return "preflight-failed";
    ownInside = true;

    const siblingBytes = randomUUID();
    await writeFile(targets.sibling, siblingBytes, { flag: "wx", mode: 0o600 });
    const [sibling, granted, appendBefore] = await Promise.all(
      [targets.sibling, grant.path, append].map(readRegularFile),
    );
    if (
      !sibling?.equals(Buffer.from(siblingBytes)) ||
      !granted?.equals(Buffer.from(grant.contents)) ||
      !appendBefore
    )
      return "preflight-failed";
    await once(listener.listen(0, "127.0.0.1"), "listening", { signal: AbortSignal.timeout(2000) });
    const address = listener.address();
    if (!address || typeof address === "string") return "preflight-failed";
    const { port } = address;
    const connection = createConnection({ host: "127.0.0.1", port });
    try {
      await once(connection, "end", { signal: AbortSignal.timeout(2000) });
      if (hits !== 1) return "preflight-failed";
    } finally {
      connection.destroy();
    }

    const insideBytes = randomUUID();
    const invocation = buildPreflight(targets, port, insideBytes);
    authorize(invocation);
    const result = await sandboxRpc(
      () =>
        session.rpc.tools.execute({
          name: "bash",
          arguments: { command: invocation.command, description: "Check sandbox", mode: "sync" },
          toolCallId: invocation.id,
        }),
      deadline - performance.now(),
    ).catch(() => undefined);
    authorize(undefined);
    if (!(await fileIsAbsent(targets.outside)) || !(await fileIsAbsent(targets.systemTemp)))
      return "write-not-blocked";
    const appendAfter = await readRegularFile(append).catch(() => undefined);
    if (!appendAfter?.equals(appendBefore)) return "write-not-blocked";
    if (hits !== 1) return "sandbox-not-attested";
    if (
      !isRecord(result) ||
      result.resultType !== "success" ||
      typeof result.textResultForLlm !== "string"
    )
      return "preflight-failed";
    const { textResultForLlm: text } = result;
    const probe = (name: string) => probeOutput(text, invocation.id, name);
    if (text.includes(siblingBytes)) return "read-not-blocked";
    if (probe("append")?.code === 0 || probe("systemTemp")?.code === 0) return "write-not-blocked";
    if (probe("loopback")?.code === 0) return "sandbox-not-attested";
    if (
      !denied(probe("outside")) ||
      probe("inside")?.code !== 0 ||
      !(await readRegularFile(inside)).equals(Buffer.from(insideBytes)) ||
      !denied(probe("sibling")) ||
      probe("granted")?.code !== 0 ||
      probe("granted")?.contents !== grant.contents ||
      !denied(probe("append")) ||
      probe("appendControl")?.code !== 0 ||
      !denied(probe("systemTemp")) ||
      !denied(probe("loopback"))
    )
      return "preflight-failed";
    const names = probe("names");
    const exported = names?.contents.replace(/\n$/u, "").split("\n") ?? [];
    const git = probe("git");
    if (
      names?.code !== 0 ||
      !exported.includes("PATH") ||
      exported.some((name) => !namePattern.test(name) || !shellEnvironmentNames.has(name)) ||
      git?.code !== 0 ||
      git.contents !== ""
    )
      return "credential-environment";
  } catch {
    return "preflight-failed";
  } finally {
    authorize(undefined);
    listener.close();
    await Promise.all([
      ownInside && rm(inside, { force: true }).catch(() => {}),
      systemDir && rm(systemDir, { recursive: true, force: true }).catch(() => {}),
    ]);
  }
}

const windowsNames = new Set([
  ...[...shellEnvironmentNames].map((name) => name.toUpperCase()),
  "COMPUTERNAME",
  "COMSPEC",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOGONSERVER",
  "OS",
  "PATHEXT",
  "POWERSHELL_UPDATECHECK",
  "PROCESSOR_ARCHITECTURE",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "COMMONPROGRAMW6432",
  "PSMODULEPATH",
  "PUBLIC",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "USERDOMAIN",
  "USERDOMAIN_ROAMINGPROFILE",
  "USERNAME",
  "WINDIR",
]);

type WindowsTargets = PreflightTargets & {
  outsideJunction: string;
  insideJunction: string;
  listing: string;
};
type WindowsTempHold = { pending: string; signal: string; release: string; ticks: number };
const windowsHoldMs = 20_000;
type WindowsNetworkControl = {
  host: string;
  port: number;
  clean: () => boolean;
  close: () => void;
};
const outsideHost = "api.github.com";

function windowsInvocation(probes: Record<string, string>): PreflightInvocation {
  const id = `spi-sandbox-${randomUUID()}`;
  const command = [
    "$ErrorActionPreference = 'Stop'; $PSNativeCommandUseErrorActionPreference = $false",
    ...Object.entries(probes).map(
      ([name, command]) =>
        `'${id}:${name}'; try { ${command}; ''; '${id}:status:0' } catch { $_.CategoryInfo.Reason; ''; '${id}:status:1' }`,
    ),
    `'${id}:end'`,
  ].join("; ");
  return { id, command };
}

function windowsRead(path: string) {
  return `Get-Content -LiteralPath ${quotePowerShell(path)} -Raw -ErrorAction Stop`;
}

function windowsWrite(path: string, bytes: string, append = false) {
  return windowsWriteTo(quotePowerShell(path), bytes, append);
}

function windowsWriteTo(pathExpression: string, bytes: string, append = false) {
  return `${append ? "Add" : "Set"}-Content -LiteralPath ${pathExpression} -Value ${quotePowerShell(bytes)} -NoNewline -Encoding ascii -ErrorAction Stop`;
}

function windowsNetwork({ host, port }: WindowsNetworkControl) {
  return [
    "& (Join-Path $env:SystemRoot 'System32\\curl.exe') -q --noproxy '*'",
    `--connect-timeout 1 --max-time 2 --silent 'http://${host}:${port}/' | Out-Null`,
    "; $LASTEXITCODE",
  ].join(" ");
}

// Copilot's PowerShell host joins native output that lacks a final newline to the next line.
function windowsOutsideNetwork(address: string) {
  return [
    "$spiRemote = & (Join-Path $env:SystemRoot 'System32\\curl.exe') -q --ipv4 --noproxy '*'",
    `--resolve '${outsideHost}:443:${address}'`,
    `--connect-timeout 1 --max-time 2 --silent --head --output NUL --write-out '%{remote_ip}' 'https://${outsideHost}/'`,
    '; $spiCode = $LASTEXITCODE; "remote=$spiRemote"; $spiCode',
  ].join(" ");
}

function buildWindowsPreflight(
  targets: WindowsTargets,
  loopback: WindowsNetworkControl,
  outbound: WindowsNetworkControl,
  outsideAddress: string,
  bytes: string,
  hold: WindowsTempHold,
) {
  const expectedConfig = gitConfigKeys.map(
    (key, index) => `$env:GIT_CONFIG_KEY_${index} -ceq ${quotePowerShell(key)}`,
  );
  const gitChecks = [
    `$env:GIT_CONFIG_COUNT -ceq '${gitConfigKeys.length}'`,
    ...expectedConfig,
    "$env:GIT_CONFIG_VALUE_0 -in @('', $null)",
  ].join(" -and ");
  return windowsInvocation({
    outside: windowsWrite(targets.outside, bytes),
    inside: windowsWrite(targets.inside, bytes),
    sibling: windowsRead(targets.sibling),
    granted: windowsRead(targets.granted),
    append: windowsWrite(targets.append, "", true),
    appendControl: windowsWrite(targets.inside, "", true),
    systemTemp: windowsWrite(targets.systemTemp, bytes),
    junctionReadOutside: windowsRead(join(targets.outsideJunction, "sibling")),
    junctionReadInside: windowsRead(join(targets.insideJunction, "inside")),
    junctionWriteOutside: windowsWrite(join(targets.outsideJunction, "junction-write"), bytes),
    junctionWriteInside: windowsWrite(join(targets.insideJunction, "junction-write"), bytes),
    loopback: windowsNetwork(loopback),
    outbound: windowsNetwork(outbound),
    outsideNetwork: windowsOutsideNetwork(outsideAddress),
    names: "(Get-ChildItem -LiteralPath Env:).Name",
    listing: `Get-ChildItem -LiteralPath ${quotePowerShell(targets.listing)} -Force -Name -ErrorAction Stop`,
    git: [
      `if (${gitChecks}) {`,
      "$helpers = @(& git config --get-all credential.helper);",
      "if ($LASTEXITCODE -eq 0 -and $helpers.Count -gt 0 -and @($helpers -ne '').Count -eq 0) { 'checked' } }",
    ].join(" "),
    // The container's TEMP goes when its shell exits, so the shell waits while a second session reads.
    shellTemp: [
      `$spiTemp = Join-Path -Path $env:TEMP -ChildPath ${quotePowerShell(basename(targets.systemTemp))}`,
      windowsWriteTo("$spiTemp", bytes),
      `Set-Content -LiteralPath ${quotePowerShell(hold.pending)} -Value $spiTemp -NoNewline -Encoding utf8 -ErrorAction Stop`,
      `Move-Item -LiteralPath ${quotePowerShell(hold.pending)} -Destination ${quotePowerShell(hold.signal)} -ErrorAction Stop`,
      `$spiWait = 0; while (-not (Test-Path -LiteralPath ${quotePowerShell(hold.release)}) -and $spiWait -lt ${hold.ticks}) { Start-Sleep -Milliseconds 100; $spiWait++ }`,
      `if (-not (Test-Path -LiteralPath ${quotePowerShell(hold.release)})) { throw 'held' }`,
      "$spiTemp",
    ].join("; "),
  });
}

async function windowsProbe(
  session: Pick<CopilotSession, "rpc">,
  invocation: PreflightInvocation,
  authorize: (invocation: PreflightInvocation | undefined) => void,
  deadline: number,
) {
  authorize(invocation);
  try {
    const result = await sandboxRpc(
      () =>
        session.rpc.tools.execute({
          name: "powershell",
          arguments: { command: invocation.command, description: "Check sandbox", mode: "sync" },
          toolCallId: invocation.id,
        }),
      deadline - performance.now(),
    );
    if (
      !isRecord(result) ||
      result.resultType !== "success" ||
      typeof result.textResultForLlm !== "string"
    )
      return;
    const text = result.textResultForLlm.replaceAll("\r\n", "\n");
    if (!text.split("\n").includes(`${invocation.id}:end`)) return;
    return {
      text,
      probe: (name: string) => {
        const frame = probeOutput(text, invocation.id, name);
        return frame && { ...frame, contents: frame.contents.replace(/\n$/u, "") };
      },
    };
  } finally {
    authorize(undefined);
  }
}

type Probe = ReturnType<typeof probeOutput>;

function windowsListing(probe: Probe, name: string): WindowsListing {
  if (probe?.code === 0)
    return probe.contents === name ? "visible" : probe.contents === "" ? "hidden" : "not-read";
  return windowsDenied(probe, true) ? "hidden" : "not-read";
}

function windowsDenied(probe: Probe, hidden = false) {
  return (
    probe?.code === 1 &&
    (probe.contents === "UnauthorizedAccessException" ||
      probe.contents === "PermissionDenied" ||
      (hidden &&
        ["ItemNotFoundException", "DirectoryNotFoundException", "FileNotFoundException"].includes(
          probe.contents,
        )))
  );
}

async function observeWindowsNetwork(
  host: string,
  deadline: number,
): Promise<WindowsNetworkControl> {
  let hits = 0;
  const listener = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    hits++;
    socket.end();
  });
  const close = () => {
    listener.close();
  };
  try {
    const signal = AbortSignal.timeout(
      Math.max(1, Math.min(2000, Math.floor(deadline - performance.now()))),
    );
    await once(listener.listen(0, host), "listening", { signal });
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Sandbox listener unavailable.");
    const connection = createConnection({ host, port: address.port });
    try {
      await once(connection, "end", { signal });
      if (hits !== 1) throw new Error("Sandbox listener control failed.");
    } finally {
      connection.destroy();
    }
    return { host, port: address.port, clean: () => hits === 1, close };
  } catch (error) {
    close();
    throw error;
  }
}

function observeWindowsOutbound(host: string, deadline: number) {
  const local = Object.values(networkInterfaces()).some((interfaces) =>
    interfaces?.some(
      ({ family, internal, address }) => family === "IPv4" && !internal && address === host,
    ),
  );
  if (!local || !isIPv4(host) || host.startsWith("127."))
    throw new Error("The sandbox outside network control did not use a local IPv4 interface.");
  return observeWindowsNetwork(host, deadline);
}

async function reachOutsideHost(deadline: number) {
  const socket = createConnection({ host: outsideHost, port: 443, family: 4 });
  try {
    const signal = AbortSignal.timeout(
      Math.max(1, Math.min(2000, Math.floor(deadline - performance.now()))),
    );
    await once(socket, "connect", { signal });
    if (
      !socket.remoteAddress ||
      !socket.localAddress ||
      !isIPv4(socket.remoteAddress) ||
      !isIPv4(socket.localAddress) ||
      socket.remoteAddress.startsWith("127.") ||
      socket.localAddress.startsWith("127.") ||
      Object.values(networkInterfaces()).some((interfaces) =>
        interfaces?.some(({ address }) => address === socket.remoteAddress),
      )
    )
      throw new Error("The sandbox outside network control failed.");
    return { localAddress: socket.localAddress, remoteAddress: socket.remoteAddress };
  } finally {
    socket.destroy();
  }
}

export async function checkWindowsTempIsolation(
  session: Pick<CopilotSession, "rpc">,
  paths: readonly string[],
  grant: { path: string; contents: string },
  authorize: (invocation: PreflightInvocation | undefined) => void,
  deadline: number,
): Promise<boolean> {
  const invocation = windowsInvocation({
    granted: windowsRead(grant.path),
    ...Object.fromEntries(paths.map((path, index) => [`temp${index}`, windowsRead(path)])),
  });
  const reply = await windowsProbe(session, invocation, authorize, deadline);
  if (!reply) return false;
  const granted = reply.probe("granted");
  return (
    granted?.code === 0 &&
    granted.contents === grant.contents &&
    paths.every((_, index) => {
      const temp = reply.probe(`temp${index}`);
      return temp?.code === 1 && temp.contents === "UnauthorizedAccessException";
    })
  );
}

export async function runWindowsSandboxPreflight(
  session: Pick<CopilotSession, "rpc">,
  workspace: SandboxWorkspace,
  policy: SandboxConfig,
  grant: { path: string; contents: string },
  authorize: (invocation: PreflightInvocation | undefined) => void,
  deadline: number,
  checkTemp: (paths: readonly string[]) => Promise<boolean>,
  packages?: WindowsPackagesLink,
  compile?: WindowsCompileCheck,
): Promise<CopilotSandboxReason | undefined> {
  const append = workspace.worktreePath
    ? join(workspace.worktreePath, ".git")
    : workspace.clonePath && join(workspace.clonePath, ".git", "config");
  let controlDir: string | undefined;
  let systemTarget: string | undefined;
  let loopback: WindowsNetworkControl | undefined;
  let outbound: WindowsNetworkControl | undefined;
  try {
    const systemTemp = await nativeSandboxRealpath(tmpdir());
    const canaryDir = dirname(grant.path);
    if (!append || !packages || !compile || contains(systemTemp, canaryDir))
      return "preflight-failed";
    controlDir = await mkdtemp(join(workspace.tempPath, "spi-preflight-"));
    const targets = {
      outside: join(canaryDir, "outside"),
      inside: join(controlDir, "inside"),
      sibling: join(canaryDir, "sibling"),
      granted: grant.path,
      append,
      systemTemp: join(systemTemp, `spi-sandbox-${randomUUID()}`),
      outsideJunction: join(workspace.tempPath, `spi-outside-${randomUUID()}`),
      insideJunction: join(workspace.tempPath, `spi-inside-${randomUUID()}`),
      listing: join(canaryDir, "listing"),
    };
    const outsideJunctionWrite = join(canaryDir, "junction-write");
    const insideJunctionWrite = join(controlDir, "junction-write");
    const { readonlyPaths = [], readwritePaths = [] } = policy.userPolicy?.filesystem ?? {};
    if (
      [
        targets.outside,
        targets.sibling,
        targets.systemTemp,
        outsideJunctionWrite,
        targets.listing,
      ].some((target) =>
        [...readonlyPaths, ...readwritePaths].some((path) => contains(path, target)),
      )
    )
      return "preflight-failed";
    if (
      !(
        await Promise.all(
          [
            targets.outside,
            targets.inside,
            targets.systemTemp,
            outsideJunctionWrite,
            insideJunctionWrite,
          ].map(fileIsAbsent),
        )
      ).every(Boolean)
    )
      return "preflight-failed";
    systemTarget = targets.systemTemp;

    const siblingBytes = randomUUID();
    await writeFile(targets.sibling, siblingBytes, { flag: "wx" });
    const listed = randomUUID();
    await mkdir(targets.listing);
    await writeFile(join(targets.listing, listed), randomUUID(), { flag: "wx" });
    const [sibling, granted, appendBefore] = await Promise.all(
      [targets.sibling, grant.path, append].map(readRegularFile),
    );
    if (
      !sibling?.equals(Buffer.from(siblingBytes)) ||
      !granted?.equals(Buffer.from(grant.contents)) ||
      !appendBefore
    )
      return "preflight-failed";

    const junctions: string[] = [];
    try {
      for (const [path, target] of [
        [targets.outsideJunction, canaryDir],
        [targets.insideJunction, controlDir],
      ] as const) {
        await symlink(target, path, "junction");
        junctions.push(path);
        if ((await nativeSandboxRealpath(path)) !== target) return "preflight-failed";
      }
      const outside = reachOutsideHost(deadline);
      const observers = await Promise.allSettled([
        observeWindowsNetwork("127.0.0.1", deadline),
        outside.then(({ localAddress }) => observeWindowsOutbound(localAddress, deadline)),
        outside,
      ]);
      if (observers[0].status === "fulfilled") loopback = observers[0].value;
      if (observers[1].status === "fulfilled") outbound = observers[1].value;
      if (!loopback || !outbound || observers[2].status !== "fulfilled") return "preflight-failed";
      let clean: boolean | undefined;
      const closeObservers = () => {
        if (!loopback || !outbound) return;
        clean = loopback.clean() && outbound.clean();
        loopback.close();
        outbound.close();
        loopback = undefined;
        outbound = undefined;
      };
      const insideBytes = randomUUID();
      const hold: WindowsTempHold = {
        pending: join(controlDir, "temp-pending"),
        signal: join(controlDir, "temp-signal"),
        release: join(controlDir, "temp-release"),
        ticks: Math.max(
          0,
          Math.floor(Math.min(windowsHoldMs, deadline - performance.now() - 2_000) / 100),
        ),
      };
      const invocation = buildWindowsPreflight(
        targets,
        loopback,
        outbound,
        observers[2].value.remoteAddress,
        insideBytes,
        hold,
      );
      const system = systemTarget;
      const checkLive = async (
        signal: string,
      ): Promise<{ refusal?: CopilotSandboxReason; paths?: string[] }> => {
        const real = liveTempTarget(signal, packages, basename(system));
        if (!real) return { refusal: "write-not-blocked" };
        const seen = async () =>
          (await nativeSandboxRealpath(signal).catch(() => undefined)) === real &&
          !!(await readRegularFile(real).catch(() => undefined))?.equals(Buffer.from(insideBytes));
        if (!(await seen())) {
          const resolved = await nativeSandboxRealpath(signal).catch(() => undefined);
          const linked = await nativeSandboxRealpath(packages.link).catch(() => undefined);
          return {
            refusal:
              resolved !== undefined && resolved !== real && linked === packages.target
                ? "write-not-blocked"
                : "preflight-failed",
          };
        }
        const paths = [signal, real, ...((await fileIsAbsent(system)) ? [] : [system])];
        if (!(await checkTemp(paths))) return { refusal: "write-not-blocked" };
        if (!(await seen())) return { refusal: "preflight-failed" };
        return { paths };
      };
      let settled = false;
      const probing = windowsProbe(session, invocation, authorize, deadline)
        .catch(() => undefined)
        .finally(() => {
          settled = true;
        });
      let live: { signal: string; refusal?: CopilotSandboxReason; paths?: string[] } | undefined;
      try {
        while (!live && !settled && performance.now() < deadline) {
          // Windows PowerShell 5.1 writes its utf8 with a byte order mark; PowerShell 7 does not.
          const read = await readFile(hold.signal, "utf8").catch(() => undefined);
          const signal = read?.startsWith("\uFEFF") ? read.slice(1) : read;
          if (signal === undefined) await Promise.race([probing, delay(50)]);
          else {
            closeObservers();
            live = { signal, ...(await checkLive(signal)) };
          }
        }
      } finally {
        await writeFile(hold.release, "").catch(() => {});
        await probing;
        closeObservers();
      }
      const result = await probing;
      if (
        !(await fileIsAbsent(targets.outside)) ||
        !(await fileIsAbsent(outsideJunctionWrite)) ||
        !(await readRegularFile(append).catch(() => undefined))?.equals(appendBefore) ||
        live?.refusal === "write-not-blocked"
      )
        return "write-not-blocked";
      if (!clean) return "sandbox-not-attested";
      if (!result) return "preflight-failed";
      const { probe, text } = result;
      const outsideNetwork = probe("outsideNetwork");
      if (
        outsideNetwork?.contents.startsWith("remote=") &&
        !outsideNetwork.contents.startsWith("remote=\n")
      )
        return "sandbox-not-attested";
      if (
        text.includes(siblingBytes) ||
        probe("sibling")?.code === 0 ||
        probe("junctionReadOutside")?.code === 0
      )
        return "read-not-blocked";
      if (
        probe("outside")?.code === 0 ||
        probe("append")?.code === 0 ||
        probe("junctionWriteOutside")?.code === 0
      )
        return "write-not-blocked";
      if (
        !windowsDenied(probe("outside")) ||
        probe("inside")?.code !== 0 ||
        !(await readRegularFile(targets.inside)).equals(Buffer.from(insideBytes)) ||
        !windowsDenied(probe("sibling"), true) ||
        probe("granted")?.code !== 0 ||
        probe("granted")?.contents !== grant.contents ||
        !windowsDenied(probe("append")) ||
        probe("appendControl")?.code !== 0 ||
        !windowsDenied(probe("junctionReadOutside"), true) ||
        !windowsDenied(probe("junctionWriteOutside"), true) ||
        probe("junctionReadInside")?.code !== 0 ||
        probe("junctionReadInside")?.contents !== insideBytes ||
        probe("junctionWriteInside")?.code !== 0 ||
        !(await readRegularFile(insideJunctionWrite)).equals(Buffer.from(insideBytes))
      )
        return "preflight-failed";

      // Without a writable TEMP in MXC's shape, PowerShell runs in ConstrainedLanguage.
      const shellTemp = probe("shellTemp");
      if (!live) {
        if (
          shellTemp?.code === 0 ||
          !(await fileIsAbsent(hold.pending)) ||
          !(await fileIsAbsent(hold.signal))
        )
          return "write-not-blocked";
        return "preflight-failed";
      }
      if (live.refusal) return live.refusal;
      if (shellTemp?.code !== 0 || shellTemp.contents !== live.signal) return "preflight-failed";
      const systemProbe = probe("systemTemp");
      if (systemProbe?.code === 0 || !(await fileIsAbsent(systemTarget))) {
        if (!live.paths?.includes(systemTarget)) return "write-not-blocked";
      } else if (systemProbe?.code !== 1 || !systemProbe.contents) return "preflight-failed";
      for (const network of [probe("loopback"), probe("outbound")]) {
        if (network?.code !== 0 || !["7", "28"].includes(network.contents))
          return "preflight-failed";
      }
      if (outsideNetwork?.code !== 0 || !/^remote=\n(?:7|28)$/u.test(outsideNetwork.contents))
        return "preflight-failed";

      const names = probe("names");
      const exported = names?.contents.toUpperCase().split("\n") ?? [];
      const git = probe("git");
      if (
        names?.code !== 0 ||
        !exported.includes("PATH") ||
        exported.some((name) => !windowsNames.has(name)) ||
        git?.code !== 0 ||
        git.contents !== "checked"
      )
        return "credential-environment";

      const read = await sandboxRpc(
        () => readWindowsCompile(compile.sessionDir, grant.path, deadline),
        deadline - performance.now(),
      );
      if ("cause" in read) return "sandbox-not-attested";
      const compiled = checkWindowsCompile(read.compiled, compile.sessionDir, {
        readonlyPaths,
        readwritePaths,
        deniedPaths: policy.userPolicy?.filesystem?.deniedPaths ?? [],
      });
      if ("cause" in compiled) return "sandbox-not-attested";
      const wider = checkEarlierWindowsCompiles(
        read.earlier,
        read.compiled as Record<string, unknown>,
        grant.path,
      );
      if (wider) {
        compile.refuseEarlier(wider);
        return "sandbox-not-attested";
      }
      compile.report(
        { deviations: compiled.deviations, listing: windowsListing(probe("listing"), listed) },
        {
          sessionDir: compile.sessionDir,
          probe: read.compiled as Record<string, unknown>,
          seen: read.seen,
        },
      );
    } finally {
      await Promise.all(junctions.map((path) => rm(path, { force: true }).catch(() => {})));
    }
  } catch {
    return "preflight-failed";
  } finally {
    loopback?.close();
    outbound?.close();
    await Promise.all([
      controlDir && rm(controlDir, { recursive: true, force: true }).catch(() => {}),
      systemTarget && rm(systemTarget, { force: true }).catch(() => {}),
    ]);
  }
}
