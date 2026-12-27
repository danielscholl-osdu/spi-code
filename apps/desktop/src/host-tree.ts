// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import { posix, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  HOST_KILL_WAIT_MS,
  HOST_STOP_GRACE_MS,
  LEAVE_WAIT_MS,
  leaseReleaseWaitMs,
} from "./lifecycle.js";

/** Windows PowerShell's one process enumeration takes up to about 2 s cold (docs/notes/spicode-agas-windows-capture.md). */
export const DESCENDANT_CAPTURE_MS = 3000;
/** The identity query just before a kill: 600 to 1160 ms on Windows, so a hard kill never leaves it short. */
export const DESCENDANT_IDENTIFY_MS = 1200;
/** One `taskkill /F`: 170 to 280 ms on Windows. */
export const DESCENDANT_KILL_MS = 300;
export const DESCENDANT_REAP_MS = DESCENDANT_IDENTIFY_MS + DESCENDANT_KILL_MS;
/** Capture, the host's grace and kill wait, then the reap's own wait; the reap never extends it. */
export const QUIT_BUDGET_MS =
  DESCENDANT_CAPTURE_MS + HOST_STOP_GRACE_MS + HOST_KILL_WAIT_MS + DESCENDANT_REAP_MS;
/** Three attempts and their backoff fit the 30 s listener scan. */
const WINDOWS_PROCESS_QUERY_ATTEMPT_MS = 10_000;
/**
 * Quit's configured shutdown budget: the window's acknowledgement, the host tree's budget, then
 * the lease release's wait. It excludes macOS's 5000 ms busy timeout, which bounds a competing
 * lock on the release there, as it did before the Windows `-shm` wait.
 */
export function quitWorstCaseMs(platform: NodeJS.Platform = process.platform): number {
  return LEAVE_WAIT_MS + QUIT_BUDGET_MS + leaseReleaseWaitMs(platform);
}

export interface ExecResult {
  status: number;
  stdout: string;
  stderr: string;
  pid?: number | undefined;
}

export type Exec = (file: string, args: readonly string[], timeout: number) => Promise<ExecResult>;

/** A program under System32, so a same-named file earlier on PATH never runs; C:\Windows unless SystemRoot names a drive. */
export function system32(program: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot;
  return win32.join(
    root && /^[A-Za-z]:[\\/]/.test(root) ? root : String.raw`C:\Windows`,
    "System32",
    program,
  );
}

export async function queryWindowsProcesses(
  exec: Exec,
  script: string,
  remaining: () => number,
  sleep: (ms: number) => Promise<unknown> = (ms) => delay(ms),
): Promise<ExecResult & { processQueryAttempts: number }> {
  const errors: unknown[] = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    let timeout: number;
    try {
      timeout = Math.min(WINDOWS_PROCESS_QUERY_ATTEMPT_MS, remaining());
    } catch (error) {
      if (!errors.length) throw error;
      break;
    }
    try {
      const result = await exec(
        system32(String.raw`WindowsPowerShell\v1.0\powershell.exe`),
        ["-NoProfile", "-NonInteractive", "-Command", script],
        timeout,
      );
      if (result.status !== 0) throw new Error(`Process query failed: ${result.stderr.trim()}`);
      return { ...result, processQueryAttempts: attempt };
    } catch (error) {
      errors.push(error);
      if (attempt === 3) break;
      try {
        if (remaining() <= 250) break;
      } catch {
        break;
      }
      await sleep(250);
    }
  }
  const details = errors
    .map((error) => {
      const signal =
        error && typeof error === "object" && "signal" in error ? ` (signal ${error.signal})` : "";
      return `${error instanceof Error ? error.message : String(error)}${signal}`;
    })
    .join("; ");
  throw new AggregateError(
    errors,
    `Windows process query failed after ${errors.length} attempts: ${details}`,
  );
}

function commandEnvironment(): NodeJS.ProcessEnv {
  const { LC_ALL: _, ...env } = process.env;
  // English lstart day and month names, with command text kept as UTF-8 rather than vis-encoded.
  // UTC, because local time repeats an hour when clocks go back.
  return { ...env, LC_CTYPE: "UTF-8", LC_TIME: "C", TZ: "UTC0" };
}

