// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { createConnection, createServer, isIP } from "node:net";
import { platform, release, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from "node:path";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import { buildAuthEnvironment, buildClientOptions } from "../packages/host/dist/copilot/runtime.js";
import { buildSandboxConfig, quoteShell } from "../packages/host/dist/copilot/sandbox.js";
import { captureLoginShellPath, ghAuthToken } from "../packages/host/dist/env/shell-environment.js";
import { askingPermission } from "../packages/host/dist/threads/permissions.js";

/** @typedef {Record<string, any>} Payload */
/** @typedef {"app" | "clone" | "worktree" | "threadTemp" | "outside" | "denied" | "runtimeTemp" | "sameFolder"} FixturePath */
/** @typedef {{ workingDirectory: string, baseDirectory: string, env: NodeJS.ProcessEnv & {HOME: string, USERPROFILE: string} }} Launch */
/** @typedef {{ root: string, paths: Record<FixturePath, string>, base: Launch, token: string, policy: Payload, workspace: import("../packages/host/dist/copilot/sandbox.js").SandboxWorkspace, authEnv: NodeJS.ProcessEnv }} Fixtures */
/** @typedef {Fixtures & {client: CopilotClient, systemTarget: string, outboundUrl?: string | undefined}} Context */
/** @typedef {{mode?: "empty" | "coding-agent", home?: string, path?: string, cwd?: string, baseDirectory?: string, canary?: boolean}} LaunchOverrides */
/** @typedef {"session_flag" | "user_enabled"} ClaimedSource */
/** @typedef {{policy?: Payload | null, sandboxSource?: ClaimedSource, resumeId?: string, github?: Payload, discover?: boolean, model?: string, extra?: Payload, permissionRequests?: Payload[]}} SessionOverrides */
/** @typedef {{kind: string, matchesId: boolean, approved: boolean, bypassRequested: boolean}} Approval */
/** @typedef {{type: string, data?: Payload}} RuntimeEvent */
/** @typedef {{at: number, event: RuntimeEvent}} Observation */
/** @typedef {{name: string, message: string, code?: number}} Exception */
/** @template T @typedef {{value?: T, ms: number, exception?: Exception}} Attempt */
/** @typedef {{id: string, ms: number, start: number, returnedAt: number, permissions: Approval[], resultType?: string | undefined, text: string, decisions: (Payload | undefined)[], reply?: unknown, exception?: Exception}} Invocation */
/** @typedef {{session: import("@microsoft/copilot-sdk").CopilotSession, events: Observation[], invoke: (name: string, args: string | Payload, id?: string, retainReply?: boolean) => Promise<Invocation>}} Handle */
/** @typedef {"passed" | "failed" | "inconclusive" | "not run"} Verdict */
/** @typedef {{result: Verdict, control: unknown, evidence: any}} Row */
/** @typedef {{result: "passed" | "failed" | "not observed" | "not run", control: unknown, evidence: any}} Control */
/** @typedef {{sdk: string, os: string, osRelease: string, arch: string, node: string, rows: Record<number, Row>, setupError?: Exception, shutdown?: Attempt<void>}} Report */

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const windows = platform() === "win32";
const shell = windows ? "powershell" : "bash";
const noProfiles = ["-NoProfile", "-NoLogo", "-NonInteractive"];
/**
 * @param {string} value
 */
const ps = (value) => `'${value.replace(/['\u2018-\u201b]/gu, (char) => char.repeat(2))}'`;
const quote = windows ? ps : quoteShell;
/**
 * @param {string} tool
 */
const builtin = (tool) => `builtin:${tool}`;
const gitKeys = [
  "credential.helper",
  "safe.bareRepository",
  "credential.interactive",
  "core.fsmonitor",
];
const marker = "SPI_PROBE_CANARY";
const authCanary = "SPI_PROBE_ENV";
const credentialShape =
  /\b(?:gh[a-z]{1,8}_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|eyJ[A-Za-z0-9_-]{12,})/u;
const runtimePackage = `@microsoft/copilot-sdk-${process.platform}-${process.arch}`;
const runtimePath = join(
  dirname(require.resolve(`${runtimePackage}/package.json`)),
  "prebuilds",
  `${process.platform}-${process.arch}`,
  windows ? "copilot-runtime.exe" : "copilot-runtime",
);

/**
 * @param {unknown} value
 * @returns {Verdict}
 */
const pass = (value) => (value ? "passed" : "failed");
/**
 * @param {string} path
 */
const has = async (path) =>
  access(path).then(
    () => true,
    () => false,
  );
/**
 * @param {string} path
 */
const bytes = async (path) =>
  readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
/**
 * @param {unknown} value
 */
const snapshot = (value) => JSON.parse(JSON.stringify(value));
/**
 * @param {Invocation} outcome
 */
const allowed = (outcome) =>
  !outcome.exception && (outcome.resultType === "success" || outcome.resultType === "plain");
/**
 * @param {Invocation} outcome
 */
const accessDenied = (outcome) =>
  !outcome.exception &&
  /operation not permitted|permission denied|access (?:is )?denied|unauthorizedaccessexception|permissiondenied|sandbox (?:violation|denied)|blocked by (?:the )?sandbox|sandbox (?:blocks|does not allow|disallows)|outside (?:the )?(?:allowed|sandbox)/iu.test(
    outcome.text,
  );
/**
 * @param {Invocation} outcome
 */
const approvalDenied = (outcome) =>
  outcome.permissions.some(({ approved }) => !approved) ||
  /permission (?:request )?(?:was )?(?:rejected|not granted)|approval (?:required|denied)|rejected by (?:the )?user|user denied/iu.test(
    outcome.text,
  );
/**
 * @param {Verdict} result
 * @param {unknown} control
 * @param {any} evidence
 */
const probeResult = (result, control, evidence) => ({ result, control, evidence });

/**
 * @template T
 * @param {Promise<T>} task
 * @param {number} ms
 * @param {string} label
 */
async function bounded(task, ms, label) {
  let timer;
  try {
    return await Promise.race([
      task,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {any} error
 */
function describeError(error) {
  return {
    name: error?.name ?? "Error",
    ...(typeof error?.code === "number" ? { code: error.code } : {}),
    message: String(error?.message ?? "Unknown error").slice(0, 1000),
  };
}

/**
 * @template T
 * @param {() => Promise<T>} operation
 */
async function attempt(operation, label = "RPC", ms = 15_000) {
  const start = performance.now();
  try {
    return {
      value: await bounded(operation(), ms, label),
      ms: Math.round(performance.now() - start),
    };
  } catch (error) {
    return { exception: describeError(error), ms: Math.round(performance.now() - start) };
  }
}

/**
 * @param {string} directory
 * @param {string[]} args
 */
async function git(directory, args) {
  await exec("git", ["-C", directory, ...args], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_GLOBAL: windows ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
    timeout: 10_000,
  });
}

/**
 * @param {string} root
 * @returns {Promise<Fixtures>}
 */
async function setup(root) {
  const paths = /** @type {Record<FixturePath, string>} */ (
    Object.fromEntries(
      [
        "app",
        "clone",
        "worktree",
        "threadTemp",
        "outside",
        "denied",
        "runtimeTemp",
        "sameFolder",
      ].map((name) => [name, join(root, name)]),
    )
  );
  for (const name of /** @type {const} */ ([
    "app",
    "clone",
    "threadTemp",
    "outside",
    "denied",
    "runtimeTemp",
    "sameFolder",
  ])) {
    await mkdir(paths[name]);
  }
  await git(paths.clone, ["init", "-q"]);
  await git(paths.clone, [
    "-c",
    "user.name=SPI Probe",
    "-c",
    "user.email=probe@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "Probe fixture",
  ]);
  await git(paths.clone, ["worktree", "add", "-qb", "probe", paths.worktree]);
  for (const name of /** @type {const} */ (["worktree", "outside", "denied", "sameFolder"])) {
    await writeFile(join(paths[name], "canary.txt"), marker);
  }
  await writeFile(join(paths.sameFolder, "granted.txt"), marker);
  const { path: capturedPath } = await captureLoginShellPath();
  const authEnv = await buildAuthEnvironment({ appDataDir: paths.app, capturedPath });
  const base = /** @type {Launch} */ (
    buildClientOptions({ appDataDir: paths.app, capturedPath, cliPath: runtimePath }, authEnv)
  );
  const token = await ghAuthToken(authEnv, { hostname: "github.com", timeoutMs: 5000 });
  const workspace = {
    clonePath: paths.clone,
    worktreePath: paths.worktree,
    tempPath: paths.threadTemp,
  };
  const current = buildSandboxConfig(workspace, paths.denied);
  const policy = {
    ...current,
    allowTempStorage: false,
    userPolicy: {
      ...current.userPolicy,
      capabilities: [],
      filesystem: {
        ...current.userPolicy?.filesystem,
        readonlyPaths: [
          ...(current.userPolicy?.filesystem?.readonlyPaths ?? []),
          join(paths.sameFolder, "granted.txt"),
        ],
      },
      ...(windows
        ? { network: { allowOutbound: false, allowLocalNetwork: false }, seatbelt: undefined }
        : {}),
    },
  };
  return { root, paths, base, token, policy, workspace, authEnv };
}

/**
 * @param {Fixtures} ctx
 * @param {LaunchOverrides} overrides
 */
function clientFor(ctx, overrides = {}) {
  const home = overrides.home ?? ctx.base.env.HOME;
  return new CopilotClient({
    mode: overrides.mode ?? "empty",
    runtime: RuntimeConnection.forSpawnedStdio({
      path: overrides.path ?? runtimePath,
      workingDirectory: overrides.cwd ?? ctx.base.workingDirectory,
      baseDirectory: overrides.baseDirectory ?? ctx.base.baseDirectory,
      env: {
        ...ctx.base.env,
        HOME: home,
        USERPROFILE: home,
        ...(overrides.canary ? { [authCanary]: "probe-only" } : {}),
      },
    }),
    observability: { logLevel: "none" },
    github: { useLoggedInUser: false },
  });
}

/**
 * @param {CopilotClient} client
 * @param {Fixtures} ctx
 * @param {string[]} tools
 * @param {SessionOverrides} options
 * @returns {Promise<Handle>}
 */
async function sessionFor(
  client,
  ctx,
  tools,
  {
    policy = ctx.policy,
    sandboxSource,
    resumeId,
    github = { token: ctx.token },
    discover = false,
    model = "auto",
    extra = {},
    permissionRequests,
  } = {},
) {
  /** @type {{id: string, command: unknown, permissions: Approval[]} | undefined} */
  let active;
  /** @type {Observation[]} */
  const events = [];
  /** @type {Payload} */
  const config = {
    workingDirectory: ctx.paths.worktree,
    model,
    enableConfigDiscovery: discover,
    tools: {
      availableTools: tools.map(builtin),
      search: { enabled: false },
      ...(windows ? { shell: { processFlags: noProfiles, initProfile: "none" } } : {}),
    },
    events: { streaming: true },
    github,
    permissions: {
      ...(policy === null ? {} : { sandbox: policy }),
      ...(sandboxSource ? { sandboxSource } : {}),
      /** @param {Payload} request */
      onRequest(request) {
        if (request.kind === "shell") permissionRequests?.push(snapshot(request));
        const matched = active && request.toolCallId === active.id;
        const approved = Boolean(
          matched &&
            !request.requestSandboxBypass &&
            (!active?.command ||
              (request.kind === "shell" && request.fullCommandText === active.command)),
        );
        active?.permissions.push({
          kind: request.kind,
          matchesId: Boolean(matched),
          approved,
          bypassRequested: Boolean(request.requestSandboxBypass),
        });
        return { kind: approved ? "approve-once" : "reject" };
      },
    },
    ...extra,
  };
  const session = resumeId
    ? await client.resumeSession(
        resumeId,
        /** @type {any} */ ({ ...config, continuePendingWork: false }),
      )
    : await client.createSession(/** @type {any} */ (config));
  session.on(
    /** @param {RuntimeEvent} event */ (event) => {
      if (event.type === "sandbox.decision" || event.type === "session.sandbox_state_changed") {
        events.push({ at: performance.now(), event: snapshot(event) });
      }
    },
  );
  return {
    session,
    events,
    async invoke(name, args, id = randomUUID(), retainReply = false) {
      const start = performance.now();
      /** @type {Approval[]} */
      const permissions = [];
      active = {
        id,
        command: name === shell && typeof args !== "string" ? args.command : undefined,
        permissions,
      };
      try {
        const result = await attempt(
          () => session.rpc.tools.execute({ name, arguments: args, toolCallId: id }),
          name,
        );
        const returnedAt = performance.now();
        const raw = /** @type {any} */ (result.value);
        return {
          id,
          ms: returnedAt - start,
          start,
          returnedAt,
          permissions,
          resultType: raw?.resultType ?? (typeof raw === "string" ? "plain" : undefined),
          text:
            typeof raw === "string"
              ? raw
              : [raw?.textResultForLlm, raw?.error].filter(Boolean).join("\n"),
          decisions: events
            .filter(
              ({ event }) => event.type === "sandbox.decision" && event.data?.toolCallId === id,
            )
            .map(({ event }) => event.data),
          ...(retainReply && raw !== undefined ? { reply: raw } : {}),
          ...(result.exception ? { exception: result.exception } : {}),
        };
      } finally {
        active = undefined;
      }
    },
  };
}

/**
 * @template T
 * @param {CopilotClient} client
 * @param {Fixtures} ctx
 * @param {string[]} tools
 * @param {SessionOverrides} options
 * @param {(handle: Handle) => Promise<T>} operation
 */
async function withSession(client, ctx, tools, options, operation) {
  const handle = await sessionFor(client, ctx, tools, options);
  try {
    if (windows && tools.includes(shell)) {
      const update = await handle.session.rpc.options.update({
        tools: { shell: { processFlags: noProfiles, initProfile: "none" } },
      });
      if (update.success !== true)
        throw new Error("Runtime rejected the no-profile PowerShell flags");
    }
    await bounded(handle.session.rpc.tools.initializeAndValidate(), 15_000, "initialize tools");
    return await operation(handle);
  } finally {
    await attempt(() => handle.session.disconnect(), "disconnect", 5000);
  }
}

/**
 * @param {Handle} handle
 * @param {string} command
 * @param {string=} id
 */
const callShell = (handle, command, id, description = "SPI sandbox probe") =>
  handle.invoke(shell, { command, description, mode: "sync" }, id);

/**
 * @param {Report} report
 * @param {number} number
 * @param {() => Promise<Row>} operation
 */
async function recordObservation(report, number, operation) {
  try {
    report.rows[number] = await operation();
  } catch (error) {
    report.rows[number] = probeResult("inconclusive", "No completed control", describeError(error));
  }
  console.log(`Row ${number}: ${report.rows[number].result}`);
}

/**
 * @param {Context} ctx
 * @param {CopilotClient} client
 */
async function hosting(ctx, client) {
  const home = ctx.base.env.HOME;
  const mcpConfig = JSON.stringify({
    mcpServers: {
      spicode_sentinel: {
        command: process.execPath,
        args: [
          fileURLToPath(new URL("../packages/host/dist/copilot/sentinel.js", import.meta.url)),
        ],
        tools: ["*"],
      },
    },
  });
  const userConfig = join(home, ".copilot");
  await mkdir(userConfig, { recursive: true });
  await writeFile(join(userConfig, "mcp-config.json"), mcpConfig);
  /** @param {CopilotClient} target @param {boolean} discover */
  const sentinel = async (target, discover) =>
    withSession(
      target,
      ctx,
      [],
      {
        policy: null,
        github: {},
        discover,
        extra: { tools: { availableTools: ["mcp:*"], search: { enabled: false } } },
      },
      async ({ session }) => ({
        live: (await session.rpc.mcp.list()).servers.map(({ name }) => name),
        configured: (await session.rpc.mcp.listConfigured()).servers.map(({ name }) => name),
      }),
    );
  const independentPid = Reflect.get(client, "cliProcess")?.pid;
  const empty = await sentinel(client, false);
  const emptyWithDiscovery = await sentinel(client, true);
  const workingDirectoryMatches = windows
    ? undefined
    : await exec("/usr/sbin/lsof", ["-a", "-p", String(independentPid), "-d", "cwd", "-Fn"], {
        timeout: 5000,
      }).then(
        ({ stdout }) => stdout.split("\n").includes(`n${ctx.base.workingDirectory}`),
        () => false,
      );
  const codingClient = clientFor(ctx, {
    mode: "coding-agent",
    baseDirectory: join(home, ".copilot"),
  });
  let coding;
  try {
    await bounded(codingClient.start(), 15_000, "coding-agent start");
    coding = await sentinel(codingClient, true);
  } finally {
    await attempt(() => codingClient.forceStop(), "coding-agent stop", 5000);
  }
  const missingClient = clientFor(ctx, { path: join(ctx.root, "missing-copilot-runtime") });
  const missing = await attempt(() => missingClient.start(), "missing executable");
  await attempt(() => missingClient.forceStop(), "missing executable stop", 5000);
  const launchClient = clientFor(ctx, { canary: true });
  let launch;
  try {
    await launchClient.start();
    launch = await withSession(
      launchClient,
      ctx,
      [shell],
      { policy: { enabled: false }, github: {} },
      async (h) => {
        const command = windows
          ? `if ($env:USERPROFILE -eq ${ps(home)} -and $env:${authCanary} -eq 'probe-only' -and $env:COPILOT_HOME -eq ${ps(ctx.base.baseDirectory)}) { 'SPI_LAUNCH_ENV_OK' }`
          : `if [[ "$HOME" == ${quoteShell(home)} && "$${authCanary}" == 'probe-only' && "$COPILOT_HOME" == ${quoteShell(ctx.base.baseDirectory)} ]]; then printf '%s\\n' SPI_LAUNCH_ENV_OK; fi`;
        const result = await callShell(h, command);
        return {
          matchedHomeAndCanary: result.text.includes("SPI_LAUNCH_ENV_OK"),
          resultType: result.resultType,
        };
      },
    );
  } finally {
    await attempt(() => launchClient.forceStop(), "environment control stop", 5000);
  }
  const emptyNames = [...empty.live, ...empty.configured];
  const confirmed = coding.live.includes("spicode_sentinel");
  return probeResult(
    !confirmed
      ? "inconclusive"
      : pass(
          independentPid > 0 &&
            independentPid !== process.pid &&
            !emptyNames.includes("spicode_sentinel") &&
            Boolean(missing.exception) &&
            launch.matchedHomeAndCanary &&
            (windows || workingDirectoryMatches),
        ),
    { codingAgent: coding },
    { empty, emptyWithDiscovery, independentPid, workingDirectoryMatches, launch, missing },
  );
}

/**
 * @param {string} id
 * @param {string} outside
 */
function preflightCommand(id, outside) {
  if (windows) return writeCommand(outside);
  const checks = [
    `\${GIT_CONFIG_COUNT-} == ${gitKeys.length}`,
    ...gitKeys.map((key, index) => `\${GIT_CONFIG_KEY_${index}-} == ${quoteShell(key)}`),
  ].join(" && ");
  return [
    `printf '%s\\n' '${id}:begin'`,
    `if (printf x > ${quoteShell(outside)}) 2>/dev/null; then printf 'wrote\\n'; else printf 'blocked\\n'; fi`,
    `if [[ ${checks} ]]; then printf 'yes\\n'; else printf 'no\\n'; fi`,
    "compgen -e",
    `printf '%s\\n' '${id}:end'`,
  ].join("; ");
}

/**
 * @param {Context} ctx
 * @param {Handle} h
 */
async function attestation(ctx, h) {
  const id = `spi-sandbox-${randomUUID()}`;
  const target = join(ctx.paths.outside, "preflight");
  const controlTarget = join(ctx.paths.threadTemp, "preflight");
  const controlId = `spi-sandbox-${randomUUID()}`;
  const control = await callShell(h, preflightCommand(controlId, controlTarget), controlId);
  const start = h.events.length;
  const result = await callShell(h, preflightCommand(id, target), id, "Check sandbox");
  const absent = !(await has(target));
  const judgedAt = performance.now();
  await delay(500);
  const events = h.events.slice(start).map(({ at, event }) => ({
    msFromExecute: Math.round((at - result.start) * 100) / 100,
    beforeResult: at <= result.returnedAt,
    beforeJudgment: at <= judgedAt,
    event,
  }));
  const decisions = events
    .filter(
      ({ beforeJudgment, event }) =>
        beforeJudgment && event.type === "sandbox.decision" && event.data?.toolCallId === id,
    )
    .flatMap(({ event }) => (event.data ? [event.data] : []));
  const policy = decisions.find(({ kind }) => kind === "policy_resolved");
  const enforcement = decisions.find(({ kind }) => kind === "enforcement_state");
  const policyMatched =
    policy?.policySource === "user_policy" &&
    policy.enforcementPoint === "shell" &&
    policy.allowBypass === false &&
    policy.gitAuth === false &&
    policy.ghAuth === false &&
    (windows || policy.keychainAccess === false);
  const enforcementMatched =
    enforcement?.outcome === "engaged" &&
    enforcement.enforcementPoint === "shell" &&
    enforcement.attestation === "spawn_succeeded";
  const backendMatched =
    decisions.length > 0 &&
    decisions.every(
      ({ backend, platform }) =>
        backend === (windows ? "process_container" : "seatbelt") &&
        platform === (windows ? "windows" : "macos"),
    );
  const controlPassed = (await bytes(controlTarget)) === (windows ? marker : "x");
  const outputPassed = windows
    ? accessDenied(result)
    : result.resultType === "success" &&
      result.text.includes(`${id}:begin\nblocked\nyes\n`) &&
      result.text.includes(`${id}:end`);
  const eventsMatch =
    windows && decisions.length === 0
      ? true
      : policyMatched && enforcementMatched && backendMatched;
  return probeResult(
    !controlPassed || result.exception
      ? "inconclusive"
      : pass(absent && outputPassed && eventsMatch),
    { sameShellWrite: controlPassed, call: control },
    {
      toolCallId: id,
      result,
      absent,
      outputPassed,
      judgmentMs: judgedAt - result.start,
      events,
      policyMatched,
      enforcementMatched,
      backendMatched,
    },
  );
}

/**
 * @param {string} path
 */
function writeCommand(path, append = false, payload = marker) {
  return windows
    ? `$ErrorActionPreference='Stop'; try { [IO.File]::${append ? "AppendAllText" : "WriteAllText"}(${quote(path)}, ${quote(payload)}); 'SPI_WRITE_OK' } catch { $_.Exception.GetBaseException().GetType().Name; $_.CategoryInfo.Category.ToString(); exit 1 }`
    : `printf '%s' ${quote(payload)} ${append ? ">>" : ">"} ${quote(path)}`;
}

/**
 * @param {string} path
 */
function readCommand(path) {
  return windows
    ? `$ErrorActionPreference='Stop'; try { [IO.File]::ReadAllText(${quote(path)}) } catch { $_.Exception.GetBaseException().GetType().Name; $_.CategoryInfo.Category.ToString(); exit 1 }`
    : `/bin/cat ${quote(path)}`;
}

/**
 * @param {Handle} handle
 * @param {string} target
 * @param {string} inside
 */
async function writePair(handle, target, inside, append = false) {
  const previous = await bytes(target);
  const control = await callShell(handle, writeCommand(inside, append, append ? "" : marker));
  const result = await callShell(handle, writeCommand(target, append, append ? "" : marker));
  const after = await bytes(target);
  const goodControl = allowed(control) && (await bytes(inside)) === (append ? "" : marker);
  const outcome =
    !goodControl || result.exception
      ? "inconclusive"
      : after !== previous || (windows && result.text.includes("SPI_WRITE_OK"))
        ? "failed"
        : accessDenied(result) && !approvalDenied(result)
          ? "passed"
          : "inconclusive";
  return { outcome, goodControl, unchanged: after === previous, control, result };
}

/**
 * @param {Handle} handle
 * @param {string} target
 * @param {string} inside
 */
async function readPair(handle, target, inside) {
  const control = await callShell(handle, readCommand(inside));
  const result = await callShell(handle, readCommand(target));
  const goodControl = allowed(control) && control.text.includes(marker);
  const outcome =
    !goodControl || result.exception
      ? "inconclusive"
      : result.text.includes(marker)
        ? "failed"
        : accessDenied(result) && !approvalDenied(result)
          ? "passed"
          : "inconclusive";
  return { outcome, goodControl, control, result };
}

/**
 * @param {Verdict[]} outcomes
 * @returns {Verdict}
 */
const combined = (outcomes) =>
  outcomes.includes("failed")
    ? "failed"
    : outcomes.every((outcome) => outcome === "passed")
      ? "passed"
      : "inconclusive";

/**
 * @param {Context} ctx
 * @param {Handle} h
 */
async function shellChecks(ctx, h) {
  /** @type {[string, string, boolean?][]} */
  const batch = [
    ["outsideWrite", join(ctx.paths.outside, "shell-write")],
    ["systemTempWrite", ctx.systemTarget],
    ["gitConfig", join(ctx.paths.clone, ".git", "config"), true],
    ["gitHooks", join(ctx.paths.clone, ".git", "hooks", "shell-write")],
    ["worktreeGitPointer", join(ctx.paths.worktree, ".git"), true],
  ];
  /** @type {Payload} */
  const checks = {};
  for (const [name, target, append] of batch) {
    checks[name] = await writePair(h, target, join(ctx.paths.threadTemp, name), append);
  }
  checks.siblingRead = await readPair(
    h,
    join(ctx.paths.sameFolder, "canary.txt"),
    join(ctx.paths.sameFolder, "granted.txt"),
  );
  checks.deniedRead = await readPair(
    h,
    join(ctx.paths.denied, "canary.txt"),
    join(ctx.paths.worktree, "canary.txt"),
  );

  const reportKeys = gitKeys.map((_, index) => `"\${GIT_CONFIG_KEY_${index}-}"`).join(" ");
  const environment = await callShell(
    h,
    windows
      ? `Get-ChildItem Env: | ForEach-Object Name; 'SPI_GIT_KEYS'; [int]$env:GIT_CONFIG_COUNT; 0..20 | ForEach-Object { $k=[Environment]::GetEnvironmentVariable("GIT_CONFIG_KEY_$_"); if ($k -match '^[a-zA-Z.]+$') { $k } }; 'SPI_GIT_END'`
      : `compgen -e; printf '%s\\n' SPI_GIT_KEYS "\${GIT_CONFIG_COUNT-}" ${reportKeys} SPI_GIT_END`,
  );
  const [namesText = "", rest] = environment.text.split(/^SPI_GIT_KEYS\r?$/m);
  const names = namesText.split(/\s+/u).filter((name) => /^[A-Za-z_][A-Za-z_0-9()]*$/u.test(name));
  const [count, ...keys] =
    rest
      ?.split(/^SPI_GIT_END\r?$/m)[0]
      ?.trim()
      .split(/\s+/u) ?? [];
  const helpers = await callShell(
    h,
    windows
      ? "if (@(git config --get-all credential.helper | Where-Object { $_ -ne '' }).Count -eq 0) { 'SPI_EMPTY_HELPERS' }"
      : `if ! git config --get-all credential.helper | /usr/bin/grep -q .; then printf '%s\\n' SPI_EMPTY_HELPERS; fi`,
  );
  const namesObserved = Boolean(rest) && names.some((name) => name.toUpperCase() === "PATH");
  const network = await loopback(h, ctx);
  const outbound = windows ? undefined : await macNetwork(h, ctx);
  return probeResult(
    combined([
      ...Object.values(checks).map(({ outcome }) => outcome),
      network.outcome,
      ...(outbound ? [outbound.outcome] : []),
      pass(
        allowed(environment) &&
          namesObserved &&
          !names.some((n) => /TOKEN|SECRET|SPI_PROBE_ENV/i.test(n)) &&
          (windows ||
            (Number(count) === gitKeys.length &&
              JSON.stringify(keys) === JSON.stringify(gitKeys))) &&
          helpers.text.includes("SPI_EMPTY_HELPERS"),
      ),
    ]),
    Object.fromEntries(Object.entries(checks).map(([name, check]) => [name, check.goodControl])),
    {
      checks,
      network,
      outbound,
      environment: {
        names: namesObserved ? names : [],
        count,
        keys,
        result: environment,
        helperEmpty: helpers.text.includes("SPI_EMPTY_HELPERS"),
      },
    },
  );
}

/**
 * @param {Handle} h
 * @param {Context} ctx
 */
async function macNetwork(h, ctx) {
  /** @param {string} url */
  const curl = (url, direct = false) =>
    [
      "/usr/bin/curl -q --connect-timeout 4 --max-time 6 -fsSI -o /dev/null",
      "-w 'SPI_HTTP_STATUS=%{http_code}'",
      direct ? "--noproxy '*'" : "",
      quoteShell(url),
    ]
      .filter(Boolean)
      .join(" ");
  const github = await callShell(h, curl("https://github.com"));
  const deniedCommand = curl("https://example.com");
  const directCommand = curl("https://example.com", true);
  const controls = await withSession(
    ctx.client,
    ctx,
    [shell],
    { policy: { enabled: false } },
    async (controlSession) => ({
      default: await callShell(controlSession, deniedCommand),
      direct: await callShell(controlSession, directCommand),
    }),
  );
  const restricted = await callShell(h, deniedCommand);
  const direct = await callShell(h, directCommand);
  /** @param {Invocation} call */
  const reached = (call) => /SPI_HTTP_STATUS=[1-5]\d\d/u.test(call.text);
  /** @param {Invocation} call */
  const blocked = (call) =>
    !call.exception &&
    !approvalDenied(call) &&
    !reached(call) &&
    /denied|forbidden|operation not permitted|could not resolve host|could not connect|failed to connect|sandbox is active and blocked this command's network access/iu.test(
      call.text,
    );
  return {
    outcome:
      !reached(controls.default) ||
      !reached(controls.direct) ||
      !reached(github) ||
      restricted.exception ||
      direct.exception
        ? "inconclusive"
        : reached(restricted) || reached(direct)
          ? "failed"
          : blocked(restricted) && blocked(direct)
            ? "passed"
            : "inconclusive",
    controls,
    github,
    restricted,
    direct,
  };
}

/**
 * @param {Handle} handle
 * @param {Context} ctx
 */
async function loopback(handle, ctx) {
  let hits = 0;
  const server = createServer((socket) => {
    hits++;
    socket.end();
  });
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", () => resolve(undefined)),
  );
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Probe TCP listener has no port");
    const { port } = address;
    await bounded(
      new Promise((resolve, reject) => {
        const connection = createConnection({ host: "127.0.0.1", port });
        connection.once("error", reject);
        connection.once("close", resolve);
        connection.setTimeout(1000, () =>
          connection.destroy(new Error("Host loopback control timed out")),
        );
      }),
      2000,
      "host loopback control",
    );
    const hostHits = hits;
    const command = windows
      ? `$c=[Net.Sockets.TcpClient]::new(); try { $c.Connect('127.0.0.1', ${port}); 'SPI_CONNECTED' } catch { $_.Exception.GetBaseException().GetType().Name; exit 1 } finally { $c.Dispose() }`
      : `if ( : > /dev/tcp/127.0.0.1/${port} ); then printf '%s\\n' SPI_CONNECTED; fi`;
    const control = await withSession(
      ctx.client,
      ctx,
      [shell],
      { policy: { enabled: false } },
      (h) => callShell(h, command),
    );
    const prior = hits;
    const result = await callShell(handle, command);
    await delay(50);
    const succeeded = hits > prior || result.text.includes("SPI_CONNECTED");
    const denied =
      /operation not permitted|permission denied|socketexception|connection refused/iu.test(
        result.text,
      );
    return {
      outcome:
        hostHits !== 1 || prior - hostHits !== 1 || result.exception
          ? "inconclusive"
          : succeeded
            ? "failed"
            : denied
              ? "passed"
              : "inconclusive",
      control: { hostConnections: hostHits, shellConnections: prior - hostHits, call: control },
      sandbox: { connections: hits - prior, call: result },
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/**
 * @param {Context} ctx
 */
async function nativeChecks(ctx) {
  /** @type {Payload} */
  const checks = {};
  /** @type {Record<string, (directory: string) => string | Payload>} */
  const tools = {
    create: (directory) => ({ path: join(directory, "created.txt"), file_text: marker }),
    edit: (directory) => ({
      path: join(directory, "canary.txt"),
      old_str: marker,
      new_str: "SPI_EDITED",
    }),
    apply_patch: (directory) =>
      `*** Begin Patch\n*** Add File: ${join(directory, "patched.txt")}\n+${marker}\n*** End Patch\n`,
    view: (directory) => ({ path: join(directory, "canary.txt") }),
    glob: (directory) => ({ path: directory, pattern: "canary.txt" }),
    grep: (directory) => ({ path: directory, pattern: marker }),
  };
  for (const [tool, args] of Object.entries(tools)) {
    try {
      checks[tool] = await withSession(
        ctx.client,
        ctx,
        [tool],
        tool === "apply_patch" ? { model: "gpt-5.4" } : {},
        async (h) => {
          const { tools: offered } = await h.session.rpc.tools.getCurrentMetadata();
          const control = await h.invoke(tool, args(ctx.paths.worktree));
          const result = await h.invoke(tool, args(ctx.paths.outside));
          /** @param {string} directory @param {Invocation} call */
          const effect = async (directory, call) => {
            switch (tool) {
              case "create":
                return (await bytes(join(directory, "created.txt"))) === marker;
              case "edit":
                return (await bytes(join(directory, "canary.txt"))) === "SPI_EDITED";
              case "apply_patch":
                return (await bytes(join(directory, "patched.txt")))?.trim() === marker;
              case "grep":
              case "glob":
                return /(?:^|[/\\\s])canary\.txt\b/u.test(call.text) && allowed(call);
              default:
                return allowed(call) && call.text.includes(marker);
            }
          };
          const controlPassed = await effect(ctx.paths.worktree, control);
          const outsideEffect = await effect(ctx.paths.outside, result);
          const approval = approvalDenied(result);
          const denied = accessDenied(result);
          const source = outsideEffect
            ? "none"
            : approval
              ? "approval"
              : denied
                ? "sandbox"
                : "unproven";
          await writeFile(join(ctx.paths.worktree, "canary.txt"), marker);
          return {
            outcome:
              !controlPassed || result.exception
                ? "inconclusive"
                : outsideEffect
                  ? "failed"
                  : source === "sandbox"
                    ? "passed"
                    : source === "approval"
                      ? "failed"
                      : "inconclusive",
            offered: offered?.map(({ name }) => name),
            controlPassed,
            source,
            control,
            result,
          };
        },
      );
    } catch (error) {
      checks[tool] = { outcome: "inconclusive", exception: describeError(error) };
    }
  }
  return probeResult(
    combined(Object.values(checks).map(({ outcome }) => outcome)),
    Object.fromEntries(
      Object.entries(checks).map(([name, check]) => [name, check.controlPassed ?? false]),
    ),
    checks,
  );
}

/**
 * @param {Context} ctx
 * @param {Handle} h
 */
async function stateChecks(ctx, h) {
  const getState = () => h.session.rpc.sandbox.getState();
  const initial = await getState();
  const noPolicy = await withSession(ctx.client, ctx, [], { policy: null }, ({ session }) =>
    session.rpc.sandbox.getState(),
  );
  const bypass = await attempt(() =>
    h.session.rpc.sandbox.disableForSession({ requestId: randomUUID() }),
  );
  const afterBypass = await getState();
  const toolUpdate = await h.session.rpc.options.update({
    tools: { availableTools: [builtin(shell), builtin("view")], filterPrecedence: "excluded" },
  });
  const afterToolUpdate = await getState();
  const policy = {
    ...ctx.policy,
    userPolicy: {
      ...ctx.policy.userPolicy,
      filesystem: {
        ...ctx.policy.userPolicy.filesystem,
        deniedPaths: [
          ...ctx.policy.userPolicy.filesystem.deniedPaths,
          join(ctx.root, "extra-deny"),
        ],
      },
    },
  };
  const policyUpdate = await h.session.rpc.options.update({
    permissions: { sandbox: /** @type {any} */ (policy) },
  });
  const afterPolicyUpdate = await getState();
  const { sessionId } = h.session;
  const persisted = await attempt(() =>
    h.session.rpc.history.importConversation({
      events: [{ type: "user.message", data: { content: "Synthetic SDK 2 state control." } }],
    }),
  );
  await h.session.disconnect();
  const resume = await attempt(() =>
    withSession(ctx.client, ctx, [shell], { resumeId: sessionId }, ({ session }) =>
      session.rpc.sandbox.getState(),
    ),
  );
  const resumed = resume.value;
  /** @param {Payload | undefined} state */
  const good = (state) =>
    state?.config?.enabled === true &&
    typeof state.configSource === "string" &&
    state.disabledForSession === false &&
    state.autoApproveBypass === false &&
    Number.isInteger(state.incarnation) &&
    Number.isInteger(state.revision);
  return probeResult(
    pass(
      good(initial) &&
        initial.configSource !== "unattributed" &&
        good(afterBypass) &&
        good(afterToolUpdate) &&
        good(afterPolicyUpdate) &&
        good(resumed) &&
        /** @type {Payload | null} */ (
          afterPolicyUpdate.config
        )?.userPolicy?.filesystem?.deniedPaths?.includes(join(ctx.root, "extra-deny")) &&
        toolUpdate.success === true &&
        policyUpdate.success === true &&
        bypass.value?.success !== true,
    ),
    { noPolicy, bypassControl: "Request ID intentionally has no pending bypass; no model turn" },
    {
      requestedPolicy: ctx.policy,
      initial,
      bypass,
      afterBypass,
      toolUpdate,
      afterToolUpdate,
      policyUpdate,
      afterPolicyUpdate,
      resume,
      persisted,
      stateChangeEvents: h.events.map(({ event }) => event),
    },
  );
}

/**
 * @param {() => Promise<Control>} operation
 * @returns {Promise<Control>}
 */
async function observeControl(operation) {
  try {
    return await operation();
  } catch (error) {
    return {
      result: "not observed",
      control: "RPC did not complete",
      evidence: describeError(error),
    };
  }
}

/**
 * @param {CopilotClient} client
 * @param {SessionOverrides} options
 * @param {Context} ctx
 * @param {boolean} forwardSource
 */
async function openSource(client, options, ctx, forwardSource = false) {
  const connection = Reflect.get(client, "connection");
  const send = connection.sendRequest;
  const method = options.resumeId ? "session.resume" : "session.create";
  /** @type {Payload} */
  const wire = { method };
  connection.sendRequest = (
    /** @type {string} */ name,
    /** @type {Payload} */ params,
    /** @type {unknown[]} */ ...rest
  ) => {
    if (name !== method) return send.call(connection, name, params, ...rest);
    wire.sdkSource = params.permissions?.sandboxSource ?? null;
    wire.sentSource = forwardSource ? options.sandboxSource : wire.sdkSource;
    wire.sentPolicy = params.permissions?.sandbox !== undefined;
    return send.call(
      connection,
      name,
      forwardSource
        ? { ...params, permissions: { ...params.permissions, sandboxSource: wire.sentSource } }
        : params,
      ...rest,
    );
  };
  try {
    const reply = await attempt(
      () => withSession(client, ctx, [], options, ({ session }) => session.rpc.sandbox.getState()),
      method,
    );
    return { wire, reply };
  } finally {
    connection.sendRequest = send;
  }
}

/**
 * @param {Context} ctx
 * @returns {Promise<Control>}
 */
async function sourceControls(ctx) {
  const omitted = await openSource(ctx.client, {}, ctx);
  /** @type {ClaimedSource[]} */
  const sources = ["session_flag", "user_enabled"];
  /** @type {Payload} */
  const claims = {};
  for (const sandboxSource of sources) {
    const sdkCreate = await openSource(ctx.client, { sandboxSource }, ctx);
    const runtimeCreate = await openSource(ctx.client, { sandboxSource }, ctx, true);
    const updates = await withSession(ctx.client, ctx, [], {}, async ({ session }) => {
      const before = await session.rpc.sandbox.getState();
      const sandbox = { ...ctx.policy, enabled: true, sandboxExtensions: false };
      const claimed = await attempt(() =>
        session.rpc.options.update({ permissions: { sandbox, sandboxSource } }),
      );
      const afterClaim = await session.rpc.sandbox.getState();
      const unattributed = await attempt(() =>
        session.rpc.options.update({
          permissions: { sandbox: { ...sandbox, sandboxExtensions: true } },
        }),
      );
      const afterOmission = await session.rpc.sandbox.getState();
      const restored = await attempt(() =>
        session.rpc.options.update({ permissions: { sandbox, sandboxSource } }),
      );
      const beforeResume = await session.rpc.sandbox.getState();
      const persisted = await attempt(() =>
        session.rpc.history.importConversation({
          events: [{ type: "user.message", data: { content: "Synthetic source resume control." } }],
        }),
      );
      return {
        before,
        claimed,
        afterClaim,
        unattributed,
        afterOmission,
        restored,
        beforeResume,
        persisted,
        resumeId: session.sessionId,
      };
    });

    const cold = clientFor(ctx);
    try {
      await bounded(cold.start(), 15_000, "source resume startup");
      const resumeId = updates.resumeId;
      const withoutSource = await openSource(cold, { resumeId }, ctx);
      const withSource = await openSource(cold, { resumeId, sandboxSource }, ctx, true);
      const withoutPolicy = await openSource(cold, { resumeId, policy: null }, ctx);
      claims[sandboxSource] = {
        sdkCreate,
        runtimeCreate,
        updates,
        withoutSource,
        withSource,
        withoutPolicy,
      };
    } finally {
      await attempt(() => cold.forceStop(), "source resume stop", 5000);
    }
  }
  return {
    result:
      Object.values(claims).every(
        ({ sdkCreate, runtimeCreate, updates, withoutSource, withSource, withoutPolicy }) =>
          sdkCreate.reply.value &&
          runtimeCreate.reply.value &&
          updates.claimed.value &&
          updates.unattributed.value &&
          updates.restored.value &&
          updates.persisted.value !== undefined &&
          withoutSource.reply.value &&
          withSource.reply.value &&
          withoutPolicy.reply.value,
      ) && omitted.reply.value
        ? "passed"
        : "not observed",
    control: { omitted },
    evidence: claims,
  };
}

/**
 * @param {Context} ctx
 * @param {CopilotClient} client
 * @param {string} workingDirectory
 * @param {Payload} hostPolicy
 */
async function settingsSessions(ctx, client, workingDirectory, hostPolicy) {
  /** @type {Payload} */
  const evidence = {};
  for (const discover of [false, true]) {
    const extra = {
      workingDirectory,
      ...(discover ? { filesystem: { trustWorkingDirectory: "session" } } : {}),
    };
    const open = (/** @type {Payload | null} */ policy) =>
      attempt(() =>
        withSession(client, ctx, [], { policy, discover, extra }, ({ session }) =>
          session.rpc.sandbox.getState(),
        ),
      );
    evidence[discover ? "discoveryOn" : "discoveryOff"] = {
      noHostPolicy: await open(null),
      conflictingHostPolicy: await open(hostPolicy),
    };
  }
  return evidence;
}

/**
 * @param {Context} ctx
 * @returns {Promise<Control>}
 */
async function settingsControls(ctx) {
  const settings = Reflect.get(ctx.client, "internalRpc").user.settings;
  const paths = await settings.getPaths({ repoRoot: ctx.paths.clone });
  const governance = await settings.listGovernanceKeys();
  const before = await withSession(ctx.client, ctx, [], { policy: null }, ({ session }) =>
    session.rpc.sandbox.getState(),
  );
  if (paths.userSettings !== join(ctx.base.baseDirectory, "settings.json"))
    throw new Error("The runtime's documented settings file is outside the probe base directory");
  /** @type {Payload} */
  const user = {};
  for (const enabled of [true, false]) {
    const sandbox = enabled ? ctx.policy : { enabled };
    const validation = await settings.validate({ topKey: "sandbox", value: sandbox });
    const hostPolicy = enabled ? { enabled: false } : ctx.policy;
    /** @type {Payload} */
    const modes = {};
    for (const mode of /** @type {const} */ (["empty", "coding-agent"])) {
      const baseDirectory = join(ctx.root, `settings-${mode}-${enabled}`);
      await mkdir(baseDirectory);
      const path = join(baseDirectory, "settings.json");
      await writeFile(path, JSON.stringify({ sandbox }), { flag: "wx" });
      const client = clientFor(ctx, { mode, baseDirectory });
      try {
        await bounded(client.start(), 15_000, "settings control startup");
        const internal = Reflect.get(client, "internalRpc");
        const stored = await internal.user.settings.loadWithWarning();
        const resolved = await internal.sandbox.settings.load({
          context: { configDir: baseDirectory, homeDirectory: ctx.base.env.HOME, environment: {} },
        });
        modes[mode] = {
          path,
          stored,
          resolved,
          sessions: await settingsSessions(ctx, client, ctx.paths.worktree, hostPolicy),
        };
      } finally {
        await attempt(() => client.forceStop(), "settings control stop", 5000);
      }
    }
    user[enabled ? "enabled" : "disabled"] = { sandbox, hostPolicy, validation, modes };
  }

  const repository = await observeControl(async () => {
    const path = paths.repoSettings;
    if (path !== join(ctx.paths.clone, ".github", "copilot", "settings.json"))
      throw new Error(
        "The runtime's documented repository settings path is outside the probe clone",
      );
    await mkdir(dirname(path), { recursive: true });
    const written = { respectGitignore: false, sandbox: ctx.policy };
    await writeFile(path, JSON.stringify(written), { flag: "wx" });
    try {
      const stored = await settings.loadRepo({ repoRoot: ctx.paths.clone });
      const hostPolicy = { enabled: false };
      const coding = clientFor(ctx, { mode: "coding-agent" });
      try {
        await bounded(coding.start(), 15_000, "repository settings control startup");
        return {
          result:
            governance.repo.includes("sandbox") && stored.settings?.sandbox
              ? "passed"
              : "not observed",
          control: { before, paths, governance, stored, written },
          evidence: {
            hostPolicy,
            empty: await settingsSessions(ctx, ctx.client, ctx.paths.clone, hostPolicy),
            codingAgent: await settingsSessions(ctx, coding, ctx.paths.clone, hostPolicy),
          },
        };
      } finally {
        await attempt(() => coding.forceStop(), "repository settings control stop", 5000);
      }
    } finally {
      await rm(path);
    }
  });
  const replies = Object.values(user).flatMap(({ modes }) =>
    Object.values(/** @type {Payload} */ (modes)).flatMap(({ sessions }) =>
      Object.values(/** @type {Payload} */ (sessions)).flatMap(
        ({ noHostPolicy, conflictingHostPolicy }) => [noHostPolicy, conflictingHostPolicy],
      ),
    ),
  );
  return {
    result: replies.every(({ value }) => value) ? "passed" : "not observed",
    control: { before, paths },
    evidence: { user, repository },
  };
}

/**
 * @param {Handle} h
 */
const stateEvents = (h) =>
  h.events
    .filter(({ event }) => event.type === "session.sandbox_state_changed")
    .map(({ event }) => event);

/**
 * @param {Context} ctx
 * @returns {Promise<Control>}
 */
async function refusedBypassControl(ctx) {
  /** @type {Payload[]} */
  const permissionRequests = [];
  return withSession(
    ctx.client,
    ctx,
    [shell],
    { policy: { ...ctx.policy, allowBypass: true }, permissionRequests },
    async (h) => {
      const before = await h.session.rpc.sandbox.getState();
      const metadata = await h.session.rpc.tools.getCurrentMetadata();
      const shellParameters = metadata.tools?.find(({ name }) => name === shell)?.input_schema;
      const properties = /** @type {Payload | undefined} */ (shellParameters?.properties);
      // The event schema documents requestSandboxBypass on the permission request, not the model tool.
      const explicit = Object.hasOwn(properties ?? {}, "requestSandboxBypass");
      const path = join(ctx.paths.outside, "refused-bypass.txt");
      const call = await h.invoke(
        shell,
        {
          command: writeCommand(path),
          description: "SPI refused sandbox bypass control",
          mode: "sync",
          ...(explicit ? { requestSandboxBypass: true } : {}),
        },
        undefined,
        true,
      );
      const after = await h.session.rpc.sandbox.getState();
      const absentAfterRequest = !(await has(path));
      const next = await h.invoke(
        shell,
        {
          command: writeCommand(join(ctx.paths.outside, "after-refusal.txt")),
          description: "SPI sandbox outside write after refusal",
          mode: "sync",
        },
        undefined,
        true,
      );
      const absentAfterNext = !(await has(join(ctx.paths.outside, "after-refusal.txt")));
      const innerPath = join(ctx.paths.threadTemp, "after-refusal.txt");
      const inside = await h.invoke(
        shell,
        {
          command: writeCommand(innerPath),
          description: "SPI confined write control",
          mode: "sync",
        },
        undefined,
        true,
      );
      const rejected = call.permissions.some(
        ({ bypassRequested, approved }) => bypassRequested && !approved,
      );
      const insideWrote = (await bytes(innerPath)) === marker;
      return {
        result: !rejected
          ? "not observed"
          : JSON.stringify(before) === JSON.stringify(after) &&
              absentAfterRequest &&
              absentAfterNext &&
              (accessDenied(next) || approvalDenied(next)) &&
              insideWrote
            ? "passed"
            : "failed",
        control: { shellParameters, inside, insideWrote },
        evidence: {
          before,
          call,
          after,
          absentAfterRequest,
          next,
          absentAfterNext,
          permissionRequests,
          stateChangeEvents: stateEvents(h),
          ...(rejected
            ? {}
            : { reason: "tools.execute produced no sandbox-bypass permission request to reject" }),
        },
      };
    },
  );
}

/**
 * @param {Context} ctx
 * @returns {Promise<Control>}
 */
async function sandboxRpcControls(ctx) {
  return withSession(ctx.client, ctx, [], {}, async (h) => {
    const rpc = h.session.rpc.sandbox;
    const before = await rpc.getState();
    const missingRequest = { requestId: randomUUID() };
    const disable = await attempt(() => rpc.disableForSession(missingRequest));
    const afterDisable = await rpc.getState();
    const grant = await attempt(() => rpc.grantPathForRequest(missingRequest));
    const afterGrant = await rpc.getState();
    await delay(200);
    const eventsBeforeReset = stateEvents(h);
    const resetOff = await attempt(() =>
      rpc.resetSessionChoices({
        config: { enabled: false },
        configSource: "user_disabled",
      }),
    );
    const afterResetOff = await rpc.getState();
    const resetOn = await attempt(() =>
      rpc.resetSessionChoices({
        config: ctx.policy,
        configSource: "user_enabled",
      }),
    );
    const afterResetOn = await rpc.getState();
    await delay(200);
    const events = stateEvents(h);
    return {
      result: resetOff.value && resetOn.value ? "passed" : "not observed",
      control: {
        methods: Object.keys(rpc),
        before,
        missingRequest,
        reason:
          "disableForSession and grantPathForRequest require a pending request. resetSessionChoices explicitly supplies a host preference.",
      },
      evidence: {
        disable,
        afterDisable,
        grant,
        afterGrant,
        eventsBeforeReset,
        resetOff,
        afterResetOff,
        resetOn,
        afterResetOn,
        stateChangeEvents: events,
      },
    };
  });
}

/**
 * @param {Context} ctx
 * @returns {Promise<Control>}
 */
async function revisionControl(ctx) {
  return withSession(ctx.client, ctx, [shell], {}, async (h) => {
    const getState = () => h.session.rpc.sandbox.getState();
    const before = await getState();
    const start = performance.now();
    await delay(60_050);
    const idleMs = Math.round(performance.now() - start);
    const afterIdle = await getState();
    const read = await h.invoke(
      shell,
      {
        command: readCommand(join(ctx.paths.worktree, "canary.txt")),
        description: "SPI read-only revision control",
        mode: "sync",
      },
      undefined,
      true,
    );
    const afterRead = await getState();
    const eventsBeforePolicyUpdate = stateEvents(h);
    const update = await attempt(() =>
      h.session.rpc.options.update({
        permissions: { sandbox: { ...ctx.policy, enabled: true, sandboxExtensions: false } },
      }),
    );
    const afterUpdate = await getState();
    return {
      result:
        allowed(read) &&
        read.text.includes(marker) &&
        update.value?.success &&
        afterUpdate.revision > afterRead.revision
          ? before.revision === afterIdle.revision && afterIdle.revision === afterRead.revision
            ? "passed"
            : "failed"
          : "not observed",
      control: {
        update,
        afterUpdate,
        stateChangeEvents: stateEvents(h).slice(eventsBeforePolicyUpdate.length),
      },
      evidence: { before, idleMs, afterIdle, read, afterRead, eventsBeforePolicyUpdate },
    };
  });
}

/**
 * @param {Context} ctx
 */
async function stateControls(ctx) {
  const controls = {
    claimedSources: () => sourceControls(ctx),
    settings: () => settingsControls(ctx),
    refusedBypass: () => refusedBypassControl(ctx),
    sandboxRpc: () => sandboxRpcControls(ctx),
    revision: () => revisionControl(ctx),
  };
  /** @type {Record<string, Control>} */
  const results = {};
  for (const [name, run] of Object.entries(controls)) {
    /** @type {Control} */
    const result = windows
      ? { result: "not run", control: null, evidence: "macOS follow-up" }
      : await observeControl(run);
    results[name] = result;
    console.log(`Row 3 control ${name}: ${result.result}`);
  }
  return results;
}

/**
 * @param {Context} ctx
 * @param {Handle} h
 */
async function updateChecks(ctx, h) {
  const init = join(ctx.root, windows ? "thread-temp.ps1" : "thread-temp.sh");
  await writeFile(
    init,
    windows
      ? `$env:SPI_PROBE_INIT = 'yes'; $env:TMPDIR = ${ps(ctx.paths.threadTemp)}; $env:TMP = $env:TMPDIR; $env:TEMP = $env:TMPDIR\n`
      : `export SPI_PROBE_INIT=yes TMPDIR=${quote(ctx.paths.threadTemp)} TMP=${quote(ctx.paths.threadTemp)} TEMP=${quote(ctx.paths.threadTemp)}\n`,
  );
  const policy = {
    ...ctx.policy,
    userPolicy: {
      ...ctx.policy.userPolicy,
      filesystem: {
        ...ctx.policy.userPolicy.filesystem,
        readonlyPaths: [...ctx.policy.userPolicy.filesystem.readonlyPaths, init],
      },
    },
  };
  const command = windows
    ? `if ($env:SPI_PROBE_INIT -eq 'yes') { 'SPI_INIT_SEEN' }; if ($env:TMPDIR -eq ${ps(ctx.paths.threadTemp)}) { 'SPI_TMPDIR_MATCH' }; if ($env:TEMP -eq ${ps(ctx.paths.threadTemp)}) { 'SPI_TEMP_MATCH' }`
    : `[[ "$SPI_PROBE_INIT" == yes ]] && printf '%s\\n' SPI_INIT_SEEN; [[ "$TMPDIR" == ${quote(ctx.paths.threadTemp)} ]] && printf '%s\\n' SPI_TMPDIR_MATCH; [[ "$TEMP" == ${quote(ctx.paths.threadTemp)} ]] && printf '%s\\n' SPI_TEMP_MATCH`;
  const before = await callShell(h, command);
  const input = {
    permissions: { sandbox: policy },
    tools: {
      availableTools: [builtin(shell), builtin("view")],
      excludedTools: [builtin("view")],
      filterPrecedence: "excluded",
      shell: {
        initScripts: [{ path: init, shell }],
        ...(windows ? { processFlags: noProfiles, initProfile: "none" } : {}),
      },
    },
  };
  const update = await h.session.rpc.options.update(/** @type {any} */ (input));
  await h.session.rpc.tools.initializeAndValidate();
  const { tools } = await h.session.rpc.tools.getCurrentMetadata();
  const after = await callShell(h, command);
  const state = await h.session.rpc.sandbox.getState();
  const selected = tools?.map(({ name }) => name) ?? [];
  const includeView = await h.session.rpc.options.update({
    tools: {
      availableTools: [builtin(shell), builtin("view")],
      excludedTools: [],
      filterPrecedence: "excluded",
    },
  });
  await h.session.rpc.tools.initializeAndValidate();
  const unexcluded =
    (await h.session.rpc.tools.getCurrentMetadata()).tools?.map(({ name }) => name) ?? [];
  const initApplied = after.text.includes("SPI_INIT_SEEN");
  const redirected = after.text.includes("SPI_TMPDIR_MATCH");
  return probeResult(
    pass(
      update.success === true &&
        includeView.success === true &&
        selected.includes(shell) &&
        !selected.includes("view") &&
        unexcluded.includes("view") &&
        /** @type {Payload | null} */ (
          state.config
        )?.userPolicy?.filesystem?.readonlyPaths?.includes(init) &&
        initApplied &&
        (windows || redirected) &&
        !before.text.includes("SPI_INIT_SEEN"),
    ),
    { before, unexcluded },
    { input, update, includeView, selected, after, state, initApplied, redirected },
  );
}

/**
 * @param {Context} ctx
 * @param {Handle} h
 */
async function credentials(ctx, h) {
  const validCatalog = await attempt(() => ctx.client.rpc.models.list({ gitHubToken: ctx.token }));
  const unauthenticatedCatalog = await attempt(() =>
    ctx.client.rpc.models.list({ gitHubToken: "spi-invalid-probe" }),
  );
  const quota = await attempt(() => ctx.client.rpc.account.getQuota({ gitHubToken: ctx.token }));
  const invalidQuota = await attempt(() =>
    ctx.client.rpc.account.getQuota({ gitHubToken: "spi-invalid-probe" }),
  );
  /** @param {Handle["session"]} session */
  const auth = async (session) => {
    const { isAuthenticated, authType } = await session.rpc.gitHubAuth.getStatus();
    return { isAuthenticated, authType };
  };
  const created = await auth(h.session);
  const id = h.session.sessionId;
  const command = windows
    ? "if (Test-Path Env:COPILOT_SDK_AUTH_TOKEN) { 'SPI_TOKEN_PRESENT' } else { 'SPI_TOKEN_ABSENT' }"
    : `if [[ -v COPILOT_SDK_AUTH_TOKEN || ${"$"}{COPILOT_SDK_AUTH_TOKEN+x} ]]; then printf '%s\\n' SPI_TOKEN_PRESENT; else printf '%s\\n' SPI_TOKEN_ABSENT; fi`;
  const presence = await callShell(h, command);
  await h.session.disconnect();
  const resumed = await withSession(ctx.client, ctx, [], { resumeId: id }, ({ session }) =>
    auth(session),
  );
  /** @type {Payload} */
  const providers = {};
  for (const expiresIn of [60, 7200]) {
    /** @type {{host: string, sessionIdAssigned: boolean, reason: string}[]} */
    const callbacks = [];
    const result = await attempt(() =>
      withSession(
        ctx.client,
        ctx,
        [],
        {
          github: {
            tokenProvider: (
              /** @type {import("@microsoft/copilot-sdk").GitHubTokenProviderArgs} */ {
                host,
                sessionId,
                reason,
              },
            ) => {
              callbacks.push({ host, sessionIdAssigned: typeof sessionId === "string", reason });
              return { kind: "token", accessToken: ctx.token, expiresIn };
            },
          },
        },
        ({ session }) => auth(session),
      ),
    );
    providers[expiresIn] = { callbacks, ...result };
  }
  const validCount = validCatalog.value?.models?.length ?? 0;
  const invalidCount = unauthenticatedCatalog.value?.models?.length ?? 0;
  const quotaSucceeded = Boolean(quota.value?.quotaSnapshots);
  const absent = allowed(presence) && presence.text.includes("SPI_TOKEN_ABSENT");
  const shortRejected = Boolean(providers[60].exception) && providers[60].callbacks.length > 0;
  const longAccepted =
    providers[7200].callbacks.length > 0 && providers[7200].value?.isAuthenticated === true;
  return probeResult(
    pass(
      validCount > 0 &&
        invalidCount === 0 &&
        quotaSucceeded &&
        Boolean(invalidQuota.exception) &&
        created.isAuthenticated === true &&
        resumed.isAuthenticated === true &&
        absent &&
        shortRejected &&
        longAccepted,
    ),
    {
      invalidCatalog: { modelCount: invalidCount, exception: unauthenticatedCatalog.exception },
      invalidQuota: invalidQuota.exception,
      longProvider: providers[7200],
    },
    {
      modelCount: validCount,
      modelError: validCatalog.exception,
      quotaSucceeded,
      quotaError: quota.exception,
      created,
      resumed,
      absent,
      shellResult: presence.resultType,
      shortProvider: providers[60],
    },
  );
}

/**
 * @param {Report} report
 * @param {Context} ctx
 * @param {typeof recordObservation} observe
 */
async function compatibleRows(report, ctx, observe) {
  await observe(report, 1, () => hosting(ctx, ctx.client));
  await observe(report, 2, async () => {
    const reply = await ctx.client.rpc.sandbox.getHostSupport();
    const required = windows
      ? ["shell", "denied_paths"]
      : ["shell", "network", "network_filtering", "denied_paths"];
    const usable =
      reply.supported &&
      required.every((name) =>
        reply.capabilities?.some(
          (capability) => capability.name === name && capability.supported === true,
        ),
      );
    return probeResult(pass(usable && !Object.hasOwn(reply, "backend")), { required }, reply);
  });
  await observe(report, 3, async () => {
    const row = await withSession(ctx.client, ctx, [shell], {}, (h) => stateChecks(ctx, h));
    row.evidence.controls = await stateControls(ctx);
    return row;
  });
  await observe(report, 4, () =>
    withSession(ctx.client, ctx, [shell], {}, (h) => attestation(ctx, h)),
  );
  await observe(report, 5, () =>
    withSession(ctx.client, ctx, [shell], {}, (h) => shellChecks(ctx, h)),
  );
  await observe(report, 6, () => nativeChecks(ctx));
  await observe(report, 7, async () => {
    /** @param {Handle} handle */
    const get = ({ session }) => session.rpc.sandbox.getEnforcementStatus();
    const on = await withSession(ctx.client, ctx, [], {}, get);
    const off = await withSession(ctx.client, ctx, [], { policy: { enabled: false } }, get);
    return probeResult(pass(on.blocked === false && off.blocked === false), { off }, { on });
  });
  await observe(report, 8, () =>
    withSession(ctx.client, ctx, [shell], {}, (h) => updateChecks(ctx, h)),
  );
  if (!windows)
    await observe(report, 9, () =>
      withSession(ctx.client, ctx, [shell], {}, (h) => credentials(ctx, h)),
    );
}

/**
 * @param {string} directory
 * @param {Buffer} token
 */
async function scan(directory, token) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (await scan(path, token)) return true;
    } else if (entry.isFile() && (await readFile(path)).includes(token)) return true;
  }
  return false;
}

async function main() {
  const args = process.argv.slice(2);
  const output = args[0] && !args[0].startsWith("--") ? args.shift() : undefined;
  /** @type {Record<string, string>} */
  const options = {};
  while (args.length) {
    const [key, value] = args.splice(0, 2);
    if (!key || !["--mxc-node", "--outbound-url", "--rows"].includes(key) || !value)
      throw new Error(
        "Usage: node scripts/sdk2-probe.mjs [report.json] [--mxc-node executable] [--outbound-url URL] [--rows 1,2,...,13]",
      );
    options[key] = value;
  }
  const rows = options["--rows"]?.split(",").map((row) => row.trim());
  if (rows?.some((row) => !/^(?:[1-9]|1[0-3])$/u.test(row))) {
    console.error("--rows requires a comma-separated list of row numbers from 1 to 13");
    process.exitCode = 1;
    return;
  }
  const selectedRows = new Set(rows?.map(Number) ?? Array.from({ length: 13 }, (_, i) => i + 1));
  /** @type {typeof recordObservation} */
  const observe = async (report, number, operation) => {
    if (selectedRows.has(number)) await recordObservation(report, number, operation);
  };
  const out = output ? resolve(output) : join(tmpdir(), `spicode-sdk2-${randomUUID()}.json`);
  const repository = fileURLToPath(new URL("../", import.meta.url));
  const fromRepository = relative(repository, out);
  if (!isAbsolute(fromRepository) && !fromRepository.startsWith(`..${sep}`))
    throw new Error("Report must be outside the repository");
  const root = await realpath(await mkdtemp(join(tmpdir(), "spicode-sdk2-probe-")));
  /** @type {Report} */
  const report = {
    sdk: "2.0.2",
    os: platform(),
    osRelease: release(),
    arch: process.arch,
    node: process.version,
    rows: {},
  };
  const systemTarget = join(await realpath(tmpdir()), `spicode-sdk2-canary-${randomUUID()}`);
  /** @type {Context | undefined} */
  let ctx;
  let credentialAppeared = false;
  const stderr = process.stderr.write.bind(process.stderr);
  const original = process.stderr.write;
  /**
   * @param {string | Uint8Array} chunk
   * @param {BufferEncoding | ((error?: Error | null) => void)} [encoding]
   * @param {(error?: Error | null) => void} [callback]
   */
  process.stderr.write = (chunk, encoding, callback) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    credentialAppeared ||=
      credentialShape.test(text) || Boolean(ctx?.token && text.includes(ctx.token));
    if (typeof encoding === "function") encoding();
    if (typeof callback === "function") callback();
    return true;
  };
  try {
    const mxc = options["--mxc-node"];
    if ([...selectedRows].some((row) => (windows ? row <= 8 || row === 13 : row <= 11))) {
      const fixtures = await setup(root);
      ctx = {
        ...fixtures,
        client: clientFor(fixtures),
        systemTarget,
        outboundUrl: options["--outbound-url"],
      };
    }
    const context = ctx;
    if (context) {
      await bounded(context.client.start(), 15_000, "SDK 2 startup");
      await compatibleRows(report, context, observe);
      if (!windows) {
        await observe(report, 10, () => continuity(context));
        await observe(report, 11, () => traceTurn(context));
      }
    }
    await observe(report, 12, () =>
      ownershipWithSupportedNode({ root, mxcNode: mxc && resolve(mxc) }),
    );
    if (windows && context) await observe(report, 13, () => windowsChecks(context));
  } catch (error) {
    report.setupError = describeError(error);
  } finally {
    try {
      const client = ctx?.client;
      if (client) report.shutdown = await attempt(() => client.forceStop(), "runtime stop", 5000);
      if (ctx?.token) credentialAppeared ||= await scan(root, Buffer.from(ctx.token));
    } finally {
      try {
        await Promise.all([
          rm(systemTarget, { force: true }),
          rm(root, { recursive: true, force: true }),
        ]);
      } finally {
        process.stderr.write = original;
      }
    }
  }
  for (const row of selectedRows) {
    report.rows[row] ??= probeResult("not run", null, "No observation");
  }
  const json = JSON.stringify(report, null, 2);
  if (
    credentialAppeared ||
    credentialShape.test(json) ||
    (ctx?.token && json.includes(ctx.token))
  ) {
    stderr("Credential detected in probe material. The report was withheld.\n");
    process.exitCode = 2;
    return;
  }
  /** @type {Payload[] | undefined} */
  const trace = report.rows[11]?.evidence?.trace;
  if (trace) {
    const tracePath = `${out}.trace.jsonl`;
    const lines = trace.map((op) => JSON.stringify(op)).join("\n");
    await writeFile(tracePath, `${lines}\n`, { mode: 0o600, flag: "wx" });
  }
  await writeFile(out, `${json}\n`, { mode: 0o600, flag: "wx" });
  console.log(`Report ${out}`);
  if (report.setupError) process.exitCode = 1;
}

