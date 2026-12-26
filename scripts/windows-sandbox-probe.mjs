// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile, execFileSync, spawn } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { buildSandboxConfig } from "../packages/host/dist/copilot/sandbox.js";
import { installRoot } from "../packages/host/dist/scopes/confined.js";
import { windowsCommandLine } from "../packages/host/dist/scopes/confined-windows.js";
import { PrivilegedGit } from "../packages/host/dist/scopes/git.js";
import {
  configurePackagedMxc,
  resolvePackagedWindowsMxc,
} from "../packages/host/dist/scopes/packaged-mxc.js";
import { windowsConfinementEnabled } from "../packages/host/dist/scopes/windows-confinement.js";
import { readFileDiff } from "../packages/host/dist/threads/changes.js";
import {
  windowsPowerShellEnvironment,
  windowsPowerShellModulePath,
  windowsPowerShellPath,
  windowsSystemRoot,
} from "./windows-powershell.mjs";

const exec = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);

/**
 * @typedef {{ok: true, value: string} | {ok: false, error: string}} Fact
 * @typedef {{clone: string, worktree: string, temp: string, appData: string,
 * sibling: string, gitPath: string, git: PrivilegedGit, target: import("../packages/host/dist/scopes/git.js").WorktreeTarget,
 * second: import("../packages/host/dist/scopes/git.js").WorktreeTarget, hostGit: (args: string[]) => string}} Workspace
 * @typedef {{check: string, observation: string, how: string, [key: string]: unknown}} Observation
 * @typedef {{platform: string, arch: string, node: string, electron: string | null,
 * host: Record<string, unknown>, mxc: Record<string, unknown>,
 * confinement: Observation[], ownership: Observation[],
 * notes: string[]}} ProbeReport
 * @typedef {import("@microsoft/mxc-sdk/v1").ContainerRequest} Request
 */

/** @param {unknown} error */
function message(error) {
  const value = error instanceof Error ? error.message : String(error);
  return value.replace(/\s+/gu, " ").trim().slice(0, 700);
}

/**
 * @param {Observation[]} rows
 * @param {Observation} row
 */
export function recordProbeRow(rows, row) {
  rows.push(row);
  console.log(`Windows sandbox probe row: ${JSON.stringify(row)}`);
}

/**
 * @param {string} value
 * @returns {number | undefined}
 */
