// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CopilotClient, CopilotSession, SandboxConfig } from "@microsoft/copilot-sdk";

export interface SandboxWorkspace {
  readonly clonePath?: string;
  readonly worktreePath?: string;
  readonly tempPath: string;
  readonly toolchainPaths?: readonly string[];
}

export interface SandboxRuntimePaths {
  readonly canaryRoot: string;
  readonly tempPath: string;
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
): Promise<SandboxWorkspace> {
  checkWorkspace(workspace);
  const { clonePath, worktreePath, tempPath, toolchainPaths = [] } = workspace;
  const [clone, worktree, temp, tools] = await Promise.all([
    clonePath === undefined ? undefined : realpath(clonePath),
    worktreePath === undefined ? undefined : realpath(worktreePath),
    realpath(tempPath),
    Promise.all(toolchainPaths.map((path) => realpath(path))),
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

export type CopilotSandboxReason =
  | "unsupported-platform"
  | "unsupported-host"
  | "preflight-not-run"
  | "preflight-failed"
  | "write-not-blocked"
  | "read-not-blocked"
  | "credential-environment"
  | "sandbox-not-attested"
  | "session-released";

export type CopilotSandboxState =
  | { readonly kind: "confined"; readonly backend: "seatbelt" }
  | {
      readonly kind: "not-confined";
      readonly reason: CopilotSandboxReason;
      readonly detail?: string;
    };

const SANDBOX_FAILURE: Record<CopilotSandboxReason, string> = {
  "unsupported-platform": "Confinement is unavailable on this platform.",
  "unsupported-host": "This host does not support the Copilot sandbox.",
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

export async function sandboxHostRefusal(client: CopilotClient, token: string, timeoutMs?: number) {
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
  const reply = await support;
  const capabilities =
    isRecord(reply) && Array.isArray(reply.capabilities) ? reply.capabilities : [];
  const missing = requiredCapabilities.find((name) => {
    const entries = capabilities.filter((entry) => isRecord(entry) && entry.name === name);
    return entries.length !== 1 || entries[0].supported !== true;
  });
  if (isRecord(reply) && reply.supported === true && !missing) return;
  const entries = capabilities.filter((entry) => isRecord(entry) && entry.name === missing);
  const feature = entries.length === 1 && entries[0].supported === false ? entries[0] : undefined;
  const reason = (isRecord(reply) && reply.reason) || (isRecord(feature) && feature.reason);
  const detail =
    typeof reason === "string"
      ? (token ? reason.replaceAll(token, "[redacted]") : reason)
          .replace(/\b(?:gh[oprsu]_|github_pat_|glpat-)[\w-]+/gu, "[redacted]")
          .replace(/[\p{Cc}\p{Cf}]/gu, " ")
          .trim()
          .slice(0, 240)
      : "";
  return {
    kind: "not-confined",
    reason:
      isRecord(reply) && (reply.supported === false || (reply.supported === true && feature))
        ? "unsupported-host"
        : "sandbox-not-attested",
    detail:
      detail || (missing ? `Sandbox capability unavailable: ${missing}` : "Sandbox unavailable."),
  } as const;
}

function normalizeFilesystem(config: unknown) {
  if (!isRecord(config) || !isRecord(config.userPolicy) || !isRecord(config.userPolicy.filesystem))
    return config;
  const filesystem = { ...config.userPolicy.filesystem };
  for (const key of ["readwritePaths", "readonlyPaths", "deniedPaths"]) {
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

export function agreesWithSandboxDecision(data: unknown): boolean {
  if (!isRecord(data) || data.platform !== "macos") return false;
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
  if (!shell || data.backend !== "seatbelt") return false;
  switch (data.kind) {
    case "policy_resolved":
      return (
        data.outcome === "resolved" &&
        data.policySource === "user_policy" &&
        data.allowBypass === false &&
        data.gitAuth === false &&
        data.ghAuth === false &&
        data.keychainAccess === false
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
