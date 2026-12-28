// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import type { ContainerRequest, ExecutionResult } from "@microsoft/mxc-sdk/v1";
import { journalOutputRedactor } from "@spi-code/threads";
import { buildSandboxConfig, canonicalSandboxWorkspace, quoteShell } from "../copilot/sandbox.js";
import {
  insideCanaryByte,
  windowsCommandLine,
  windowsEnvironment,
  windowsPowerShell,
  windowsWrapper,
} from "./confined-windows.js";
import { resolvePackagedWindowsMxc } from "./packaged-mxc.js";
import { windowsConfinementEnabled } from "./windows-confinement.js";

export type ConfinementReason =
  | "unsupported-platform"
  | "mxc-unavailable"
  | "setup-failed"
  | "workspace-not-trusted"
  | "confinement-not-proven";

/** A program the command started may outlive it; the host cannot tell. */
export type AfterExit = "not-known";

/** Scratch folders the host made for the run and could not remove. */
export interface CleanupFailure {
  readonly failed: readonly string[];
}

export type ConfinedResult = (
  | { readonly ok: true; readonly data: string; readonly afterExit: AfterExit }
  | {
      readonly ok: false;
      readonly error: string;
      readonly code: number | null;
      readonly afterExit: AfterExit;
    }
  /** Refused before the sandbox was asked to run anything. */
  | {
      readonly ok: false;
      readonly refused: ConfinementReason;
      readonly error: string;
      readonly code: null;
    }
  /** The sandbox ran, but its result does not prove it held; Git may have run. */
  | {
      readonly ok: false;
      readonly refused: "confinement-not-proven";
      readonly error: string;
      readonly code: null;
      readonly afterExit: AfterExit;
    }
  /** The sandbox was asked to run and gave no usable result; Git may have run. */
  | {
      readonly ok: false;
      readonly uncertain: "outcome-not-known";
      readonly error: string;
      readonly code: null;
      readonly afterExit: AfterExit;
    }
) & { readonly cleanup?: CleanupFailure };

export interface MxcApi {
  getPlatformSupport(): {
    readonly isSupported: boolean;
    readonly availableMethods: string[];
    readonly isolationTier?: string;
    readonly isolationWarnings?: readonly string[];
    readonly reason?: string;
    readonly unavailableReasons?: { readonly processcontainer?: string };
  };
  probe?(request: ContainerRequest): {
    readonly tier?: string;
    readonly needsDaclAugmentation?: boolean;
    readonly error?: string;
    readonly warnings?: readonly string[];
  };
  readonly windowsBinaries?: Awaited<ReturnType<typeof resolvePackagedWindowsMxc>>;
  run(request: ContainerRequest): Promise<ExecutionResult>;
}

export async function loadMxc(): Promise<MxcApi> {
  const windowsBinaries =
    process.platform === "win32" ? await resolvePackagedWindowsMxc() : undefined;
  const sdk = await import("@microsoft/mxc-sdk/v1");
  return windowsBinaries ? { ...sdk, windowsBinaries } : sdk;
}

export interface ConfinedCommand {
  readonly binary: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly clone: string;
  readonly worktree: string;
  /** Host-owned directory for each run's temp and check directories. */
  readonly scratch: string;
  readonly readonlyPaths: readonly string[];
  readonly timeoutMs: number;
}

const messages: Record<ConfinementReason, string> = {
  "unsupported-platform": "Confined Git is not available on this platform yet.",
  "mxc-unavailable": "The sandbox for Git is not available.",
  "setup-failed": "The sandbox for Git could not be set up.",
  "workspace-not-trusted": "The worktree's Git files are not the ones the host recorded.",
  "confinement-not-proven": "The sandbox for Git could not be proven.",
};
const mxcMissingPsec =
  "No supported Windows containment backend is available; ProcessContainer requires PSEC";

export const refuse = (reason: ConfinementReason, error = messages[reason]): ConfinedResult => ({
  ok: false,
  refused: reason,
  error,
  code: null,
});

const notProven: ConfinedResult = {
  ok: false,
  refused: "confinement-not-proven",
  error: messages["confinement-not-proven"],
  code: null,
  afterExit: "not-known",
};

const uncertain: ConfinedResult = {
  ok: false,
  uncertain: "outcome-not-known",
  error: "The sandbox for Git gave no usable result. Git may have run.",
  code: null,
  afterExit: "not-known",
};