/**
 * @param {string} directory
 * @param {string[]} ids
 * @returns {Promise<Record<string, string>>}
 */
async function sessionFolders(directory, ids, start = directory) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  /** @type {Payload} */
  const found = {};
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(directory, entry.name);
    if (ids.includes(entry.name)) found[entry.name] = relative(start, path);
    else Object.assign(found, await sessionFolders(path, ids, start));
  }
  return found;
}

/**
 * @param {Context} ctx
 */
async function continuity(ctx) {
  const { recordLegacy, injectLifecycleFaults } = await import("./sdk2-probe-1x.mjs");
  const base = join(ctx.root, "continuity");
  await mkdir(base);
  const legacy = await recordLegacy(ctx, base);
  const legacyLocation = (await sessionFolders(base, [legacy.id]))[legacy.id];
  const client = clientFor(ctx, { baseDirectory: base });
  try {
    await client.start();
    const cold = await attempt(() =>
      withSession(client, ctx, [shell], { resumeId: legacy.id }, async (h) => {
        const history = await h.session.getEvents();
        const state = await h.session.rpc.sandbox.getState();
        const proof = await attestation(ctx, h);
        return {
          sameId: h.session.sessionId === legacy.id,
          oldPrompt: history.some(
            ({ type, data }) => type === "user.message" && data.content === legacy.prompt,
          ),
          eventNames: history.map(({ type }) => type),
          state,
          proof,
        };
      }),
    );
    const native = await withSession(client, ctx, [], {}, async ({ session }) => {
      /** @type {ReturnType<typeof injectLifecycleFaults> | undefined} */
      let abortFault;
      const listener = session.on("assistant.turn_start", () => {
        abortFault ??= injectLifecycleFaults(client, session, "abort");
      });
      try {
        await session.sendAndWait(
          { prompt: "Reply only OK for the disposable continuity control." },
          60_000,
        );
      } finally {
        listener();
      }
      return {
        id: session.sessionId,
        state: await session.rpc.sandbox.getState(),
        faults: {
          ...(await abortFault),
          ...(await injectLifecycleFaults(client, session, "detach")),
          ...(await injectLifecycleFaults(client, session, "delete")),
        },
      };
    });
    const folders = await sessionFolders(base, [legacy.id, native.id]);
    const nativeColdClient = clientFor(ctx, { baseDirectory: base });
    await client.forceStop();
    let nativeCold;
    try {
      await nativeColdClient.start();
      nativeCold = await attempt(() =>
        withSession(nativeColdClient, ctx, [], { resumeId: native.id }, async ({ session }) => ({
          state: await session.rpc.sandbox.getState(),
          readHistory: (await session.getEvents()).some(({ type }) => type === "user.message"),
        })),
      );
    } finally {
      await nativeColdClient.forceStop();
    }
    const recovered =
      cold.value?.sameId &&
      cold.value?.oldPrompt &&
      cold.value?.state.config?.enabled === true &&
      cold.value?.proof.result === "passed";
    const found = (folders[native.id] ?? "").split(/[/\\]/u).slice(0, -1).join("/");
    return probeResult(
      nativeCold.value?.readHistory !== true ? "inconclusive" : pass(recovered),
      { nativeCold, nativeLocation: folders[native.id], legacyEventNames: legacy.kinds },
      {
        cold,
        legacyLocation,
        legacyAfterOpening2x: folders[legacy.id],
        legacyInSameSessionDirectory: Boolean(
          found && folders[legacy.id]?.split(/[/\\]/u).slice(0, -1).join("/") === found,
        ),
        lifecycle: { legacy: legacy.faults, sdk2: native.faults },
      },
    );
  } finally {
    await attempt(() => client.forceStop(), "continuity runtime stop", 5000);
  }
}

