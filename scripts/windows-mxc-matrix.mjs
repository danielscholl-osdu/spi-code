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
const wrote = "spi-mxc-wrote";
const denied = "spi-mxc-denied";
const failed = "spi-mxc-write-failed";
const rowTimeoutMs = 19_000;
const matrixBudgetMs = 240_000;

/**
 * @typedef {import("@microsoft/mxc-sdk/v1").ContainerRequest} Request
 * @typedef {{request: Omit<Request, "command">, setting: string, command: "powershell" | "cmd" | "native",
 *   executor?: string, skip?: string, control?: true}} Variant
 * @typedef {"baseline" | "variant" | "outside" | "write-control" | "minimum"} Phase
 * @typedef {{exitCode: number | null, timedOut: boolean, stdout: string, stderr: string,
 *   warnings: string[], error: string | null, marker: "wrote" | "denied" | "failed" | null}} Result
 * @typedef {Result & {fileExists: boolean | null, skip?: string}} Observation
 * @typedef {Observation & {setting: string, phase: Phase, runner: string, workload: Variant["command"]}} Row
 * @typedef {{request: Request, executor?: string}} Work
 * @typedef {(variant: Variant, phase: Phase) => Promise<Observation>} Run
 */

const emptyResult = {
  exitCode: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  warnings: /** @type {string[]} */ ([]),
  error: null,
  marker: null,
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
  const gitPath = hostCommand(join(system32, "where.exe"), ["git"], {
    ...env,
    PATH: process.env.PATH,
  })
    .split(/\r?\n/u)
    .find(Boolean);
  if (!gitPath) throw new Error("Git executable was not found");

  await Promise.all([mkdir(temp), mkdir(appData), mkdir(outside)]);
  /** @param {string[]} args */
  const git = (args) =>
    hostCommand(
      gitPath,
      ["-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(root, "no-hooks")}`, ...args],
      { ...env, GIT_CONFIG_GLOBAL: "NUL", GIT_CONFIG_NOSYSTEM: "1" },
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
  const config = buildSandboxConfig(
    {
      clonePath: clone,
      worktreePath: worktree,
      tempPath: temp,
      toolchainPaths: [dirname(dirname(gitPath))],
    },
    appData,
  );
  return { worktree, temp, outside, script, gitPath, filesystem: config.userPolicy?.filesystem };
}

/**
 * @param {Omit<Request, "command">} request
 * @param {ReturnType<typeof selectEnvironment>} extendedEnvironment
 * @param {string} temp
 * @param {string} checkoutExecutor
 * @param {string | undefined} resources
 * @returns {Promise<Variant[]>}
 */
async function variants(request, extendedEnvironment, temp, checkoutExecutor, resources) {
  const { ui: _ui, ...withoutUi } = request;
  const { filesystem: _filesystem, ...withoutPaths } = request;
  const { network: _network, ...withoutNetwork } = request;
  /** @type {Variant[]} */
  const cases = [
    { setting: "baseline", request, command: "powershell" },
    {
      setting: "ui.disable = false",
      request: { ...request, ui: { disable: false } },
      command: "powershell",
    },
    { setting: "ui omitted", request: withoutUi, command: "powershell" },
    {
      setting: "inheritDefaultEnvironment = true",
      request: { ...request, inheritDefaultEnvironment: true },
      command: "powershell",
    },
    {
      setting: "extended Windows environment",
      request: { ...request, environment: extendedEnvironment },
      command: "powershell",
    },
    { setting: "cmd.exe /d /c echo", request, command: "cmd" },
    { setting: "System32 where.exe", request, command: "native" },
    { setting: "filesystem policy paths omitted", request: withoutPaths, command: "powershell" },
    { setting: "network policy omitted", request: withoutNetwork, command: "powershell" },
    {
      setting: "working directory = thread temp",
      request: { ...request, workingDirectory: temp },
      command: "powershell",
    },
  ];
  /** @type {Variant} */
  const packaged = { setting: "packaged wxc-exec.exe", request, command: "powershell" };
  if (!resources) {
    packaged.skip = "--packaged <resources dir> was omitted";
  } else {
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
      packaged.skip = `Packaged wxc-exec.exe is missing or unreadable for ${process.arch}`;
    } else {
      cases.push({
        setting: "checkout wxc-exec.exe (CLI control)",
        request,
        command: "powershell",
        executor: checkoutExecutor,
        control: true,
        ...((await fileExists(checkoutExecutor))
          ? {}
          : { skip: "Checkout wxc-exec.exe is missing or unreadable" }),
      });
      packaged.executor = executor;
    }
  }
  return [...cases, packaged];
}

/** @param {Observation} row */
function completed(row) {
  return row.exitCode === 0 && !row.timedOut && row.error === null;
}

/** @param {Observation} row */
function wroteInside(row) {
  return completed(row) && row.marker === "wrote" && row.fileExists === true;
}

/** @param {Variant} variant @param {Observation} row */
function workloadStarted(variant, row) {
  return completed(row) && (variant.command === "native" || row.marker !== null);
}

/** @param {Variant[]} cases @param {Run} run */
export async function runMatrix(cases, run) {
  /** @type {Row[]} */
  const rows = [];
  /** @type {{variant: Variant, row: Row}[]} */
  const candidates = [];
  /** @param {Variant} variant @param {Phase} phase */
  const record = async (variant, phase) => {
    const observed = variant.skip
      ? { ...emptyResult, fileExists: null, skip: variant.skip }
      : await run(variant, phase);
    const runner = variant.executor ? "wxc-exec CLI" : "sdk.run";
    const row = { setting: variant.setting, phase, runner, workload: variant.command, ...observed };
    rows.push(row);
    return row;
  };
  for (const [index, variant] of cases.entries()) {
    const row = await record(variant, index === 0 ? "baseline" : "variant");
    if (!variant.control && workloadStarted(variant, row)) candidates.push({ variant, row });
  }

  const first = candidates[0];
  if (!first) return { rows, minimum: null };

  // A native read-only command needs a writable workload under the same request.
  let selected = first.variant;
  let outsideDenied = false;
  for (const { variant, row } of candidates) {
    /** @type {Variant} */
    const writer = variant.command === "native" ? { ...variant, command: "cmd" } : variant;
    const inside = variant.command === "native" ? await record(writer, "write-control") : row;
    const outside = await record(writer, "outside");
    if (
      wroteInside(inside) &&
      completed(outside) &&
      outside.fileExists === false &&
      (outside.marker === "denied" || (writer.command === "cmd" && outside.marker === "failed"))
    ) {
      selected = variant;
      outsideDenied = true;
      break;
    }
  }
  const repeat = await record(selected, "minimum");
  return {
    rows,
    minimum: {
      setting: selected.setting,
      outsideDenied,
      repeated: workloadStarted(selected, repeat),
    },
  };
}

/** @param {Result} result @returns {Result} */
function summarize(result) {
  const lines = result.stdout.split(/\r?\n/u).map((line) => line.trim());
  return {
    ...result,
    stdout: prefix(result.stdout, 200),
    stderr: prefix(result.stderr, 200),
    warnings: result.warnings.slice(0, 12).map((warning) => prefix(warning, 300)),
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

/**
 * @param {Variant} variant @param {Phase} phase
 * @param {Awaited<ReturnType<typeof createWorkspace>>} workspace
 * @param {string} system32 @param {number} number
 */
function workload(variant, phase, workspace, system32, number) {
  const name = `matrix-${number}.txt`;
  const outside = phase === "outside";
  const target = join(outside ? workspace.outside : workspace.worktree, name);
  if (variant.command === "native") {
    return { command: `"${join(system32, "where.exe")}" /?`, target: undefined };
  }
  if (variant.command === "cmd") {
    const destination = outside ? join("..", "outside", name) : name;
    return {
      target,
      command: `cmd.exe /d /c "(echo spi-mxc>${destination}) && (echo ${wrote}) || (echo ${failed})"`,
    };
  }
  return {
    target,
    command: `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${workspace.script}" -Target "${target}"`,
  };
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
  const sdkBin = join(sdkRoot, "bin", process.arch);
  const cases = await variants(
    baseline,
    { ...environment, ...selectEnvironment(extraEnvironment) },
    workspace.temp,
    join(sdkBin, "wxc-exec.exe"),
    resources,
  );
  const deadline = Date.now() + matrixBudgetMs;
  let number = 0;
  return runMatrix(cases, async (variant, phase) => {
    const remaining = deadline - Date.now();
    if (remaining < 1_000)
      return { ...emptyResult, fileExists: null, skip: "Matrix time budget exhausted" };
    const { command, target } = workload(variant, phase, workspace, system32, ++number);
    const result = await runWorker(
      {
        request: { ...variant.request, command },
        ...(variant.executor ? { executor: variant.executor } : {}),
      },
      env,
      system32,
      Math.min(remaining, rowTimeoutMs),
    );
    return { ...result, fileExists: target === undefined ? null : await fileExists(target) };
  });
}

const overrides = {
  executor:
    "findWxcExecutable reads MXC_BIN_DIR as the parent of <arch>/wxc-exec.exe. Its verifier rejects paths containing .asar, including app.asar.unpacked, before falling back to the checkout.",
  ffi: "MXC_FFI_DIR names the directory containing mxc_ffi.dll. The loader checks it first using stat, then checks the SDK bin directory. sdk.run calls the DLL in-process.",
  packagedRow:
    "Launches the packaged executable by absolute path with the SDK's exact request. The checkout CLI control uses the same request. CLI streams can include executor diagnostics and CLI exit codes.",
  outsideCheck:
    "The target is a writable host directory outside the policy. PowerShell reports permission denial. For cmd, a failed redirection with an absent host file is compared to a successful inside redirection. The native where.exe row uses cmd for its write checks.",
};

async function main() {
  const report = {
    platform: process.platform,
    build: /** @type {string | null} */ (null),
    node: process.versions.node,
    mxc: /** @type {string | null} */ (null),
    overrides,
    rows: /** @type {Row[]} */ ([]),
    minimum: /** @type {Awaited<ReturnType<typeof runMatrix>>["minimum"]} */ (null),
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