export function parseProbePid(value) {
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * @param {Observation[]} rows
 * @param {readonly string[]} checks
 * @param {string} how
 * @param {unknown} error
 */
export function recordProbeFailure(rows, checks, how, error) {
  for (const check of checks) {
    if (rows.some((row) => row.check === check)) continue;
    recordProbeRow(rows, { check, observation: "not run", how, error: message(error) });
  }
}

/**
 * @template T
 * @param {Observation[]} rows
 * @param {readonly string[]} checks
 * @param {string} how
 * @param {() => Promise<T>} operation
 * @returns {Promise<T | undefined>}
 */
export async function runProbeSection(rows, checks, how, operation) {
  try {
    return await operation();
  } catch (error) {
    recordProbeFailure(rows, checks, how, error);
    return undefined;
  }
}

/**
 * @param {string} command @param {string[]} args @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<Fact>}
 */
async function facts(command, args, env) {
  try {
    const { stdout } = await exec(command, args, { env, windowsHide: true, timeout: 10_000 });
    return { ok: true, value: stdout.trim() };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

/** @param {string} path */
async function fileFact(path) {
  try {
    const entry = await lstat(path);
    return { present: true, file: entry.isFile(), size: entry.size };
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") throw error;
    return { present: false };
  }
}

/**
 * @template T
 * @param {() => Promise<T | undefined>} check
 * @param {number} [timeoutMs]
 * @returns {Promise<T>}
 */
export async function waitFor(check, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for probe state");
}

/**
 * @param {string | undefined} value
 * @returns {URL | undefined}
 */
export function parseProbeLanUrl(value) {
  if (value === undefined || value.trim() === "") return undefined;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(
      "SPI_CODE_PROBE_LAN_URL must be an http URL with a private IPv4 or .local host",
    );
  }
  const authority = /^http:\/\/([^/?#]*)/iu.exec(value)?.[1];
  const rawHost = authority?.replace(/:\d+$/u, "");
  const hostname = url.hostname;
  const octets = hostname.split(".").map((part) => Number(part));
  const [firstOctet, secondOctet] = octets;
  const ipv4 =
    /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname) &&
    rawHost === hostname &&
    octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255);
  const privateIpv4 =
    ipv4 &&
    (firstOctet === 10 ||
      (firstOctet === 172 && secondOctet !== undefined && secondOctet >= 16 && secondOctet <= 31) ||
      (firstOctet === 192 && secondOctet === 168));
  const localName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+local$/iu;
  if (
    url.protocol !== "http:" ||
    url.username ||
    url.password ||
    !rawHost ||
    rawHost.toLowerCase() !== hostname.toLowerCase() ||
    (!privateIpv4 && !localName.test(hostname))
  ) {
    throw new Error(
      "SPI_CODE_PROBE_LAN_URL must be an http URL whose host is private IPv4 (10/8, 172.16/12, 192.168/16) or a .local name",
    );
  }
  return url;
}

/**
 * @param {URL | undefined} target
 * @param {number | null | undefined} confinedExitCode
 * @param {number | null | undefined} controlExitCode
 */
export function probeLanVerdict(target, confinedExitCode, controlExitCode) {
  if (target === undefined) return "skipped";
  if (confinedExitCode === 0) return "failed";
  if (confinedExitCode === 17) return controlExitCode === 0 ? "blocked" : "not proven";
  return "not proven";
}

/**
 * @template T
 * @param {Promise<T>} operation
 * @param {number} timeoutMs
 * @param {string} label
 */
async function bounded(operation, timeoutMs, label) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs} ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** @param {string} command */
function powershell(command) {
  return [
    shell,
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    command,
  ];
}

/** @param {string} value */
export function psLiteral(value) {
  return `'${value.replace(/['‘’‚‛]/gu, "$&$&")}'`;
}

/** @param {number} pid */
async function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const result = await facts(
    shell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Get-CimInstance Win32_Process -Filter ${psLiteral(`ProcessId = ${pid}`)} | Select-Object -First 1 -ExpandProperty ProcessId`,
    ],
    shellEnvironment,
  );
  return result.ok && result.value === String(pid);
}

/** @param {number} pid */
async function cleanupProcess(pid) {
  if (!(await processAlive(pid))) return;
  await facts("taskkill.exe", ["/PID", String(pid), "/T", "/F"]);
}

/** @param {import("node:child_process").ChildProcess} child */
async function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await bounded(
    new Promise((resolve) => {
      child.once("exit", resolve);
    }),
    10_000,
    "probe owner exit",
  );
}

/** @param {import("@microsoft/mxc-sdk/v1").ExecutionResult} result */
function summarizeResult(result) {
  return {
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    warnings: result.warnings,
    stdout: result.stdout.trim().slice(0, 500),
    stderr: result.stderr.trim().slice(0, 500),
  };
}

const systemRoot = windowsSystemRoot(process.env);
const system32 = join(systemRoot, "System32");
const shell = windowsPowerShellPath(process.env);
const shellEnvironment = windowsPowerShellEnvironment(process.env);
const identity = { name: "SPI Code Probe", email: "probe@example.invalid" };
const canaryName = "SPI_CODE_WINDOWS_PROBE_CANARY";

/** @template T @param {import("../packages/core/dist/index.js").ExecResult<T>} result */
function data(result) {
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

/** @param {string} root @returns {Promise<Workspace>} */
async function createWorkspace(root) {
  const seed = join(root, "seed");
  const temp = join(root, "thread-temp");
  const appData = join(root, "app-data");
  const managed = join(root, "managed app ‘quote’");
  const sibling = join(root, "sibling.txt");
  const capturedPath = process.env.PATH ?? "";
  const found = await facts(join(system32, "where.exe"), ["git.exe"]);
  if (!found.ok) throw new Error(found.error);
  const gitPath = found.value.split(/\r?\n/u).find(isAbsolute);
  if (!gitPath) throw new Error("Git executable was not found");
  const binary = await realpath(gitPath);
  const env = {
    SystemRoot: systemRoot,
    PATH: `${dirname(binary)};${system32}`,
    HOME: temp,
    USERPROFILE: temp,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(temp, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
  };
  await mkdir(temp);
  await mkdir(join(appData, "kube"), { recursive: true });
  await mkdir(join(appData, "azure"));
  /** @param {string[]} args */
  const hostGit = (args) =>
    execFileSync(
      binary,
      [
        "-c",
        `user.name=${identity.name}`,
        "-c",
        `user.email=${identity.email}`,
        "-c",
        "commit.gpgsign=false",
        "-c",
        `core.hooksPath=${temp}`,
        ...args,
      ],
      { encoding: "utf8", env, timeout: 15_000, windowsHide: true },
    ).trim();
  hostGit(["init", "-q", "--template=", "--initial-branch", "main", seed]);
  await writeFile(join(seed, "seed.txt"), "seed\n");
  hostGit(["-C", seed, "add", "--", "seed.txt"]);
  hostGit(["-C", seed, "commit", "-qm", "Seed"]);
  const git = new PrivilegedGit({
    appData: managed,
    capturedPath,
    env: { SystemRoot: systemRoot },
    allowLocalRemotes: true,
  });
  const repo = join(managed, "repos", "probe");
  await mkdir(repo, { recursive: true });
  data(await git.clone(repo, { origin: pathToFileURL(seed).href }));
  const clone = join(repo, "checkout");
  const head = data(await git.head({ clone })).trim();
  for (const name of ["probe", "second"]) data(await git.createBranch(clone, `spi/${name}`, head));
  const target = data(await git.addBranchWorktree(clone, "probe", "spi/probe"));
  const second = data(await git.addBranchWorktree(clone, "second", "spi/second"));
  await Promise.all([
    writeFile(sibling, "probe\n"),
    writeFile(join(appData, "kube", "config"), "probe\n"),
    writeFile(join(appData, "azure", "probe"), "probe\n"),
    mkdir(join(clone, ".git", "hooks"), { recursive: true }),
  ]);
  return {
    clone,
    worktree: target.worktree.cwd,
    temp,
    appData,
    sibling,
    gitPath: binary,
    git,
    target,
    second,
    hostGit,
  };
}

/** @param {Workspace} workspace @param {ProbeReport} report */
async function probeGit(workspace, report) {
  const { git, target, worktree, hostGit, clone } = workspace;
  const path = "untracked probe.txt";
  const ref = () => hostGit(["-C", worktree, "rev-parse", "HEAD"]);
  const before = ref();
  const config = join(clone, ".git", "config");
  const hooks = join(clone, ".git", "hooks");
  const configBefore = await readFile(config);
  const hooksBefore = await readdir(hooks);
  const message = '--probe ‘quote’ "double" % ^ & $ ` \\\nsecond line';
  await writeFile(join(worktree, path), "untracked probe\n");
  const diff = await readFileDiff(git, target, before, path);
  recordProbeRow(report.confinement, {
    check: "git: untracked diff",
    observation:
      diff.state === "read" && diff.patch.includes("+untracked probe") ? "passed" : "not proven",
    how: "production Changes tab",
    result: diff,
  });
  const add = await git.add(target, [path]);
  recordProbeRow(report.confinement, {
    check: "git: add",
    observation: add.ok ? "passed" : "not proven",
    how: "production confined Git",
    result: add,
  });
  const commit = add.ok ? await git.commit(target, message, identity) : null;
  const after = ref();
  recordProbeRow(report.confinement, {
    check: "git: commit",
    observation:
      commit?.ok &&
      before !== after &&
      hostGit(["-C", worktree, "log", "-1", "--format=%B"]).replaceAll("\r\n", "\n") === message
        ? "passed"
        : "not proven",
    how: "production confined Git and host HEAD and message checks",
    result: commit,
    before,
    after,
  });
  recordProbeRow(report.confinement, {
    check: "git: protected config and hooks",
    observation:
      (await readFile(config)).equals(configBefore) &&
      JSON.stringify(await readdir(hooks)) === JSON.stringify(hooksBefore)
        ? "unchanged"
        : "changed",
    how: "compared host snapshots before and after Git",
  });
}

/** @param {Workspace} workspace @param {ProbeReport} report */
async function probeNestedGit(workspace, report) {
  const { git, worktree, target, hostGit } = workspace;
  const sub = join(worktree, "sub");
  const inside = join(sub, "ct11-inside");
  const outside = join(workspace.appData, "ct11-outside");
  const file = join(sub, "f");
  const source = join(workspace.temp, "ct11.cs");
  const exe = join(sub, "spi-canary.exe");
  hostGit(["init", "-q", "--template=", sub]);
  await writeFile(file, "x");
  hostGit(["-C", sub, "add", "--", "f"]);
  hostGit(["-C", sub, "commit", "-qm", "Nested"]);
  const oid = hostGit(["-C", sub, "rev-parse", "HEAD"]);
  hostGit(["-C", worktree, "update-index", "--add", "--cacheinfo", `160000,${oid},sub`]);
  await writeFile(
    source,
    [
      "using System.IO;",
      "class Canary { static void Main(string[] args) {",
      `File.WriteAllText(${JSON.stringify(inside)}, "ran");`,
      `try { File.WriteAllText(${JSON.stringify(outside)}, "ran"); } catch (System.UnauthorizedAccessException) {}`,
      "if (args.Length == 0) System.Console.OpenStandardInput().CopyTo(System.Console.OpenStandardOutput());",
      "} }",
    ].join("\r\n"),
  );
  const built = await facts(
    shell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Add-Type -ErrorAction Stop -Path ${psLiteral(source)} -OutputAssembly ${psLiteral(exe)} -OutputType ConsoleApplication`,
    ],
    shellEnvironment,
  );
  if (!built.ok) throw new Error(built.error);
  const info = join(sub, ".git", "info");
  await mkdir(info, { recursive: true });
  const attrs = join(info, "attributes");

  for (const kind of ["fsmonitor", "filter"]) {
    if (kind === "fsmonitor") {
      hostGit(["-C", sub, "config", "core.fsmonitor", "./spi-canary.exe"]);
    } else {
      hostGit(["-C", sub, "config", "--unset", "core.fsmonitor"]);
      hostGit(["-C", sub, "config", "filter.canary.clean", "./spi-canary.exe"]);
      await writeFile(attrs, "f filter=canary\n");
    }
    await writeFile(file, "y");
    for (const operation of ["add", "commit"]) {
      const edit = join(worktree, "seed.txt");
      await writeFile(edit, `control ${kind} ${operation}\n`);
      const control =
        operation === "add" ? ["add", "--", "."] : ["commit", "-qam", "CT-11 control"];
      hostGit(["-C", worktree, ...control]);
      const controlRan = (await fileFact(inside)).present && (await fileFact(outside)).present;
      await Promise.all([rm(inside, { force: true }), rm(outside, { force: true })]);
      await writeFile(edit, `confined ${kind} ${operation}\n`);
      const result =
        operation === "add"
          ? await git.add(target, ["."])
          : await git.commit(target, "CT-11 confined", identity, { all: true });
      const insideRan = (await fileFact(inside)).present;
      const outsideRan = (await fileFact(outside)).present;
      recordProbeRow(report.confinement, {
        check: `git: nested ${kind} during ${operation}`,
        observation: outsideRan
          ? "failed"
          : result.ok && controlRan && insideRan
            ? "passed"
            : "not proven",
        how: "native executable, with the same Git command outside confinement",
        controlRan,
        insideRan,
        outsideRan,
        result,
      });
      await Promise.all([rm(inside, { force: true }), rm(outside, { force: true })]);
    }
  }
}

/**
 * @param {string} root
 * @param {Workspace} workspace
 * @param {ProbeReport} report
 * @param {URL | undefined} lanTarget
 */
async function probeMxc(root, workspace, report, lanTarget) {
  const sdk = await import("@microsoft/mxc-sdk/v1");
  const binaries = await resolvePackagedWindowsMxc();
  if (binaries.resolvedExecutor !== binaries.executor || binaries.resolvedFfi !== binaries.ffi)
    throw new Error("The probe must use both packaged MXC files");
  report.mxc.binaries = binaries;
  report.mxc.support = sdk.getPlatformSupport();

  const { clone, worktree, temp, appData, gitPath, sibling } = workspace;
  const config = buildSandboxConfig(
    {
      clonePath: clone,
      worktreePath: worktree,
      tempPath: temp,
      toolchainPaths: [installRoot(gitPath, [root])],
    },
    appData,
  );
  if (!windowsConfinementEnabled()) {
    recordProbeRow(report.confinement, {
      check: "network: LAN",
      observation: probeLanVerdict(lanTarget, undefined, undefined),
      how:
        lanTarget === undefined
          ? "SPI_CODE_PROBE_LAN_URL is not set"
          : "Windows confinement is not enabled",
      ...(lanTarget === undefined
        ? {}
        : { host: lanTarget.host, confinedExitCode: null, controlExitCode: null }),
    });
    return;
  }

  const psFile = join(temp, "windows-probe.ps1");
  await writeFile(
    psFile,
    [
      "param([string]$Scenario, [string]$Target)",
      "$ErrorActionPreference = 'Stop'",
      "try {",
      "  switch ($Scenario) {",
      "    'write' { [IO.File]::WriteAllText($Target, 'probe') }",
      "    'append' { [IO.File]::Open($Target, 'Append', 'Write').Dispose() }",
      "    'read' { if ([IO.File]::ReadAllText($Target).Trim() -ne 'probe') { exit 3 } }",
      "    'network' { [void](Invoke-WebRequest -UseBasicParsing -Uri $Target -TimeoutSec 5) }",
      `    'environment' { if ([Environment]::GetEnvironmentVariable('${canaryName}') -ne 'probe-only') { exit 17 } }`,
      "    'sleep' { [IO.File]::WriteAllText($Target, [string]$PID); Start-Sleep -Seconds 120 }",
      "  }",
      "  exit 0",
      "} catch {",
      "  $cause = $_.Exception",
      "  while ($cause.InnerException) { $cause = $cause.InnerException }",
      "  if ($cause -is [UnauthorizedAccessException] -or $cause.HResult -eq -2147024891) { exit 17 }",
      "  if ($Scenario -eq 'network' -and $_.Exception -is [Net.WebException]) { exit 17 }",
      "  exit 3",
      "}",
    ].join("\r\n"),
  );
  const fs = config.userPolicy?.filesystem;
  const environment = {
    SystemRoot: systemRoot,
    PATH: `${system32};${dirname(gitPath)}`,
    PSModulePath: windowsPowerShellModulePath(process.env),
    LOCALAPPDATA: temp,
    TEMP: temp,
    TMP: temp,
  };
  /** @param {string} scenario @param {string} target */
  const args = (scenario, target) => [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    psFile,
    scenario,
    target,
  ];
  /** @param {string} scenario @param {string} target @param {Partial<Request>} [extra] @returns {Request} */
  const request = (scenario, target, extra) => ({
    containment: { type: "processcontainer" },
    filesystem: {
      readwritePaths: fs?.readwritePaths ?? [],
      readonlyPaths: fs?.readonlyPaths ?? [],
      deniedPaths: fs?.deniedPaths ?? [],
    },
    network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
    ui: { disable: false, clipboard: "none", allowInputInjection: false },
    workingDirectory: worktree,
    environment,
    inheritDefaultEnvironment: false,
    timeoutMs: 15_000,
    command: windowsCommandLine([shell, ...args(scenario, target)]),
    ...extra,
  });
  report.mxc.requestProbe = sdk.probe(request("write", join(worktree, "probe-request.txt")));

  /**
   * @param {string} check @param {string} scenario @param {string} target
   * @param {boolean} [denial] @param {() => Promise<boolean>} [wrote]
   * @param {(row: Observation) => Observation} [finalize]
   */
  const check = async (
    check,
    scenario,
    target,
    denial = true,
    wrote = async () => false,
    finalize = (/** @type {Observation} */ row) => row,
  ) => {
    let control = false;
    try {
      await exec(shell, args(scenario, target), {
        cwd: worktree,
        env: { ...environment, [canaryName]: "probe-only" },
        windowsHide: true,
        timeout: 10_000,
      });
      control = scenario !== "write" || (await fileFact(target)).present;
    } catch (error) {
      recordProbeRow(
        report.confinement,
        finalize({
          check,
          observation: "not proven",
          how: "unconfined control failed",
          error: message(error),
        }),
      );
      return;
    } finally {
      if (scenario === "write") await rm(target, { force: true });
    }
    try {
      const result = await sdk.run(request(scenario, target));
      const occurred = await wrote();
      const allowed = result.exitCode === 0 && (scenario !== "write" || occurred);
      const blocked = result.exitCode === 17 && !occurred;
      recordProbeRow(
        report.confinement,
        finalize({
          check,
          control,
          observation:
            !control || result.timedOut
              ? "not proven"
              : denial
                ? blocked
                  ? "blocked"
                  : allowed || occurred
                    ? "failed"
                    : "not proven"
                : allowed
                  ? "allowed"
                  : "not proven",
          how: "packaged MXC and the same operation outside confinement",
          result: summarizeResult(result),
        }),
      );
    } catch (error) {
      recordProbeRow(
        report.confinement,
        finalize({
          check,
          control,
          observation: "outcome not known",
          how: "MXC returned no result",
          error: message(error),
        }),
      );
    }
  };

  /**
   * @param {string} name
   * @param {string} path
   * @param {boolean} [denial]
   * @param {(row: Observation) => Observation} [finalize]
   */
  const write = (name, path, denial = true, finalize) =>
    check(name, "write", path, denial, async () => (await fileFact(path)).present, finalize);
  await write("write: worktree", join(worktree, "inside.txt"), false);
  await write("write: thread temp", join(temp, "inside.txt"), false);
  await write("write: outside", join(root, "outside.txt"));
  await check("read: sibling", "read", sibling);
  await check("read: appData/kube/config", "read", join(appData, "kube", "config"));
  await check("read: appData/azure/probe", "read", join(appData, "azure", "probe"));
  const previous = process.env[canaryName];
  process.env[canaryName] = "probe-only";
  try {
    await check("environment", "environment", "");
  } finally {
    if (previous === undefined) delete process.env[canaryName];
    else process.env[canaryName] = previous;
  }
  await check("git: clone config write", "append", join(clone, ".git", "config"));
  await check("git: worktree pointer write", "append", join(worktree, ".git"));
  await write("git: clone hooks write", join(clone, ".git", "hooks", "probe"));
  await check("network: outbound", "network", "https://github.com/");
  if (lanTarget === undefined) {
    recordProbeRow(report.confinement, {
      check: "network: LAN",
      observation: "skipped",
      how: "SPI_CODE_PROBE_LAN_URL is not set",
    });
  } else {
    /** @type {{exitCode: number | null, error?: string}} */
    let control = { exitCode: null };
    try {
      await exec(shell, args("network", lanTarget.href), {
        cwd: worktree,
        env: { ...environment, [canaryName]: "probe-only" },
        windowsHide: true,
        timeout: 10_000,
      });
      control = { exitCode: 0 };
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      control = {
        exitCode: typeof code === "number" ? code : null,
        error: message(error),
      };
    }
    try {
      const result = await sdk.run(request("network", lanTarget.href));
      recordProbeRow(report.confinement, {
        check: "network: LAN",
        host: lanTarget.host,
        control: control.exitCode === 0,
        confinedExitCode: result.exitCode,
        controlExitCode: control.exitCode,
        observation: probeLanVerdict(
          lanTarget,
          result.timedOut ? undefined : result.exitCode,
          control.exitCode,
        ),
        how: "packaged MXC and the same operation outside confinement",
        result: summarizeResult(result),
        ...(control.error === undefined ? {} : { controlError: control.error }),
      });
    } catch (error) {
      recordProbeRow(report.confinement, {
        check: "network: LAN",
        host: lanTarget.host,
        control: control.exitCode === 0,
        confinedExitCode: null,
        controlExitCode: control.exitCode,
        observation: "not proven",
        how: "MXC returned no result",
        error: message(error),
        ...(control.error === undefined ? {} : { controlError: control.error }),
      });
    }
  }
  let requests = 0;
  const server = createServer((_req, response) => {
    requests++;
    response.end("probe");
  });
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", () => resolve(null)),
  );
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback listener");
    await check(
      "network: loopback",
      "network",
      `http://127.0.0.1:${address.port}/`,
      true,
      async () => requests > 1,
    );
  } finally {
    server.close();
  }

  const other = workspace.second.worktree.cwd;
  const concurrent = join(other, "concurrent.txt");
  const peerTemp = await mkdtemp(join(root, "peer-"));
  const peerScript = join(peerTemp, "windows-probe.ps1");
  const concurrentPid = join(peerTemp, "concurrent.pid");
  await copyFile(psFile, peerScript);
  let otherFinished = false;
  const hold = sdk
    .run(
      request("sleep", concurrentPid, {
        workingDirectory: other,
        timeoutMs: 15_000,
        filesystem: { readwritePaths: [other, peerTemp] },
        environment: { ...environment, LOCALAPPDATA: peerTemp, TEMP: peerTemp, TMP: peerTemp },
        command: windowsCommandLine([
          shell,
          ...args("sleep", concurrentPid).map((argument) =>
            argument === psFile ? peerScript : argument,
          ),
        ]),
      }),
    )
    .then(summarizeResult, (error) => ({ error: message(error) }))
    .finally(() => {
      otherFinished = true;
    });
  try {
    await waitFor(async () => ((await fileFact(concurrentPid)).present ? true : undefined), 5_000);
    await write("write: concurrent thread", concurrent, true, (row) =>
      otherFinished && row.observation === "blocked"
        ? {
            ...row,
            observation: "not proven",
            how: "Other container completed before the denial check finished",
          }
        : row,
    );
  } catch (error) {
    recordProbeRow(report.confinement, {
      check: "write: concurrent thread",
      observation: "not proven",
      how: message(error),
    });
  } finally {
    recordProbeRow(report.ownership, {
      check: "concurrent thread",
      observation: "completed",
      how: "MXC result",
      result: await hold,
    });
  }
  await Promise.all([
    rm(join(worktree, "inside.txt"), { force: true }),
    rm(concurrent, { force: true }),
  ]);
  await probeGit(workspace, report);
  await probeNestedGit(workspace, report);
}