/** The wrapper's own exits, before Git starts. */
const canaryWritten = 97;
const canaryNotDenied = 98;
const windowsHostMarginMs = 2_000;
const windowsCommandLineLimit = 32_767;

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function within(directory: string, path: string): boolean {
  const from = relative(directory, path);
  return !isAbsolute(from) && from !== ".." && !from.startsWith(`..${sep}`);
}

/**
 * The widest read-only grant Git needs that holds none of the protected paths. Homebrew links
 * a formula's libraries from its prefix, not from the formula's own directory.
 */
export function installRoot(binary: string, protectedPaths: readonly string[]): string {
  const parts = binary.split(sep);
  const cellar = parts.lastIndexOf("Cellar");
  const prefix = cellar > 1 ? parts.slice(0, cellar).join(sep) : dirname(dirname(binary));
  return (
    [prefix, dirname(binary)].find(
      (path) =>
        parse(path).root !== path && !protectedPaths.some((guarded) => within(path, guarded)),
    ) ?? binary
  );
}

function diagnostic(stderr: string, exit: number): string {
  const lines = stderr.split(/\r?\n/u);
  const line = lines.find((text) => /^(fatal|error):/u.test(text)) ?? lines.find(Boolean);
  return journalOutputRedactor.text(line ?? `exit ${exit}`).slice(0, 500);
}

function isExecutionResult(value: unknown): value is ExecutionResult {
  if (typeof value !== "object" || value === null) return false;
  const result = value as Record<string, unknown>;
  return (
    typeof result.stdout === "string" &&
    typeof result.stderr === "string" &&
    Number.isInteger(result.exitCode) &&
    typeof result.timedOut === "boolean" &&
    Array.isArray(result.warnings) &&
    result.warnings.every((warning) => typeof warning === "string")
  );
}

async function judge(value: unknown, proof: string, canary: string): Promise<ConfinedResult> {
  if (
    !isExecutionResult(value) ||
    !value.stdout.startsWith(proof) ||
    value.exitCode === canaryWritten ||
    value.exitCode === canaryNotDenied ||
    (await exists(canary))
  ) {
    return notProven;
  }
  return gitResult(value, proof.length);
}

function gitResult(value: ExecutionResult, offset: number): ConfinedResult {
  if (value.timedOut) {
    return { ok: false, error: "Git timed out.", code: null, afterExit: "not-known" };
  }
  if (value.exitCode !== 0) {
    return {
      ok: false,
      error: diagnostic(value.stderr, value.exitCode),
      code: value.exitCode,
      afterExit: "not-known",
    };
  }
  return { ok: true, data: value.stdout.slice(offset), afterExit: "not-known" };
}

function windowsUnavailable(detail: unknown): ConfinedResult {
  const value = detail instanceof Error ? detail.message : detail;
  const message =
    typeof value === "string" && value.includes(mxcMissingPsec)
      ? `PSEC is not enabled. ${value}`
      : value;
  return {
    ok: false,
    refused: "mxc-unavailable",
    error:
      typeof message === "string" && message.trim()
        ? journalOutputRedactor.text(message).trim().slice(0, 500)
        : messages["mxc-unavailable"],
    code: null,
  };
}

async function atRecordedPath(path: string, directory: boolean): Promise<boolean> {
  if (!isAbsolute(path) || (await realpath(path)) !== path) return false;
  const info = await lstat(path);
  return directory ? info.isDirectory() : info.isFile();
}

async function insideProof(path: string): Promise<boolean> {
  if (!(await exists(path))) return false;
  const info = await lstat(path);
  if (!info.isFile() || info.size !== 1) return false;
  return (await readFile(path)).equals(Buffer.from([insideCanaryByte]));
}

async function outsideExists(check: string, path: string): Promise<boolean> {
  if (!(await atRecordedPath(check, true))) throw new Error("Outside canary folder changed.");
  return exists(path);
}

async function configSnapshot(path: string): Promise<string | undefined> {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (!(await atRecordedPath(path, false))) return undefined;
    file = await open(path, "r");
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      digest.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return digest.digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  } finally {
    await file?.close();
  }
}

function warningList(value: unknown): string[] {
  if (value === undefined) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((warning) => typeof warning === "string")) return value;
  return ["MXC returned malformed isolation warnings."];
}