export const execText: Exec = (file, args, timeout) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [...args],
      {
        encoding: "utf8",
        timeout,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        env: commandEnvironment(),
      },
      (error, stdout, stderr) => {
        if (!error) resolve({ status: 0, stdout, stderr, pid: child.pid });
        else if (typeof error.code === "number" && !error.killed && !error.signal)
          resolve({ status: error.code, stdout, stderr, pid: child.pid });
        else reject(error);
      },
    );
    child.stdin?.end();
  });

/** A pid with its start time, so a pid reused by an unrelated process never matches. */
export interface ProcessIdentity {
  pid: number;
  started: string;
}

/** A descendant with what decides whether quit may end it. */
export interface HostDescendant extends ProcessIdentity {
  ppid: number;
  /** Named gh or glab, which both store a refreshed sign-in. */
  gh: boolean;
}

/** A gh or glab the host said it started: when it started and ended, by its clock, and whether ending it is safe. */
export interface GhProcess {
  pid: number;
  started: number;
  ended?: number;
  mayBeEnded: boolean;
}

export type Identify = (pids: readonly number[], timeoutMs: number) => Promise<Map<number, string>>;

interface TreeOptions {
  platform?: NodeJS.Platform;
  exec?: Exec;
  now?(): number;
  sleep?(ms: number): Promise<unknown>;
}

function pids(text: string): number[] {
  return text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number)
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0);
}

function windowsIdentities(text: string): ProcessIdentity[] {
  return text
    .split(/[\s,]+/)
    .map((pair) => /^(\d+):(\d+)$/.exec(pair))
    .filter((match) => match !== null)
    .map(([, pid, started]) => ({ pid: Number(pid), started: started ?? "" }));
}

function windowsDescendants(text: string): HostDescendant[] {
  return [...text.matchAll(/(\d+):(\d+):(\d+):(True|False)/g)].map(
    ([, pid, started = "", ppid, gh]) => ({
      pid: Number(pid),
      started,
      ppid: Number(ppid),
      gh: gh === "True",
    }),
  );
}

/** Rows of a pid, the parent and command when asked for, and lstart, which is always five words. */
function posixRows(text: string): HostDescendant[] {
  return text.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)(?:\s+(\d+))?\s+([A-Z]\S*(?:\s+\S+){4})(?:\s+(\S.*?))?\s*$/.exec(line);
    if (!match) return [];
    const [, pid, ppid, started = "", command = ""] = match;
    return [
      {
        pid: Number(pid),
        ppid: Number(ppid),
        started,
        gh: ["gh", "glab"].includes(posix.basename(command)),
      },
    ];
  });
}

const windowsIdentity = '"$($_.ProcessId):$($_.CreationDate.ToFileTimeUtc())"';

/** Reads the start time of each pid that is still running; a pid that is gone has no entry. */
export function identifyProcesses({
  platform = process.platform,
  exec = execText,
  now = () => performance.now(),
  sleep = (ms) => delay(ms),
}: TreeOptions = {}): Identify {
  return async (targets, timeoutMs) => {
    if (!targets.length) return new Map();
    if (platform === "win32") {
      const filter = targets.map((pid) => `ProcessId=${pid}`).join(" OR ");
      const script = [
        '$ErrorActionPreference = "Stop"',
        `(@(Get-CimInstance Win32_Process -Filter "${filter}") | ForEach-Object { ${windowsIdentity} }) -join ","`,
      ].join("\n");
      const deadline = now() + timeoutMs;
      const remaining = () => {
        const left = Math.floor(deadline - now());
        if (left <= 0) throw new Error(`Process query exceeded ${timeoutMs} ms`);
        return left;
      };
      const result = await queryWindowsProcesses(exec, script, remaining, sleep);
      return new Map(windowsIdentities(result.stdout).map(({ pid, started }) => [pid, started]));
    }
    const result = await exec("ps", ["-o", "pid=,lstart=", "-p", targets.join(",")], timeoutMs);
    if (result.status === 1 && !result.stdout.trim()) return new Map();
    if (result.status !== 0) throw new Error(`ps failed: ${result.stderr.trim()}`);
    return new Map(posixRows(result.stdout).map(({ pid, started }) => [pid, started]));
  };
}