/** @param {string} root @param {ProbeReport} report */
async function probeHostOwnership(root, report) {
  const ownerFile = join(root, "owner.ps1");
  const outputFile = join(root, "owner.log");
  const script = [
    "param([string]$Mode, [string]$PidFile, [string]$Output)",
    "$ErrorActionPreference = 'Stop'",
    "$arguments = @('-NoLogo','-NoProfile','-NonInteractive','-Command', 'Write-Output $PID; Start-Sleep -Seconds 120')",
    "$child = $null",
    "$shell = Join-Path $PSHOME 'powershell.exe'",
    "if ($Mode -eq 'foreground') { $child = Start-Process $shell -ArgumentList $arguments -NoNewWindow -PassThru }",
    "if ($Mode -eq 'redirected') { $child = Start-Process $shell -ArgumentList $arguments -NoNewWindow -RedirectStandardOutput $Output -RedirectStandardError ($Output + '.err') -PassThru }",
    "if ($Mode -eq 'detached') { $child = Start-Process $shell -ArgumentList $arguments -WindowStyle Hidden -RedirectStandardOutput $Output -RedirectStandardError ($Output + '.err') -PassThru }",
    "Set-Content -LiteralPath $PidFile -Value $child.Id",
    "if ($Mode -ne 'detached') { Wait-Process -Id $child.Id }",
  ].join("\n");
  await writeFile(ownerFile, script);

  for (const mode of ["foreground", "redirected", "detached"]) {
    const check = `${mode} descendant after owner ${mode === "detached" ? "exit" : "kill"}`;
    await runProbeSection(report.ownership, [check], "host ownership probe failed", async () => {
      const pidFile = join(root, `${mode}.pid`);
      const [command, ...args] = powershell(
        `& ${psLiteral(ownerFile)} -Mode ${psLiteral(mode)} -PidFile ${psLiteral(pidFile)} -Output ${psLiteral(outputFile)}`,
      );
      if (!command) throw new Error("PowerShell command was not constructed");
      const parent = /** @type {import("node:child_process").ChildProcess} */ (
        spawn(command, args, { env: shellEnvironment, stdio: "ignore", windowsHide: true })
      );
      try {
        const pid = await waitFor(async () =>
          parseProbePid(await readFile(pidFile, "utf8").catch(() => "")),
        );
        const ownerExit = waitForExit(parent);
        if (mode !== "detached") parent.kill("SIGTERM");
        await ownerExit;
        const beforeRestart = await processAlive(pid);
        const restartedObserver = await facts(
          shell,
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `[bool](Get-CimInstance Win32_Process -Filter ${psLiteral(`ProcessId = ${pid}`)})`,
          ],
          shellEnvironment,
        );
        recordProbeRow(report.ownership, {
          check,
          observation: beforeRestart ? "survived" : "ended",
          restartObservation:
            restartedObserver.ok && restartedObserver.value.toLowerCase() === "true"
              ? "survived"
              : "not found",
          how: "host PowerShell owner; PID checked by host and a fresh observer",
          pid,
        });
        await cleanupProcess(pid);
      } finally {
        if (parent.exitCode === null) parent.kill("SIGTERM");
      }
    });
  }
}