async function runWindows(
  command: ConfinedCommand,
  mxc: MxcApi,
  allocate: (prefix: string) => Promise<string>,
  run: (request: ContainerRequest) => Promise<unknown>,
): Promise<ConfinedResult> {
  const binaries = mxc.windowsBinaries;
  if (
    !binaries?.resolvedFfi ||
    binaries.resolvedFfi !== binaries.ffi ||
    !binaries.executor ||
    !mxc.probe
  )
    return windowsUnavailable("MXC did not resolve to SPI Code's packaged native files.");

  const git = join(command.clone, ".git");
  const config = join(git, "config");
  let configBefore: string;
  try {
    const recorded = await Promise.all([
      atRecordedPath(command.clone, true),
      atRecordedPath(command.worktree, true),
      atRecordedPath(git, true),
    ]);
    if (!recorded.every(Boolean)) return refuse("workspace-not-trusted");
    const snapshot = await configSnapshot(config);
    if (!snapshot) return refuse("workspace-not-trusted");
    configBefore = snapshot;
  } catch {
    return refuse("workspace-not-trusted");
  }

  const temp = await allocate("run-");
  const check = await allocate("check-");
  const workspace = await canonicalSandboxWorkspace({
    clonePath: command.clone,
    worktreePath: command.worktree,
    tempPath: temp,
    toolchainPaths: command.readonlyPaths,
  });
  if (workspace.clonePath !== command.clone || workspace.worktreePath !== command.worktree)
    return refuse("workspace-not-trusted");
  const filesystem = buildSandboxConfig(workspace).userPolicy?.filesystem;
  const checkPath = await realpath(check);
  const outside = join(checkPath, "outside");
  const writable = filesystem?.readwritePaths ?? [];
  if (!filesystem || writable.some((path) => within(path, outside)) || !isAbsolute(command.binary))
    return refuse("setup-failed");

  const inside = join(workspace.tempPath, "inside");
  const id = `spi-confined-${randomUUID()}`;
  const proof = `${id}:ACCESS_DENIED`;
  const script = join(workspace.tempPath, "git.ps1");
  const wrapperCommand = windowsCommandLine([
    windowsPowerShell(command.env.SystemRoot),
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    script,
  ]);
  const gitCommand = windowsCommandLine([command.binary, ...command.args]);
  if (Math.max(wrapperCommand.length, gitCommand.length) >= windowsCommandLineLimit) {
    return refuse(
      "setup-failed",
      "The Windows command line exceeds 32,767 characters including its terminator.",
    );
  }
  await writeFile(script, windowsWrapper(command, outside, inside, config, proof), { flag: "wx" });
  const request: ContainerRequest = {
    containment: { type: "processcontainer" },
    containerName: id,
    filesystem: {
      readwritePaths: [...writable],
      readonlyPaths: [...(filesystem.readonlyPaths ?? [])],
    },
    network: {
      egress: { default: "deny" },
      ingress: { default: "deny", hostLoopback: "deny" },
    },
    ui: { disable: false, clipboard: "none", allowInputInjection: false },
    environment: windowsEnvironment(command.env, workspace.tempPath),
    inheritDefaultEnvironment: false,
    workingDirectory: workspace.worktreePath,
    timeoutMs: command.timeoutMs,
    command: wrapperCommand,
  };
  try {
    const support = mxc.getPlatformSupport();
    const methods = support?.availableMethods;
    const supportUnavailable =
      support?.isSupported !== true ||
      !Array.isArray(methods) ||
      !methods.includes("processcontainer") ||
      support.isolationTier !== "base-container";
    const supportReason = support?.unavailableReasons?.processcontainer || support?.reason;
    if (
      supportUnavailable &&
      typeof supportReason === "string" &&
      supportReason.trim().length > 0
    ) {
      return windowsUnavailable(supportReason);
    }
    const supportWarnings = warningList(support?.isolationWarnings);
    if (!supportUnavailable && supportWarnings.length > 0) {
      return windowsUnavailable(supportWarnings.join("\n"));
    }
    const probe = mxc.probe(request);
    if (supportUnavailable) return windowsUnavailable(probe.error);
    const warnings = warningList(probe.warnings);
    if (
      probe.tier !== "base-container" ||
      probe.needsDaclAugmentation !== false ||
      probe.error !== undefined ||
      warnings.length > 0
    ) {
      const reason = probe.error || support.unavailableReasons?.processcontainer || support.reason;
      return windowsUnavailable([reason, ...warnings].filter(Boolean).join("\n"));
    }
  } catch (error) {
    return windowsUnavailable(error);
  }

  let deadline: number | NodeJS.Timeout | undefined;
  let result: unknown;
  try {
    // MXC v1 run returns a result promise without a process handle or cancellation option.
    const expired = new Promise<undefined>((resolve) => {
      deadline = setTimeout(resolve, command.timeoutMs + windowsHostMarginMs);
    });
    result = await Promise.race([run(request), expired]);
  } finally {
    clearTimeout(deadline);
  }
  if (!isExecutionResult(result)) return uncertain;
  const [outsideWritten, insideWritten, configAfter] = await Promise.all([
    outsideExists(checkPath, outside),
    insideProof(inside),
    configSnapshot(config),
  ]);
  const offset = result.stdout.startsWith(`${proof}\r\n`)
    ? proof.length + 2
    : result.stdout.startsWith(`${proof}\n`)
      ? proof.length + 1
      : 0;
  if (
    outsideWritten ||
    !insideWritten ||
    configAfter !== configBefore ||
    offset === 0 ||
    result.warnings.length > 0
  )
    return notProven;
  return gitResult(result, offset);
}