/** Walks down from the host only, so the host must still be alive: orphans lose their parent. */
export async function captureDescendants(
  root: number,
  {
    platform = process.platform,
    exec = execText,
    now = () => performance.now(),
    sleep = (ms) => delay(ms),
    timeoutMs = DESCENDANT_CAPTURE_MS,
  }: TreeOptions & { timeoutMs?: number } = {},
): Promise<HostDescendant[]> {
  if (!Number.isSafeInteger(root) || root <= 0) throw new Error(`Invalid host pid: ${root}`);
  const deadline = now() + timeoutMs;
  const remaining = () => {
    const left = Math.floor(deadline - now());
    if (left <= 0) throw new Error(`Host descendants not captured within ${timeoutMs} ms`);
    return left;
  };
  if (platform === "win32") {
    // Each CIM query costs as much as a full enumeration, so the tree is read once and walked here.
    // Windows keeps a dead parent's id on its children, so a reused id must not adopt older processes.
    const script = [
      '$ErrorActionPreference = "Stop"',
      "$queue = @()",
      "$children = @{}",
      "foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name) {",
      `  if ($p.ProcessId -eq ${root}) { $queue = @($p) }`,
      "  elseif ($p.ProcessId -ne $p.ParentProcessId) { $children[$p.ParentProcessId] += @($p) }",
      "}",
      "$found = @()",
      "while ($queue.Count) {",
      "  $next = @()",
      "  foreach ($p in $queue) {",
      "    if ($children.ContainsKey($p.ProcessId)) {",
      "      $next += @($children[$p.ProcessId] | Where-Object { $_.CreationDate -ge $p.CreationDate })",
      "    }",
      "  }",
      "  $found += $next",
      "  $queue = $next",
      "}",
      `($found | ForEach-Object { ${windowsIdentity} + ":$($_.ParentProcessId):$($_.Name -in 'gh.exe', 'glab.exe')" }) -join ","`,
    ].join("\n");
    const result = await queryWindowsProcesses(exec, script, remaining, sleep);
    return windowsDescendants(result.stdout);
  }
  const found: number[] = [];
  let frontier = [root];
  while (frontier.length) {
    const next: number[] = [];
    for (const parent of frontier) {
      const result = await exec("pgrep", ["-P", String(parent)], remaining());
      if (result.status === 1) continue;
      if (result.status !== 0) throw new Error(`pgrep failed: ${result.stderr.trim()}`);
      next.push(...pids(result.stdout).filter((pid) => !found.includes(pid) && pid !== root));
    }
    found.push(...next);
    frontier = next;
  }
  if (!found.length) return [];
  // One ps call reads each start time with its parent, so a pid reused since pgrep is dropped.
  const result = await exec(
    "ps",
    ["-o", "pid=,ppid=,lstart=,comm=", "-p", [root, ...found].join(",")],
    remaining(),
  );
  if (result.status !== 0 && result.status !== 1)
    throw new Error(`ps failed: ${result.stderr.trim()}`);
  const rows = posixRows(result.stdout);
  const tree = new Set([root]);
  const descendants: HostDescendant[] = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) {
      if (tree.has(row.pid) || !tree.has(row.ppid)) continue;
      tree.add(row.pid);
      descendants.push(row);
      grew = true;
    }
  }
  return descendants;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Kills each recorded process whose identity still matches, read just before the kill, and
 * returns the ones still running as themselves once the wait ends. A pid that is gone or now
 * belongs to another process is never signalled.
 */
export async function reapProcesses(
  targets: readonly ProcessIdentity[],
  {
    platform = process.platform,
    exec = execText,
    now = () => performance.now(),
    identify = identifyProcesses({ platform, exec }),
    kill = platform === "win32"
      ? async (pid: number, timeoutMs: number) => {
          await exec(system32("taskkill.exe"), ["/pid", String(pid), "/F"], timeoutMs);
        }
      : (pid: number) => {
          process.kill(pid, "SIGKILL");
        },
    alive = isAlive,
    sleep = (ms: number) => delay(ms),
    waitMs = DESCENDANT_REAP_MS,
    spared = () => new Set<number>(),
  }: TreeOptions & {
    identify?: Identify;
    kill?(pid: number, timeoutMs: number): void | Promise<void>;
    alive?(pid: number): boolean;
    sleep?(ms: number): Promise<unknown>;
    waitMs?: number;
    /** Asked just before the kill, so what the host said while it stopped still counts. */
    spared?(): ReadonlySet<number>;
  } = {},
): Promise<ProcessIdentity[]> {
  const deadline = now() + waitMs;
  const remaining = (reserve = 0) => Math.max(1, Math.floor(deadline - now() - reserve));
  const unchanged = async (list: readonly ProcessIdentity[], reserve = 0) => {
    const running = list.filter(({ pid }) => alive(pid));
    if (!running.length) return [];
    const current = await identify(
      running.map(({ pid }) => pid),
      remaining(reserve),
    );
    return running.filter(({ pid, started }) => current.get(pid) === started);
  };
  const running = await unchanged(targets, DESCENDANT_KILL_MS);
  const left = spared();
  const confirmed = running.filter(({ pid }) => !left.has(pid));
  await Promise.all(
    confirmed.map(async ({ pid }) => {
      try {
        await kill(pid, remaining());
      } catch {}
    }),
  );
  let survivors = confirmed;
  try {
    survivors = await unchanged(survivors);
    while (survivors.length && now() < deadline) {
      await sleep(25);
      survivors = await unchanged(survivors);
    }
  } catch {}
  return survivors;
}