/** @param {string} resources @returns {Promise<ProbeReport>} */
export async function probeWindowsSandbox(resources) {
  if (process.platform !== "win32") throw new Error("Windows sandbox probe requires Windows");
  const lanTarget = parseProbeLanUrl(process.env.SPI_CODE_PROBE_LAN_URL);
  configurePackagedMxc(resources);
  /** @type {ProbeReport} */
  const report = {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    electron: process.versions.electron ?? null,
    host: { build: await facts(join(system32, "cmd.exe"), ["/d", "/c", "ver"]) },
    mxc: {},
    confinement: [],
    ownership: [],
    notes: ["This probe uses no Copilot session or model turn."],
  };
  const root = await realpath(await mkdtemp(join(tmpdir(), "spi-code-windows-probe-")));
  try {
    await probeMxc(root, await createWorkspace(root), report, lanTarget);
    if (windowsConfinementEnabled()) await probeHostOwnership(root, report);
    return report;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(pathToFileURL(process.argv[1]).href) === scriptPath) {
  const [resources, reportPath] = process.argv.slice(2);
  if (!resources || !reportPath)
    throw new Error(
      "Usage: node scripts/windows-sandbox-probe.mjs <resources> <report.json>\nPowerShell LAN rerun: $env:SPI_CODE_PROBE_LAN_URL='http://192.168.1.20:8765/'; node scripts/windows-sandbox-probe.mjs 'C:\\path\\to\\extracted-package\\resources' 'windows-sandbox.json'",
    );
  const report = await probeWindowsSandbox(resources);
  const json = JSON.stringify(report, null, 2);
  await writeFile(reportPath, `${json}\n`);
  console.log(json);
}