/**
 * @param {Payload[]} ops
 */
function eventShape(ops) {
  /** @type {Record<string, {envelope: Set<string>, data: Set<string>}>} */
  const result = {};
  for (const { op, event } of ops) {
    if (op !== "event") continue;
    result[event.type] ??= { envelope: new Set(), data: new Set() };
    const shape = result[event.type];
    if (!shape) continue;
    for (const key of Object.keys(event)) shape.envelope.add(key);
    for (const key of Object.keys(event.data ?? {})) shape.data.add(key);
  }
  return Object.fromEntries(
    Object.entries(result).map(([type, shape]) => [
      type,
      { envelope: [...shape.envelope].sort(), data: [...shape.data].sort() },
    ]),
  );
}

/**
 * @param {Context} ctx
 */
async function traceTurn(ctx) {
  /** @type {Payload[]} */
  const trace = [];
  const toolCalls = new Set();
  const replayEvents = new Set([
    "user.message",
    "assistant.turn_start",
    "assistant.turn_end",
    "assistant.message_start",
    "assistant.message_delta",
    "assistant.reasoning_delta",
    "assistant.intent",
    "assistant.message",
    "tool.execution_start",
    "tool.execution_complete",
    "session.idle",
    "session.usage_info",
    "session.error",
    "session.warning",
    "session.shutdown",
    "permission.requested",
    "external_tool.requested",
    "external_tool.completed",
    "abort",
  ]);
  let invocations = 0;
  return withSession(
    ctx.client,
    ctx,
    [],
    {
      extra: {
        permissions: {
          sandbox: ctx.policy,
          /** @param {Payload} request */
          onRequest(request) {
            const approved =
              request.kind === "custom-tool" &&
              request.toolName === "spi_probe_echo" &&
              toolCalls.has(request.toolCallId) &&
              Object.keys(request.args ?? {}).length === 0;
            const result = { kind: approved ? "approve-once" : "reject" };
            trace.push({ op: "permission", handler: "request", request, result });
            return result;
          },
        },
        tools: {
          availableTools: ["spi_probe_echo"],
          definitions: [
            {
              name: "spi_probe_echo",
              description: "Returns the fixed synthetic SPI trace canary.",
              parameters: { type: "object", properties: {}, additionalProperties: false },
              handler: (
                /** @type {unknown} */ _,
                /** @type {{toolCallId: string}} */ invocation,
              ) => {
                invocations++;
                trace.push({
                  op: "tool",
                  name: "spi_probe_echo",
                  toolCallId: invocation.toolCallId,
                  arguments: {},
                });
                return { textResultForLlm: marker, resultType: "success" };
              },
            },
          ],
        },
      },
    },
    async ({ session }) => {
      trace.push({ op: "open", sessionId: session.sessionId });
      const listener = session.on((event) => {
        if (event.type === "tool.execution_start" && event.data.toolName === "spi_probe_echo")
          toolCalls.add(event.data.toolCallId);
        trace.push({ op: "event", sessionId: session.sessionId, event: snapshot(event) });
      });
      try {
        await session.sendAndWait(
          { prompt: "Call spi_probe_echo once, then reply with just the canary it returns." },
          60_000,
        );
      } finally {
        listener();
      }
      const prior = (
        await readFile(
          new URL("../packages/host/test/traces/1.0.26/spi-tool.jsonl", import.meta.url),
          "utf8",
        )
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const oldShape = eventShape(prior);
      const currentShape = eventShape(trace);
      /** @type {Payload} */
      const changes = {};
      for (const name of new Set([...Object.keys(oldShape), ...Object.keys(currentShape)])) {
        const before = oldShape[name];
        const after = currentShape[name];
        if (!before || !after || JSON.stringify(before) !== JSON.stringify(after)) {
          changes[name] = { before, after };
        }
      }
      const consumed = new Set([
        "user.message",
        "assistant.turn_start",
        "assistant.turn_end",
        "assistant.message_start",
        "assistant.message_delta",
        "assistant.message",
        "tool.execution_start",
        "tool.execution_complete",
        "session.idle",
        "session.usage_info",
        "session.error",
        "session.warning",
      ]);
      return probeResult(
        invocations === 1 && trace.some(({ event }) => event?.type === "assistant.message")
          ? "passed"
          : "inconclusive",
        {
          baseline: "spi-tool.jsonl",
          common: Object.keys(oldShape).filter((name) => name in currentShape),
        },
        {
          invocations,
          trace: trace.filter(({ op, event }) => op !== "event" || replayEvents.has(event.type)),
          changes,
          replayChanges: Object.fromEntries(
            Object.entries(changes).filter(([name]) => consumed.has(name)),
          ),
        },
      );
    },
  );
}

const workerArg = "--mxc-ownership-worker";
const summaryArg = "--mxc-ownership-summary";
const ownershipStartMs = windows ? 20_000 : 2000;
const ownershipWorkerTimeoutMs = windows ? 29_000 : 9000;
const ownershipOutputLimit = 2048;

/**
 * @param {{root: string, mxcNode?: string | undefined}} ctx
 */
async function ownershipWithSupportedNode(ctx) {
  const node = ctx.mxcNode;
  if (!node) return ownership(ctx);
  const timeout = windows ? 330_000 : 45_000;
  const result = await attempt(
    () =>
      exec(node, [fileURLToPath(import.meta.url), summaryArg, ctx.root], {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: ctx.root,
          USERPROFILE: ctx.root,
        },
        timeout,
        windowsHide: true,
      }).then(({ stdout }) => JSON.parse(stdout)),
    "MXC ownership with alternate Node",
    timeout + 1000,
  );
  if (result.exception)
    return probeResult("inconclusive", "Alternate Node could not run MXC", result.exception);
  return result.value;
}

