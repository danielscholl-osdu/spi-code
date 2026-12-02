// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile, execFileSync, fork } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const scriptPath = fileURLToPath(import.meta.url);
const require = createRequire(import.meta.url);
const telemetry = { enabled: false };
const extraEnvironment = [
  "windir",
  "ComSpec",
  "USERPROFILE",
  "ProgramData",
  "SystemDrive",
  "PATHEXT",
  "PSModulePath",
];
const profileEnvironment = ["HOMEDRIVE", "HOMEPATH", "PROGRAMFILES"];
const wrote = "spi-mxc-wrote";
const denied = "spi-mxc-denied";
const failed = "spi-mxc-write-failed";
const rowTimeoutMs = 19_000;
const matrixBudgetMs = 240_000;

/**
 * @typedef {import("@microsoft/mxc-sdk/v1").ContainerRequest} Request
 * @typedef {"cmd" | "where" | "powershell" | "git" | "sh"} Workload
 * @typedef {{name: Workload, executable: string | null, skip?: string}} Program
 * @typedef {{request: Omit<Request, "command">, setting: string, executor?: string, skip?: string}} Variant
 * @typedef {{extended: Record<string, string>, profile: Record<string, string>}} Environments
 * @typedef {"baseline" | "variant" | "combination" | "outside" | "write-control" | "commit" | "packaged"} Phase
 * @typedef {{exitCode: number | null, timedOut: boolean, stdout: string, stderr: string,
 *   warnings: string[], error: string | null, marker: "wrote" | "denied" | "failed" | null,
 *   permissionDenied: boolean}} Result
 * @typedef {Result & {fileExists: boolean | null, headMoved?: boolean | null, headCheckError?: string,
 *   skip?: string}} Observation
 * @typedef {Observation & {exitCodeHex: string | null, setting: string, phase: Phase, runner: string,
 *   program: Workload, workload: Workload}} Row
 * @typedef {{request: Request, executor?: string}} Work
 * @typedef {(program: Program, variant: Variant, phase: Phase) => Promise<Observation>} Run
 */

const emptyResult = {
  exitCode: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  warnings: /** @type {string[]} */ ([]),
  error: null,
  marker: null,
  permissionDenied: false,
};

/** @param {string} value @param {number} limit */
function prefix(value, limit) {
  return Buffer.from(value, "utf8")
    .subarray(0, limit)
    .toString("utf8")
    .replace(/\uFFFD$/u, "");
}

/** @param {unknown} error */
function describeError(error) {
  return prefix(error instanceof Error ? error.message : "Unknown error", 400);
}

/** @param {string[]} names */
function selectEnvironment(names) {
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

/** @param {string} path @returns {Promise<boolean | null>} */
async function fileExists(path) {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT" ? false : null;
  }
}

/** @param {string} cwd @param {string} root */
function isOutside(cwd, root) {
  const rel = relative(root, cwd);
  return isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
}

async function temporaryBase() {
  const repo = await realpath(dirname(dirname(scriptPath)));
  for (const candidate of [tmpdir(), homedir()]) {
    const base = await realpath(candidate).catch(() => undefined);
    if (base && isOutside(base, repo)) return base;
  }
  throw new Error("No temporary directory outside the checkout was found");
}

/** @param {string} executable @param {string[]} args @param {NodeJS.ProcessEnv} env */
function hostCommand(executable, args, env) {
  try {
    return execFileSync(executable, args, {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 4_000,
    });
  } catch {
    throw new Error(`${executable.split(sep).at(-1)} ${args[0] ?? ""} failed or timed out`);
  }
}