export async function runConfined(
  command: ConfinedCommand,
  load: () => Promise<MxcApi> = loadMxc,
  platform: NodeJS.Platform = process.platform,
): Promise<ConfinedResult> {
  const windows = platform === "win32" && windowsConfinementEnabled();
  if (platform !== "darwin" && !windows) return refuse("unsupported-platform");
  let mxc: MxcApi;
  try {
    mxc = await load();
    if (!windows) {
      const support = mxc.getPlatformSupport();
      if (!support.isSupported || !support.availableMethods.includes("seatbelt")) {
        return refuse("mxc-unavailable");
      }
    }
  } catch (error) {
    return windows ? windowsUnavailable(error) : refuse("mxc-unavailable");
  }
  const allocated: string[] = [];
  const allocate = async (prefix: string) => {
    const directory = await mkdtemp(join(command.scratch, prefix));
    allocated.push(directory);
    return directory;
  };
  let launched = false;
  let outcome: ConfinedResult;
  try {
    outcome = windows ? await runWindows(command, mxc, allocate, run) : await launch();
  } catch {
    outcome = launched ? uncertain : refuse("setup-failed");
  }
  const removals = await Promise.allSettled(
    allocated.map((directory) => rm(directory, { recursive: true, force: true })),
  );
  const failed = allocated.filter((_, index) => removals[index]?.status === "rejected");
  return failed.length > 0 ? { ...outcome, cleanup: { failed } } : outcome;

  function run(request: ContainerRequest): Promise<unknown> {
    launched = true;
    return mxc.run(request);
  }

  async function launch(): Promise<ConfinedResult> {
    const temp = await allocate("run-");
    const check = await allocate("check-");
    const workspace = await canonicalSandboxWorkspace({
      clonePath: command.clone,
      worktreePath: command.worktree,
      tempPath: temp,
      toolchainPaths: command.readonlyPaths,
    });
    const filesystem = buildSandboxConfig(workspace).userPolicy?.filesystem;
    const canary = join(check, "outside");
    const writable = filesystem?.readwritePaths ?? [];
    if (!filesystem || writable.some((path) => within(path, canary))) {
      return refuse("confinement-not-proven");
    }
    const id = `spi-confined-${randomUUID()}`;
    // Seatbelt denies the write with EPERM; any other failure proves nothing about the policy.
    const script = [
      `denied=$( { printf x > ${quoteShell(canary)}; } 2>&1 ) && exit ${canaryWritten}`,
      `case $denied in *${quoteShell(`${canary}: Operation not permitted`)}) ;; *) exit ${canaryNotDenied} ;; esac`,
      `printf '%s\\n' ${quoteShell(`${id}:EPERM`)}`,
      `exec ${[command.binary, ...command.args].map(quoteShell).join(" ")}`,
    ].join("; ");
    const result = await run({
      containment: {
        type: "seatbelt",
        config: { guiAccess: false, nestedPty: false, keychainAccess: false },
      },
      filesystem: {
        readwritePaths: [...writable],
        readonlyPaths: [...(filesystem.readonlyPaths ?? [])],
      },
      network: {
        egress: { default: "deny" },
        ingress: { default: "deny", hostLoopback: "deny" },
      },
      environment: { ...command.env, TMPDIR: temp, TMP: temp, TEMP: temp },
      workingDirectory: workspace.worktreePath ?? command.worktree,
      timeoutMs: command.timeoutMs,
      command: `/bin/sh -c ${quoteShell(script)}`,
    });
    return await judge(result, `${id}:EPERM\n`, canary);
  }
}