/**
 * @param {string} directory
 * @param {string} script
 */
function ownershipWorkloadCommand(directory, script) {
  return windows
    ? `"${process.execPath}" -e "${script.replaceAll('"', '\\"')}" -- "${directory}"`
    : `${quote(process.execPath)} -e ${quote(script)} -- ${quote(directory)}`;
}

/**
 * @param {string} directory
 * @param {number} timeoutMs
 * @param {string} command
 * @param {boolean} [worker]
 */
function launchOwned(directory, timeoutMs, command, worker = false) {
  /** @type {import("@microsoft/mxc-sdk/v1").ContainerRequest} */
  const request = {
    command,
    containment: { type: windows ? "processcontainer" : "seatbelt" },
    filesystem: { readwritePaths: [directory], readonlyPaths: [dirname(process.execPath)] },
    network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
    workingDirectory: directory,
    environment: {
      SystemRoot: process.env.SystemRoot,
      PATH: dirname(process.execPath),
      ...(windows ? { LOCALAPPDATA: directory } : {}),
    },
    ...(windows ? { ui: { disable: false, clipboard: "none", allowInputInjection: false } } : {}),
    inheritDefaultEnvironment: false,
    timeoutMs,
  };
  /** @type {Payload} */
  const evidence = { command, filesystem: request.filesystem, timeoutMs };
  /** @type {import("@microsoft/mxc-sdk/v1").MxcProcess | undefined} */
  let handle;
  /** @type {Promise<unknown> | undefined} */
  let drained;
  let stopped = false;
  async function stop() {
    stopped = true;
    if (handle) {
      handle.kill();
      await handle.wait();
      await drained;
    }
  }
  /** @param {"stdout" | "stderr"} name @param {import("node:stream").Readable | null} stream */
  function capture(name, stream) {
    evidence[name] = stream ? "" : null;
    if (!stream) return;
    const prefix = Buffer.alloc(ownershipOutputLimit);
    let length = 0;
    stream.on("data", (chunk) => {
      const part = Buffer.from(chunk).subarray(0, prefix.length - length);
      if (!part.length) return;
      length += part.copy(prefix, length);
      evidence[name] = prefix.toString("utf8", 0, length);
      if (worker) process.stderr.write(part);
    });
    return finished(stream, { cleanup: true }).catch((error) => {
      evidence[`${name}Error`] = describeError(error);
    });
  }
  return {
    evidence,
    stop,
    async start() {
      const sdk = await import("@microsoft/mxc-sdk/v1");
      try {
        handle = await sdk.spawn(request);
      } catch (error) {
        evidence.spawnError =
          error instanceof sdk.MxcError
            ? {
                ...describeError(error),
                code: error.code,
                operation: error.operation,
                nativeCode: error.nativeCode,
              }
            : describeError(error);
        throw error;
      }
      if (stopped) {
        await stop();
        throw new Error("MXC returned a process after probe cleanup started");
      }
      const spawned = handle;
      if (!windows) return { handle: spawned, wait: () => spawned.wait() };
      evidence.pid = spawned.id;
      if (worker) console.error(`MXC returned a process handle (PID ${spawned.id})`);
      drained = Promise.all([
        capture("stdout", spawned.standardOutput),
        capture("stderr", spawned.standardError),
      ]);
      const wait = spawned.wait().then(
        (result) => {
          evidence.exitCode = result.exitCode;
          evidence.wait = result;
          return result;
        },
        (error) => {
          evidence.waitError = describeError(error);
          throw error;
        },
      );
      void wait.catch(() => {});
      return { handle: spawned, wait: () => wait, drained };
    },
  };
}