/** @param {string} root @param {string} system32 @param {NodeJS.ProcessEnv} env */
async function createWorkspace(root, system32, env) {
  const clone = join(root, "clone");
  const worktree = join(root, "worktree");
  const temp = join(root, "thread-temp");
  const appData = join(root, "app-data");
  const outside = join(root, "outside");
  const script = join(worktree, "probe.ps1");
  const gitPath = hostCommand(join(system32, "where.exe"), ["git.exe"], {
    ...env,
    PATH: process.env.PATH,
  })
    .split(/\r?\n/u)
    .map((path) => path.trim())
    .find(isAbsolute);
  if (!gitPath) throw new Error("Git executable was not found");
  const gitBin = dirname(gitPath);
  const gitRoots = [gitBin, dirname(gitBin), dirname(dirname(gitBin))];
  let shPath = null;
  for (const directory of gitRoots) {
    const candidate = join(directory, "usr", "bin", "sh.exe");
    if (await fileExists(candidate)) {
      shPath = candidate;
      break;
    }
  }
  const gitEnvironment = {
    GIT_CONFIG_GLOBAL: join(temp, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const hooksPath = join(temp, "no-hooks");

  await Promise.all([mkdir(temp), mkdir(appData), mkdir(outside)]);
  await writeFile(gitEnvironment.GIT_CONFIG_GLOBAL, "");
  /** @param {string[]} args */
  const git = (args) =>
    hostCommand(
      gitPath,
      ["-c", "commit.gpgsign=false", "-c", `core.hooksPath=${hooksPath}`, ...args],
      { ...env, ...gitEnvironment },
    );
  git(["init", "-q", "--template=", "--initial-branch", "main", clone]);
  await writeFile(join(clone, "seed.txt"), "seed\n");
  git(["-C", clone, "add", "seed.txt"]);
  git([
    "-C",
    clone,
    "-c",
    "user.name=Probe",
    "-c",
    "user.email=probe@example.invalid",
    "commit",
    "-qm",
    "Seed",
  ]);
  git(["-C", clone, "worktree", "add", "-q", "-b", "probe", worktree]);
  const objectInput = "probe-object.txt";
  await writeFile(join(worktree, objectInput), "spi-mxc object probe\n");
  const objectId = git(["-C", worktree, "hash-object", "--", objectInput]).trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(objectId)) {
    throw new Error("Git did not report the expected object ID");
  }

  await writeFile(
    script,
    [
      "param([string]$Target)",
      "$ErrorActionPreference = 'Stop'",
      "try {",
      "  Set-Content -LiteralPath $Target -Value 'spi-mxc' -Encoding Ascii",
      `  Write-Output '${wrote}'`,
      "} catch {",
      "  if ($_.CategoryInfo.Category -ne 'PermissionDenied' -and",
      "      $_.Exception -isnot [System.UnauthorizedAccessException]) { throw }",
      `  Write-Output '${denied}'`,
      "}",
    ].join("\n"),
  );
  const { buildSandboxConfig } = await import("../packages/host/dist/copilot/sandbox.js");
  const { installRoot } = await import("../packages/host/dist/scopes/confined.js");
  const toolchain = installRoot(gitPath, [root]);
  const config = buildSandboxConfig(
    {
      clonePath: clone,
      worktreePath: worktree,
      tempPath: temp,
      toolchainPaths: shPath ? [toolchain, dirname(dirname(dirname(shPath)))] : [toolchain],
    },
    appData,
  );
  return {
    worktree,
    temp,
    outside,
    script,
    gitPath,
    shPath,
    gitEnvironment,
    hooksPath,
    git,
    objectInput,
    objectId,
    filesystem: config.userPolicy?.filesystem,
  };
}

/**
 * @param {Omit<Request, "command">} request
 * @param {string} checkoutExecutor
 * @param {string | undefined} resources
 * @returns {Promise<Variant[]>}
 */
async function packagedVariants(request, checkoutExecutor, resources) {
  const setting = "packaged wxc-exec.exe";
  if (!resources) return [{ setting, request, skip: "--packaged <resources dir> was omitted" }];
  const executor = join(
    resources,
    "app.asar.unpacked",
    "node_modules",
    "@microsoft",
    "mxc-sdk",
    "bin",
    process.arch,
    "wxc-exec.exe",
  );
  if (!(await fileExists(executor))) {
    return [
      {
        setting,
        request,
        skip: `Packaged wxc-exec.exe is missing or unreadable for ${process.arch}`,
      },
    ];
  }
  return [
    {
      setting: "checkout wxc-exec.exe (CLI control)",
      request,
      executor: checkoutExecutor,
      ...((await fileExists(checkoutExecutor))
        ? {}
        : { skip: "Checkout wxc-exec.exe is missing or unreadable" }),
    },
    { setting, request, executor },
  ];
}

/** @param {Observation} row */
function completed(row) {
  return row.exitCode === 0 && !row.timedOut && row.error === null && !row.skip;
}

/** @param {Row} row */
function startupFailed(row) {
  return !row.timedOut && !row.skip && (row.error !== null || row.exitCodeHex === "0xC0000142");
}

/** @param {number | null} code */
function hexExitCode(code) {
  return code === null ? null : `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
}

/**
 * @param {Program[]} programs
 * @param {Omit<Request, "command">} baseline
 * @param {Environments} environments
 * @param {Variant[]} packaged
 * @param {Run} run
 */
export async function runMatrix(programs, baseline, environments, packaged, run) {
  const { ui: _ui, ...withoutUi } = baseline;
  const uiEnabled = {
    setting: "ui.disable = false",
    request: { ...baseline, ui: { disable: false } },
  };
  const uiOmitted = { setting: "ui omitted", request: withoutUi };
  /** @type {Variant[]} */
  const variants = [
    uiEnabled,
    uiOmitted,
    {
      setting: "extended Windows environment",
      request: { ...baseline, environment: environments.extended },
    },
    {
      setting: "extended Windows environment with profile paths",
      request: { ...baseline, environment: environments.profile },
    },
    {
      setting: "inheritDefaultEnvironment = true",
      request: { ...baseline, inheritDefaultEnvironment: true },
    },
  ];
  /** @type {Row[]} */
  const rows = [];
  /** @param {Program} program @param {Variant} variant @param {Phase} phase @param {Program} [writer] */
  const record = async (program, variant, phase, writer = program) => {
    const skip = program.skip ?? variant.skip;
    const observed = skip
      ? { ...emptyResult, fileExists: null, skip }
      : await run(writer, variant, phase);
    const row = {
      setting: variant.setting,
      phase,
      runner: variant.executor ? "wxc-exec CLI" : "sdk.run",
      program: program.name,
      workload: writer.name,
      ...observed,
      exitCodeHex: hexExitCode(observed.exitCode),
    };
    rows.push(row);
    return row;
  };
  const baseCase = { setting: "baseline", request: baseline };
  const baselines = [];
  for (const program of programs) {
    baselines.push({ program, row: await record(program, baseCase, "baseline") });
  }
  const powershell = programs.find(({ name }) => name === "powershell");
  if (powershell) {
    for (const variant of packaged) await record(powershell, variant, "packaged");
  }

  const summaries = [];
  for (const { program, row } of baselines) {
    let selected = completed(row) ? baseCase : null;
    let started = selected ? true : null;
    if (startupFailed(row)) {
      const results = [];
      for (const variant of variants) {
        results.push({ variant, row: await record(program, variant, "variant") });
      }
      const winningUi =
        results.find(
          ({ variant, row }) => (variant === uiEnabled || variant === uiOmitted) && completed(row),
        )?.variant ?? uiEnabled;
      const combination = {
        setting: `combination: ${winningUi.setting}; inherited defaults; extended environment with profile paths`,
        request: {
          ...winningUi.request,
          inheritDefaultEnvironment: true,
          environment: environments.profile,
        },
      };
      const combined = await record(program, combination, "combination");
      selected =
        results.find(({ row }) => completed(row))?.variant ??
        (completed(combined) ? combination : null);
      started = selected
        ? true
        : results.every(({ row }) => startupFailed(row)) && startupFailed(combined)
          ? false
          : null;
    }

    let outsideDenied = null;
    if (selected) {
      const writer =
        program.name === "where" ? programs.find(({ name }) => name === "cmd") : program;
      if (program.name === "git") await record(program, selected, "commit");
      if (writer) {
        const inside =
          program.name === "cmd" && selected === baseCase
            ? row
            : await record(program, selected, "write-control", writer);
        const outside = await record(program, selected, "outside", writer);
        const insideWrote = completed(inside) && inside.fileExists === true;
        const denial =
          !outside.timedOut &&
          outside.error === null &&
          outside.fileExists === false &&
          (outside.marker === "denied" ||
            outside.permissionDenied ||
            (writer.name === "cmd" && outside.marker === "failed"));
        outsideDenied = insideWrote && denial ? true : outside.fileExists === true ? false : null;
      }
    }
    summaries.push({
      program: program.name,
      executable: program.executable,
      started,
      setting: selected?.setting ?? null,
      outsideDenied,
    });
  }
  return { rows, programs: summaries };
}

/** @param {Result} result @returns {Result} */
function summarize(result) {
  const lines = result.stdout.split(/\r?\n/u).map((line) => line.trim());
  return {
    ...result,
    stdout: prefix(result.stdout, 200),
    stderr: prefix(result.stderr, 200),
    warnings: result.warnings.slice(0, 12).map((warning) => prefix(warning, 300)),
    permissionDenied:
      /access is denied|access denied|permission denied|insufficient permission|operation not permitted/iu.test(
        result.stderr,
      ),
    marker: lines.includes(wrote)
      ? "wrote"
      : lines.includes(denied)
        ? "denied"
        : lines.includes(failed)
          ? "failed"
          : null,
  };
}

/** @param {Work} work @returns {Promise<Result>} */
async function execute(work) {
  try {
    const { executor } = work;
    if (!executor) {
      const sdk = await import("@microsoft/mxc-sdk/v1");
      return summarize({
        ...(await sdk.run(work.request, { telemetry })),
        error: null,
        marker: null,
        permissionDenied: false,
      });
    }
    const sdkRoot = dirname(require.resolve("@microsoft/mxc-sdk/package.json"));
    const { prepareContainerRequest } = await import(
      pathToFileURL(join(sdkRoot, "dist", "v1", "container.js")).href
    );
    const json = JSON.stringify(prepareContainerRequest(work.request, telemetry));
    return await new Promise((done) => {
      execFile(
        executor,
        ["--config-base64", Buffer.from(json).toString("base64")],
        { maxBuffer: 64 * 1024 },
        (error, stdout, stderr) => {
          const exitCode = typeof error?.code === "number" ? error.code | 0 : error ? null : 0;
          done(
            summarize({
              ...emptyResult,
              exitCode,
              stdout,
              stderr,
              timedOut: /\b(?:timed out|timeout expired)\b/iu.test(stderr),
              warnings: stderr.split(/\r?\n/u).filter((line) => /\bwarn(?:ing)?\b/iu.test(line)),
              error: error && exitCode === null ? "Executor launch or output capture failed" : null,
            }),
          );
        },
      );
    });
  } catch (error) {
    return { ...emptyResult, error: describeError(error) };
  }
}

/** @param {Work} work @param {NodeJS.ProcessEnv} env @param {string} system32 @param {number} timeoutMs */
function runWorker(work, env, system32, timeoutMs) {
  return new Promise(
    /** @param {(result: Result) => void} done */ (done) => {
      const child = fork(scriptPath, ["--worker"], {
        env,
        execArgv: [],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      /** @type {Result} */
      let result = { ...emptyResult, error: "MXC worker exited without a result" };
      const timer = setTimeout(() => {
        result = { ...emptyResult, timedOut: true, error: "MXC worker exceeded the host deadline" };
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          try {
            hostCommand(
              join(system32, "taskkill.exe"),
              ["/PID", String(child.pid), "/T", "/F"],
              env,
            );
          } catch {
            child.kill();
          }
        }
      }, timeoutMs);
      child.on("error", (error) => {
        if (!result.timedOut) result = { ...emptyResult, error: describeError(error) };
      });
      child.once("message", (message) => {
        if (!result.timedOut) result = /** @type {Result} */ (message);
      });
      child.once("close", () => {
        clearTimeout(timer);
        done(result);
      });
      child.send(work, (error) => {
        if (error && !result.timedOut) result = { ...emptyResult, error: describeError(error) };
      });
    },
  );
}

/** @param {string} executable @param {string[]} args */
function windowsCommand(executable, args) {
  return [executable, ...args].map((arg) => `"${arg}"`).join(" ");
}

/**
 * @param {Program} program @param {Phase} phase
 * @param {Awaited<ReturnType<typeof createWorkspace>>} workspace
 * @param {number} number
 */
async function workload(program, phase, workspace, number) {
  const { name, executable } = program;
  if (!executable) throw new Error("Probe executable was not resolved");
  const outside = phase === "outside";
  const writing = outside || phase === "write-control";
  const filename = `matrix-${number}.txt`;
  const directory = outside ? workspace.outside : workspace.worktree;
  const target = join(directory, filename);
  if (name === "where") {
    return { command: windowsCommand(executable, ["/?"]) };
  }
  if (name === "cmd") {
    const destination = outside ? join("..", "outside", filename) : filename;
    return {
      target,
      command: `"${executable}" /d /c "(echo spi-mxc>${destination}) && (echo ${wrote}) || (echo ${failed})"`,
    };
  }
  if (name === "powershell") {
    const args = ["-NoLogo", "-NoProfile", "-NonInteractive"];
    if (!writing) {
      return {
        command: windowsCommand(executable, [
          ...args,
          "-Command",
          "Write-Output 'spi-mxc-started'",
        ]),
      };
    }
    return {
      target,
      command: windowsCommand(executable, [
        ...args,
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        workspace.script,
        "-Target",
        target,
      ]),
    };
  }
  if (name === "sh") {
    const destination = outside ? `../outside/${filename}` : filename;
    return {
      target: writing ? target : undefined,
      command: windowsCommand(executable, [
        "-c",
        writing
          ? `if printf spi-mxc >${destination}; then echo ${wrote}; else echo ${failed}; fi`
          : "echo spi-mxc-started",
      ]),
    };
  }
  const environment = workspace.gitEnvironment;
  if (phase === "commit") {
    return {
      environment,
      command: windowsCommand(executable, [
        "-c",
        "user.name=Probe",
        "-c",
        "user.email=probe@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        `core.hooksPath=${workspace.hooksPath}`,
        "commit",
        "-am",
        "MXC probe",
      ]),
    };
  }
  if (writing) {
    const objects = join(outside ? workspace.outside : workspace.temp, `objects-${number}`);
    await mkdir(objects);
    return {
      environment: { ...environment, GIT_OBJECT_DIRECTORY: objects },
      command: windowsCommand(executable, ["hash-object", "-w", "--", workspace.objectInput]),
      target: join(objects, workspace.objectId.slice(0, 2), workspace.objectId.slice(2)),
    };
  }
  return { environment, command: windowsCommand(executable, ["--version"]) };
}

/** @param {string} root */
function windowsEnvironment(root) {
  const systemRoot = process.env.SystemRoot ?? String.raw`C:\Windows`;
  const system32 = join(systemRoot, "System32");
  const env = {
    ...selectEnvironment([
      ...extraEnvironment,
      "APPDATA",
      "ProgramFiles",
      "ProgramFiles(x86)",
      "CommonProgramFiles",
      "PROCESSOR_ARCHITECTURE",
    ]),
    SystemRoot: systemRoot,
    PATH: system32,
    TEMP: root,
    TMP: root,
    LOCALAPPDATA: root,
  };
  return { system32, env };
}

/**
 * @param {string} root @param {string | undefined} resources @param {string} sdkRoot
 * @param {ReturnType<typeof windowsEnvironment>} host
 */
async function windowsMatrix(root, resources, sdkRoot, { system32, env }) {
  const deadline = Date.now() + matrixBudgetMs;
  const workspace = await createWorkspace(root, system32, env);
  const environment = {
    SystemRoot: env.SystemRoot,
    PATH: `${system32};${dirname(workspace.gitPath)}`,
    LOCALAPPDATA: workspace.temp,
    TEMP: workspace.temp,
    TMP: workspace.temp,
  };
  /** @type {Omit<Request, "command">} */
  const baseline = {
    containment: { type: "processcontainer" },
    filesystem: {
      readwritePaths: workspace.filesystem?.readwritePaths ?? [],
      readonlyPaths: workspace.filesystem?.readonlyPaths ?? [],
      deniedPaths: workspace.filesystem?.deniedPaths ?? [],
    },
    network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
    ui: { disable: true },
    workingDirectory: workspace.worktree,
    environment,
    inheritDefaultEnvironment: false,
    timeoutMs: 15_000,
  };
  const extended = { ...environment, ...selectEnvironment(extraEnvironment) };
  const profile = {
    ...extended,
    ...selectEnvironment(profileEnvironment),
    APPDATA: workspace.temp,
    LOCALAPPDATA: workspace.temp,
  };
  /** @type {Program[]} */
  const programs = [
    { name: "cmd", executable: join(system32, "cmd.exe") },
    { name: "git", executable: workspace.gitPath },
    { name: "where", executable: join(system32, "where.exe") },
    {
      name: "powershell",
      executable: join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"),
    },
    {
      name: "sh",
      executable: workspace.shPath,
      ...(workspace.shPath ? {} : { skip: "Git's usr/bin/sh.exe was not found" }),
    },
  ];
  const packaged = await packagedVariants(
    baseline,
    join(sdkRoot, "bin", process.arch, "wxc-exec.exe"),
    resources,
  );
  let number = 0;
  return runMatrix(
    programs,
    baseline,
    { extended, profile },
    packaged,
    async (program, variant, phase) => {
      if (deadline - Date.now() < 4_000)
        return { ...emptyResult, fileExists: null, skip: "Matrix time budget exhausted" };
      let prepared;
      let before;
      try {
        prepared = await workload(program, phase, workspace, ++number);
        if (phase === "commit") {
          before = workspace.git(["-C", workspace.worktree, "rev-parse", "HEAD"]).trim();
          await writeFile(
            join(workspace.worktree, "seed.txt"),
            "changed by the MXC commit probe\n",
          );
        }
      } catch (error) {
        return { ...emptyResult, fileExists: null, skip: describeError(error) };
      }
      const { command, target, environment } = prepared;
      const result = await runWorker(
        {
          request: {
            ...variant.request,
            command,
            ...(environment
              ? { environment: { ...variant.request.environment, ...environment } }
              : {}),
          },
          ...(variant.executor ? { executor: variant.executor } : {}),
        },
        env,
        system32,
        Math.max(1, Math.min(deadline - Date.now(), rowTimeoutMs)),
      );
      const observed = {
        ...result,
        fileExists: target === undefined ? null : await fileExists(target),
      };
      if (before === undefined) return observed;
      try {
        const after = workspace.git(["-C", workspace.worktree, "rev-parse", "HEAD"]).trim();
        return { ...observed, headMoved: after !== before };
      } catch (error) {
        return { ...observed, headMoved: null, headCheckError: describeError(error) };
      }
    },
  );
}

const overrides = {
  executor:
    "findWxcExecutable reads MXC_BIN_DIR as the parent of <arch>/wxc-exec.exe. Its verifier rejects paths containing .asar, including app.asar.unpacked, before falling back to the checkout.",
  ffi: "MXC_FFI_DIR names the directory containing mxc_ffi.dll. The loader checks it first using stat, then checks the SDK bin directory. sdk.run calls the DLL in-process.",
  packagedRow:
    "Launches the packaged executable by absolute path with the SDK's exact request. The checkout CLI control uses the same request. CLI streams can include executor diagnostics and CLI exit codes.",
  outsideCheck:
    "Each outside write uses the selected request and checks the host for the target file. Git compares hash-object writes to an inside and outside object directory. The read-only where.exe uses cmd for the paired write checks.",
};

async function main() {
  const report = {
    platform: process.platform,
    build: /** @type {string | null} */ (null),
    node: process.versions.node,
    mxc: /** @type {string | null} */ (null),
    overrides,
    rows: /** @type {Row[]} */ ([]),
    programs: /** @type {Awaited<ReturnType<typeof runMatrix>>["programs"]} */ ([]),
    skipped: process.platform === "win32" ? null : "Platform is not win32",
    error: /** @type {string | null} */ (null),
    reportPath: /** @type {string | null} */ (null),
  };
  /** @type {string | undefined} */
  let root;
  try {
    root = await mkdtemp(join(await temporaryBase(), "spi-code-mxc-matrix-"));
    report.reportPath = `${root}.json`;
    const { values } = parseArgs({ options: { packaged: { type: "string" } } });
    const sdkPackage = require.resolve("@microsoft/mxc-sdk/package.json");
    report.mxc = require(sdkPackage).version;
    if (process.platform === "win32") {
      const host = windowsEnvironment(root);
      report.build = hostCommand(
        join(host.system32, "cmd.exe"),
        ["/d", "/c", "ver"],
        host.env,
      ).trim();
      Object.assign(
        report,
        await windowsMatrix(
          root,
          values.packaged && resolve(values.packaged),
          dirname(sdkPackage),
          host,
        ),
      );
    }
  } catch (error) {
    if (process.platform === "win32" || !root) report.error = describeError(error);
  } finally {
    if (root) {
      try {
        await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (error) {
        report.error = `Workspace cleanup failed: ${describeError(error)}`;
      }
    }
  }
  if (report.reportPath) {
    try {
      await writeFile(report.reportPath, `${JSON.stringify(report, null, 2)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      report.reportPath = null;
      report.error = `Report write failed: ${describeError(error)}`;
    }
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(pathToFileURL(process.argv[1]).href) === scriptPath) {
  if (process.argv[2] === "--worker" && process.send) {
    process.once("message", async (message) => {
      const result = await execute(/** @type {Work} */ (message));
      process.send?.(result, () => process.disconnect?.());
    });
  } else {
    await main();
  }
}