const GH_START_TOLERANCE_MS = 2000;

/** A process's start, as a FILETIME or as ps prints it in UTC, on the host's clock. */
function startedAt(started: string): number {
  return /^\d+$/.test(started)
    ? Number(BigInt(started) / 10_000n - 11_644_473_600_000n)
    : Date.parse(`${started} UTC`);
}

/**
 * Each gh or glab the host itself runs, with its children: ended while it stores a refreshed sign-in, it
 * loses it (docs/notes/gh-sign-in.md). A gh with another parent is a thread's or Git's. A report
 * outlives its process, whose children may still run, but not for a later process in the same pid.
 */
export function hostGhPids(
  hostPid: number,
  descendants: readonly HostDescendant[],
  reported: ReadonlyMap<unknown, GhProcess>,
): Set<number> {
  const spared = new Set<number>();
  for (const { pid, ppid, started, gh } of descendants) {
    const start = startedAt(started);
    const report = [...reported.values()].find(
      (one) =>
        one.pid === pid &&
        Math.abs(start - one.started) <= GH_START_TOLERANCE_MS &&
        start < (one.ended ?? Number.POSITIVE_INFINITY),
    );
    if (spared.has(ppid) || (ppid === hostPid && (report ? !report.mayBeEnded : gh)))
      spared.add(pid);
  }
  return spared;
}

/**
 * Captures the host's descendants before stopping it, then kills any that outlive it, whether the
 * host exited on SIGTERM, a hard kill or Electron's own termination. The reap gets what is left of
 * the quit budget. Survivors are logged rather than thrown: they never held the run store, so they
 * do not block lease release.
 */
export async function stopHostTree(
  hostPid: number | undefined,
  stop: () => Promise<void>,
  {
    capture = captureDescendants,
    reap = (targets, waitMs, spared) => reapProcesses(targets, { waitMs, spared }),
    log = console.warn,
    now = () => performance.now(),
    reported = new Map(),
  }: {
    capture?(pid: number): Promise<HostDescendant[]>;
    reap?(
      targets: readonly HostDescendant[],
      waitMs: number,
      spared: () => ReadonlySet<number>,
    ): Promise<ProcessIdentity[]>;
    log?(message: string): void;
    now?(): number;
    reported?: ReadonlyMap<unknown, GhProcess> | undefined;
  } = {},
): Promise<void> {
  const started = now();
  let descendants: HostDescendant[] = [];
  if (hostPid !== undefined) {
    try {
      descendants = await capture(hostPid);
    } catch (error) {
      log(`Host descendants not captured: ${error instanceof Error ? error.message : error}`);
    }
  }
  try {
    await stop();
  } finally {
    if (hostPid !== undefined && descendants.length) {
      try {
        const waitMs = QUIT_BUDGET_MS - (now() - started);
        if (waitMs <= 0) {
          log(
            `Host descendants not reaped: the ${QUIT_BUDGET_MS} ms quit budget is spent (${descendants.map(({ pid }) => pid).join(", ")})`,
          );
        } else {
          const survivors = await reap(descendants, waitMs, () =>
            hostGhPids(hostPid, descendants, reported),
          );
          if (survivors.length)
            log(`Host descendants survived quit: ${survivors.map(({ pid }) => pid).join(", ")}`);
        }
      } catch (error) {
        log(`Host descendants not reaped: ${error instanceof Error ? error.message : error}`);
      }
    }
  }
}