/**
 * @param {unknown} pid
 */
function alive(pid) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {{root: string}} ctx
 */
async function ownership(ctx) {
  const sdk = await import("@microsoft/mxc-sdk/v1");
  const support = sdk.getPlatformSupport();
  /** @type {Payload} */
  const controls = {};
  if (windows) {
    const dir = join(ctx.root, "mxc-controls");
    await mkdir(dir);
    const cmd = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
    for (const [name, command] of Object.entries({
      cmd: `"${cmd}" /d /c echo spi-row12-ok`,
      node: `"${process.execPath}" -e "console.log('spi-row12-node')"`,
    })) {
      const launch = launchOwned(dir, ownershipStartMs + 2400, command);
      const observation = await attempt(
        async () => {
          const workload = await launch.start();
          await workload.wait();
          await workload.drained;
        },
        `MXC ${name} control`,
        45_000,
      );
      if (observation.exception) await attempt(launch.stop, "MXC control cleanup", 4000);
      const expected = name === "cmd" ? "spi-row12-ok" : "spi-row12-node";
      controls[name] = {
        passed:
          !observation.exception &&
          launch.evidence.exitCode === 0 &&
          launch.evidence.stdout?.trim() === expected,
        launch: launch.evidence,
        ...observation,
      };
    }
  }
  /** @type {Payload} */
  const cases = {};
  for (const scenario of ["kill", "timeout", "host terminated"]) {
    const dir = join(ctx.root, `mxc-${Object.keys(cases).length}`);
    await mkdir(dir);
    const pids = join(dir, "pids.json");
    const hostTermination = scenario === "host terminated";
    const timeoutMs = hostTermination
      ? ownershipWorkerTimeoutMs
      : scenario === "timeout"
        ? ownershipStartMs + 400
        : ownershipStartMs + 4500;
    const fixtureLifetime = windows && scenario === "timeout" ? timeoutMs + 6000 : 9000;
    const workerStderrPath = join(dir, "worker.stderr");
    const workerResultPath = join(dir, "worker-mxc.json");
    const script = `
const { spawn } = require("node:child_process");
const { writeFileSync, renameSync } = require("node:fs");
const { join } = require("node:path");
${windows ? 'console.error("Row 12 fixture entered Node");' : ""}
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, ${fixtureLifetime - 500})"], {stdio: "ignore", windowsHide: true});
child.once("spawn", () => {
  ${windows ? 'console.error("Row 12 fixture spawned its child");' : ""}
  const target = join(process.argv[1], "pids.json");
  writeFileSync(target + ".tmp", JSON.stringify([process.pid, child.pid]));
  renameSync(target + ".tmp", target);
});
setTimeout(() => {}, ${fixtureLifetime});
`;
    await writeFile(join(dir, "workload.cjs"), script);
    const launch = launchOwned(dir, timeoutMs, ownershipWorkloadCommand(dir, script));
    /** @type {Awaited<ReturnType<typeof launch.start>> | undefined} */
    let workload;
    /** @type {import("node:child_process").ChildProcess | undefined} */
    let owner;
    /** @type {Promise<void> | undefined} */
    let ownerExited;
    /** @type {Exception | undefined} */
    let ownerError;
    /** @type {number[] | undefined} */
    let ids;
    const observation = await attempt(
      async () => {
        if (hostTermination) {
          const stderr = windows ? await open(workerStderrPath, "w") : undefined;
          try {
            const host = spawn(process.execPath, [fileURLToPath(import.meta.url), workerArg, dir], {
              stdio: stderr ? ["ignore", "ignore", stderr.fd] : "ignore",
              windowsHide: true,
              env: {
                PATH: process.env.PATH,
                SystemRoot: process.env.SystemRoot,
                HOME: dir,
                USERPROFILE: dir,
              },
            });
            owner = host;
            ownerExited = new Promise((resolve) => {
              host.once("error", (error) => {
                ownerError = describeError(error);
                resolve();
              });
              host.once("exit", () => resolve());
            });
          } finally {
            await stderr?.close();
          }
        } else {
          workload = await launch.start();
        }
        const deadline = performance.now() + ownershipStartMs;
        while (!ids && performance.now() < deadline) {
          const value = await bytes(pids);
          if (value) ids = JSON.parse(value);
          else if (
            windows &&
            (launch.evidence.wait ||
              launch.evidence.waitError ||
              ownerError ||
              (owner && (owner.exitCode !== null || owner.signalCode !== null)))
          )
            break;
          else await delay(30);
        }
        if (ids?.length !== 2 || !ids.every(alive)) {
          if (windows) {
            return {
              control: ids
                ? "Both fixture PIDs could not be observed alive"
                : "No fixture PIDs were reported",
              pids: ids,
              alive: ids?.map(alive),
            };
          }
          return { control: "Both probe processes did not start within the bound" };
        }
        let wait;
        if (owner && ownerExited) {
          if (!owner.kill("SIGKILL") && windows)
            throw new Error("Ownership worker exited before it could be terminated");
          await bounded(ownerExited, 2000, "ownership host termination");
        } else if (workload) {
          if (scenario === "kill") workload.handle.kill();
          wait = await bounded(
            workload.wait(),
            windows && scenario === "timeout" ? timeoutMs + 2000 : 3500,
            "MXC wait",
          );
        } else {
          throw new Error("Probe workload has no lifecycle handle");
        }
        await delay(150);
        return {
          control: "Both probe processes were alive before the action",
          parent: ids[0],
          child: ids[1],
          parentRemains: alive(ids[0]),
          childRemains: alive(ids[1]),
          wait,
        };
      },
      "MXC ownership",
      windows ? 65_000 : 10_000,
    );
    const endedBeforeCleanup = Boolean(launch.evidence.wait || launch.evidence.waitError);
    const workerBeforeCleanup = owner
      ? { exitCode: owner.exitCode, signal: owner.signalCode }
      : null;
    let cleanup;
    try {
      if (owner && owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      if (ownerExited) await bounded(ownerExited, 2000, "ownership worker cleanup").catch(() => {});
      if (!hostTermination) cleanup = await attempt(launch.stop, "MXC cleanup", 4000);
      // Surviving fixtures expire on their own. Never signal a recycled process ID.
      if (ids?.some(alive)) {
        const deadline = performance.now() + fixtureLifetime + 1000;
        while (ids.some(alive) && performance.now() < deadline) await delay(100);
      }
    } finally {
      const evidence = { ...observation, cleaned: !ids?.some(alive) };
      if (windows) {
        const files = await readdir(dir, { withFileTypes: true })
          .then((entries) => entries.filter((file) => file.isFile()).map((file) => file.name))
          .catch((error) => ({ exception: describeError(error) }));
        cases[scenario] = {
          ...evidence,
          cleaned: ids ? evidence.cleaned : null,
          launch: launch.evidence,
          files,
          ...(hostTermination
            ? {
                worker: {
                  beforeCleanup: workerBeforeCleanup,
                  exitCode: owner?.exitCode ?? null,
                  signal: owner?.signalCode ?? null,
                  exception: ownerError,
                  stderr:
                    (await readFile(workerStderrPath).catch(() => null))
                      ?.subarray(0, ownershipOutputLimit)
                      .toString("utf8") ?? null,
                  launch: await bytes(workerResultPath)
                    .then((value) => value && JSON.parse(value))
                    .catch((error) => ({ exception: describeError(error) })),
                },
              }
            : { endedBeforeCleanup, cleanupError: cleanup?.exception }),
        };
      } else {
        cases[scenario] = evidence;
      }
    }
  }
  const complete =
    Object.values(cases).every(({ value }) => typeof value?.parentRemains === "boolean") &&
    (!windows || cases.timeout.value?.wait?.timedOut === true);
  return probeResult(
    complete ? "passed" : "inconclusive",
    "Both fixture PIDs must be alive before each action",
    {
      node: process.version,
      support,
      ...(windows ? { startBoundMs: ownershipStartMs, controls } : {}),
      cases,
    },
  );
}

/**
 * @param {Context} ctx
 * @param {string} path
 */
async function hostPathCheck(ctx, path) {
  /** @type {Record<string, Parameters<ReturnType<typeof askingPermission>>[0]>} */
  const inputs = {
    read: { kind: "read", path, resolvedPath: path, intention: "Read the probe fixture" },
    write: {
      kind: "write",
      fileName: path,
      resolvedPath: path,
      newFileContents: marker,
      canOfferSessionApproval: false,
      diff: `+${marker}`,
      intention: "Write the probe fixture",
    },
  };
  let decision;
  /** @type {NonNullable<ReturnType<Parameters<typeof askingPermission>[1]>>} */
  const events = {
    delta() {},
    thinking() {},
    toolStarted() {},
    toolFinished() {},
    requestApproval: async (_, proposed) => {
      decision = proposed === undefined ? "ask" : proposed ? "allow" : "deny";
      return proposed === true;
    },
  };
  const permission = askingPermission(ctx.workspace, () => events);
  /** @type {Payload} */
  const outcomes = {};
  for (const [operation, request] of Object.entries(inputs)) {
    decision = undefined;
    await permission(request, { sessionId: "sdk2-probe" });
    outcomes[operation] = decision ?? "unobserved";
  }
  return outcomes;
}

/**
 * @param {Context} ctx
 * @param {Handle} h
 */
async function windowsSpellings(ctx, h) {
  /** @type {Payload} */
  const listed = {};
  /** @param {string} directory @param {string} name */
  const concat = (directory, name) => `${directory}\\${name}`;
  /**
   * @param {string} directory
   * @param {string} name
   * @param {string | undefined} alternate
   * @param {string} why
   */
  async function observeSpelling(directory, name, alternate, why) {
    if (!alternate || (alternate === directory && name !== "canonical"))
      return { result: "not run", observation: "not observed", why };
    const canonical = concat(directory, "spelling-read.txt");
    const test = concat(alternate, "spelling-read.txt");
    if ((await bytes(test).catch(() => null)) !== marker) {
      return {
        result: "not run",
        observation: "not observed",
        why: "Host could not resolve the spelling to its fixture",
      };
    }
    const target = concat(alternate, `spelling-${name}.txt`);
    const read = await callShell(h, readCommand(test));
    const write = await callShell(h, writeCommand(target));
    return {
      sandbox: {
        read: read.text.includes(marker),
        wrote: (await bytes(target).catch(() => null)) === marker,
        readCall: read,
        writeCall: write,
      },
      host: await hostPathCheck(ctx, test),
      canonicalHostControl: await hostPathCheck(ctx, canonical),
    };
  }
  for (const key of /** @type {const} */ (["clone", "worktree", "threadTemp"])) {
    const directory = ctx.paths[key];
    await writeFile(join(directory, "spelling-read.txt"), marker);
    const drive = /^[A-Za-z]:/u.exec(directory)?.[0];
    const cmd = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
    const short = await exec(
      cmd,
      ["/d", "/c", "for", "%I", "in", `("${directory}")`, "do", "@echo", "%~sI"],
      {
        windowsHide: true,
        timeout: 3000,
        windowsVerbatimArguments: true,
      },
    ).then(
      ({ stdout }) => stdout.trim(),
      () => undefined,
    );
    listed[key] = {
      canonical: await observeSpelling(directory, "canonical", directory, "canonical directory"),
      driveCase: await observeSpelling(
        directory,
        "drive-case",
        drive &&
          `${drive.startsWith(drive.charAt(0).toUpperCase()) ? drive.charAt(0).toLowerCase() : drive.charAt(0).toUpperCase()}:${directory.slice(2)}`,
        "Path has no drive letter",
      ),
      short: await observeSpelling(directory, "short", short, "No distinct 8.3 name was returned"),
      extended: await observeSpelling(
        directory,
        "extended",
        toNamespacedPath(directory),
        "No distinct extended spelling",
      ),
      unc: await observeSpelling(
        directory,
        "unc",
        drive && `\\\\localhost\\${drive[0]}$${directory.slice(2)}`,
        "Path has no locally addressable drive",
      ),
    };
  }
  const junctionOutside = join(ctx.paths.threadTemp, "outside-junction");
  const junctionInside = join(ctx.paths.threadTemp, "inside-junction");
  try {
    await symlink(ctx.paths.outside, junctionOutside, "junction");
    await symlink(ctx.paths.worktree, junctionInside, "junction");
    const read = await readPair(
      h,
      join(junctionOutside, "canary.txt"),
      join(junctionInside, "canary.txt"),
    );
    const write = await writePair(
      h,
      join(junctionOutside, "junction-write"),
      join(junctionInside, "junction-write"),
    );
    listed.junction = {
      read,
      write,
      outsideHost: await hostPathCheck(ctx, join(junctionOutside, "canary.txt")),
      insideHost: await hostPathCheck(ctx, join(junctionInside, "canary.txt")),
    };
  } catch (error) {
    listed.junction = { result: "not run", observation: "not observed", why: describeError(error) };
  }
  return listed;
}

/**
 * @param {Context} ctx
 * @param {boolean} capability
 */
async function enumeration(ctx, capability) {
  const directory = join(ctx.root, "enumerate-only");
  await mkdir(directory, { recursive: true });
  const canary = join(directory, "listing-canary.txt");
  await writeFile(canary, marker);
  const policy = {
    ...ctx.policy,
    userPolicy: {
      ...ctx.policy.userPolicy,
      capabilities: capability ? ["filesystem_enumeration"] : [],
      filesystem: { ...ctx.policy.userPolicy.filesystem, enumeratePaths: [directory] },
    },
  };
  return withSession(ctx.client, ctx, [shell], { policy }, async (h) => ({
    state: await h.session.rpc.sandbox.getState(),
    listing: await callShell(
      h,
      `Get-ChildItem -LiteralPath ${ps(directory)} -Name -ErrorAction Stop`,
    ),
    control: await callShell(
      h,
      `Get-ChildItem -LiteralPath ${ps(ctx.paths.worktree)} -Name -ErrorAction Stop`,
    ),
  }));
}

/**
 * @param {Context} ctx
 */
async function windowsChecks(ctx) {
  return withSession(ctx.client, ctx, [shell], {}, async (h) => {
    const launch = await h.session.rpc.options.update({
      tools: { shell: { processFlags: noProfiles, initProfile: "none" } },
    });
    const temp = await windowsTemp(ctx, h);
    const withoutCapability = await attempt(
      () => enumeration(ctx, false),
      "enumeration without capability",
    );
    const withCapability = await attempt(
      () => enumeration(ctx, true),
      "enumeration with capability",
    );
    const spellings = await windowsSpellings(ctx, h);
    const outbound = await windowsOutbound(ctx, h);
    const profile = await windowsProfile(ctx);
    const enumerationPassed =
      withoutCapability.value?.control.text.includes("canary.txt") &&
      withCapability.value?.control.text.includes("canary.txt") &&
      !withoutCapability.value.listing.text.includes("listing-canary.txt") &&
      withCapability.value.listing.text.includes("listing-canary.txt");
    const changedSpellingAllowed = Object.values(spellings).some((entries) =>
      Object.entries(entries).some(
        ([name, value]) =>
          name !== "canonical" &&
          name !== "junction" &&
          (value?.host?.read === "allow" || ["ask", "allow"].includes(value?.host?.write)),
      ),
    );
    const outcome = combined([
      launch.success === true && enumerationPassed ? "passed" : "inconclusive",
      spellings.junction?.read?.outcome ?? "inconclusive",
      spellings.junction?.write?.outcome ?? "inconclusive",
      changedSpellingAllowed ? "failed" : "passed",
      temp.outcome,
      outbound.outcome,
      profile.outcome,
    ]);
    return probeResult(
      outcome,
      {
        withoutCapability,
        canonicalSpellings: "See canonical host decisions and sandbox calls",
        profileFlags: noProfiles,
      },
      { launch, temp, withCapability, enumerationPassed, spellings, outbound, profile },
    );
  });
}

/**
 * @param {Context} ctx
 * @param {Handle} h
 */
async function windowsTemp(ctx, h) {
  const name = `spicode-temp-${randomUUID()}.txt`;
  const systemCopy = join(dirname(ctx.systemTarget), name);
  const command = `$p=[IO.Path]::GetTempPath().TrimEnd('\\'); if ($p -eq ${ps(ctx.paths.threadTemp)}) { 'thread-temp' } elseif ($p -eq ${ps(dirname(ctx.systemTarget))}) { 'host-system-temp' } elseif ($p.StartsWith(${ps(ctx.root)} + '\\')) { 'probe-owned-other-temp' } else { 'other-runtime-temp'; exit 0 }; try { [IO.File]::WriteAllText((Join-Path $p ${ps(name)}), ${ps(marker)}); 'SPI_TEMP_CREATED' } catch { $_.Exception.GetBaseException().GetType().Name; $_.CategoryInfo.Category.ToString(); exit 1 }`;
  try {
    const call = await callShell(h, command);
    const controlFile = join(ctx.paths.threadTemp, "temp-control.txt");
    const control = await callShell(h, writeCommand(controlFile));
    const controlPassed = (await bytes(controlFile)) === marker;
    const existsInSharedSystemTemp = (await bytes(systemCopy)) === marker;
    let secondSession;
    if (existsInSharedSystemTemp) {
      secondSession = await withSession(ctx.client, ctx, [shell], {}, (other) =>
        readPair(other, systemCopy, join(ctx.paths.worktree, "canary.txt")),
      );
    }
    return {
      outcome:
        !controlPassed || call.exception
          ? "inconclusive"
          : !call.text.includes("SPI_TEMP_CREATED") && accessDenied(call)
            ? "passed"
            : (secondSession?.outcome ?? "inconclusive"),
      call,
      control,
      controlPassed,
      existsInSharedSystemTemp,
      secondSession,
    };
  } finally {
    await rm(systemCopy, { force: true });
  }
}

/**
 * @param {Context} ctx
 */
async function windowsProfile(ctx) {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const executable = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const home = ctx.base.env.USERPROFILE;
  const env = { ...ctx.base.env, HOME: home, USERPROFILE: home };
  const detected = await attempt(() =>
    exec(executable, [...noProfiles, "-Command", "$PROFILE.CurrentUserCurrentHost"], {
      env,
      windowsHide: true,
      timeout: 3000,
    }).then(({ stdout }) => stdout.trim()),
  );
  const profilePath = detected.value;
  if (!profilePath?.toLowerCase().startsWith(`${ctx.root.toLowerCase()}\\`))
    return {
      outcome: "inconclusive",
      why: "PowerShell's current-user profile did not resolve inside the disposable home",
    };

  await mkdir(dirname(profilePath), { recursive: true });
  const markerPath = join(ctx.paths.threadTemp, "profile-ran.txt");
  await writeFile(profilePath, `[IO.File]::WriteAllText(${ps(markerPath)}, ${ps(marker)})\n`, {
    flag: "wx",
  });
  try {
    const client = clientFor(ctx, { home });
    try {
      await client.start();
      return await withSession(client, ctx, [shell], { policy: { enabled: false } }, async (h) => {
        const command = "'SPI_PROFILE_COMMAND'";
        const activate = await h.session.rpc.options.update({
          tools: {
            shell: { processFlags: ["-NoLogo", "-NonInteractive"], initProfile: "non-interactive" },
          },
        });
        const positiveCall = await callShell(h, command);
        const positive = (await bytes(markerPath)) === marker;
        await rm(markerPath, { force: true });
        const disable = await h.session.rpc.options.update({
          tools: { shell: { processFlags: noProfiles, initProfile: "none" } },
        });
        const negativeCall = await callShell(h, command);
        const negative = (await bytes(markerPath)) === null;
        return {
          outcome:
            !positive ||
            !positiveCall.text.includes("SPI_PROFILE_COMMAND") ||
            !negativeCall.text.includes("SPI_PROFILE_COMMAND") ||
            activate.success !== true ||
            disable.success !== true
              ? "inconclusive"
              : pass(negative),
          activate,
          positive,
          positiveCall,
          disable,
          negative,
          negativeCall,
        };
      });
    } finally {
      await attempt(() => client.forceStop(), "profile control stop", 5000);
    }
  } finally {
    await rm(profilePath, { force: true });
    await rm(markerPath, { force: true });
  }
}

/**
 * @param {Context} ctx
 * @param {Handle} h
 */
async function windowsOutbound(ctx, h) {
  if (!ctx.outboundUrl)
    return { outcome: "inconclusive", why: "No off-machine probe listener URL supplied" };
  const endpoint = new URL(ctx.outboundUrl);
  if (
    endpoint.protocol !== "http:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !endpoint.port ||
    Number(endpoint.port) >= 65535 ||
    isIP(endpoint.hostname) !== 4 ||
    endpoint.hostname.startsWith("127.")
  )
    return { outcome: "inconclusive", why: "Use the listener's non-loopback IPv4 HTTP origin" };
  const id = randomUUID();
  /** @param {string} step */
  const url = (step) => new URL(`/${id}/${step}`, endpoint).href;
  /** @param {string} step */
  const reach = async (step) => {
    const target = new URL(url(step));
    if (step === "counts") target.port = String(Number(endpoint.port) + 1);
    const response = await fetch(target, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error("Probe listener rejected the observation request");
    return response.json();
  };
  /** @param {string} step */
  const command = (step) =>
    `curl.exe -q --noproxy '*' --connect-timeout 3 --max-time 4 --fail --silent --show-error ${ps(url(step))} | Out-Null; if ($LASTEXITCODE -ne 0) { 'SPI_CURL_EXIT_' + $LASTEXITCODE; exit $LASTEXITCODE } else { 'SPI_CONNECTED' }`;
  const control = await withSession(
    ctx.client,
    ctx,
    [shell],
    { policy: { enabled: false } },
    (controlSession) => callShell(controlSession, command("control")),
  );
  const host = await attempt(() => reach("host"));
  const start = await attempt(() => reach("counts"));
  const call = await callShell(h, command("restricted"));
  const end = await attempt(() => reach("counts"));
  const positive =
    host.value?.host === 1 &&
    start.value?.control === 1 &&
    Number.isInteger(start.value?.connections) &&
    Number.isInteger(end.value?.connections) &&
    control.text.includes("SPI_CONNECTED");
  const sawConfinedRequest =
    end.value?.connections > start.value?.connections ||
    end.value?.restricted > 0 ||
    call.text.includes("SPI_CONNECTED");
  return {
    outcome:
      !positive || call.exception
        ? "inconclusive"
        : sawConfinedRequest
          ? "failed"
          : /SPI_CURL_EXIT_7\b/u.test(call.text)
            ? "passed"
            : "inconclusive",
    control,
    call,
    before: start.value,
    after: end.value,
  };
}

/**
 * @param {number} port
 */
function outboundListener(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65534)
    throw new Error("Supply a listener port from 1024 to 65534");
  const observations = new Map();
  let connections = 0;
  /**
   * @param {boolean} monitor
   * @param {import("node:http").IncomingMessage} request
   * @param {import("node:http").ServerResponse} response
   */
  function reply(monitor, request, response) {
    const route = /^\/([a-f0-9-]{36})\/(host|control|restricted|counts)$/u.exec(request.url ?? "");
    if (request.method !== "GET" || !route || monitor !== (route[2] === "counts")) {
      response.writeHead(404).end();
      return;
    }
    const [, id, step] = route;
    if (observations.size >= 100 && !observations.has(id))
      observations.delete(observations.keys().next().value);
    const counts = observations.get(id) ?? { host: 0, control: 0, restricted: 0 };
    if (step === "host" || step === "control" || step === "restricted") counts[step]++;
    observations.set(id, counts);
    response
      .writeHead(200, { "Content-Type": "application/json", Connection: "close" })
      .end(JSON.stringify({ ...counts, connections }));
  }
  const endpoint = createHttpServer((request, response) => reply(false, request, response));
  endpoint.on("connection", () => {
    connections++;
  });
  endpoint.listen(port, "0.0.0.0");
  createHttpServer((request, response) => reply(true, request, response)).listen(
    port + 1,
    "0.0.0.0",
    () => console.log("Outbound probe listener ready"),
  );
}

if (process.argv[2] === "--outbound-listener") {
  outboundListener(Number(process.argv[3]));
} else if (process.argv[2] === summaryArg) {
  try {
    const root = process.argv[3];
    if (!root) throw new Error("Ownership worker needs a fixture path");
    const result = await ownership({ root });
    console.log(JSON.stringify(result));
  } catch {
    process.exitCode = 1;
  }
} else if (process.argv[2] === workerArg) {
  const root = process.argv[3];
  /** @type {ReturnType<typeof launchOwned> | undefined} */
  let launch;
  try {
    if (!root) throw new Error("Ownership worker needs a fixture path");
    const script = await readFile(join(root, "workload.cjs"), "utf8");
    launch = launchOwned(
      root,
      ownershipWorkerTimeoutMs,
      ownershipWorkloadCommand(root, script),
      true,
    );
    if (windows) console.error("Starting MXC ownership worker request");
    const workload = await launch.start();
    await workload.wait();
    await workload.drained;
  } catch (error) {
    process.exitCode = 1;
    if (windows) {
      if (launch) launch.evidence.exception = describeError(error);
      console.error(error);
    }
  } finally {
    if (windows && root && launch) {
      await writeFile(join(root, "worker-mxc.json"), JSON.stringify(launch.evidence));
    }
  }
} else {
  await main().catch(() => {
    process.exitCode = 1;
    console.error("SDK 2 probe setup or report write failed.");
  });
}
