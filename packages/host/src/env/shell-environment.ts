// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT
//
// Copyright (c) 2026 T3 Tools Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import { spawn } from "node:child_process";
import { userInfo } from "node:os";
import { basename } from "node:path";
import { admitTool, leaveRunning } from "../exec/gh-processes.js";

const pathStart = "__SPICODE_ENV_PATH_START__";
const pathEnd = "__SPICODE_ENV_PATH_END__";
const tokenNames = ["GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN"] as const;
const ghOverrideNames = [
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_HOST",
  "GH_CONFIG_DIR",
];
type TokenName = (typeof tokenNames)[number];
type Failure = "failed" | "timeout" | "invalid-output" | "output-limit";

export interface LoginShellPathOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly shells?: readonly string[];
  readonly timeoutMs?: number;
}

export interface LoginShellPath {
  readonly path: string;
  readonly captured: boolean;
  readonly failures: readonly Failure[];
}

export interface ToolEnvironmentOptions {
  readonly toolsDir: string;
  readonly capturedPath: string;
  readonly kubeconfig: string;
  readonly azureConfigDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly configuredTokens?: Partial<Record<TokenName, string>>;
}

function isGuardBypass(name: string): boolean {
  const components = name.toUpperCase().split("_");
  return (
    components.includes("GUARD") &&
    components.some((component) => ["SKIP", "BYPASS", "DISABLE"].includes(component))
  );
}

export function scrubEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name, value]) => {
      const upper = name.toUpperCase();
      return (
        value !== undefined &&
        !tokenNames.some((token) => upper === token) &&
        !ghOverrideNames.includes(upper) &&
        !isGuardBypass(name)
      );
    }),
  );
}

export function readPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (platform === "win32") {
    const name = Object.keys(env)
      .sort()
      .find((name) => name.toUpperCase() === "PATH");
    return name === undefined ? undefined : env[name];
  }
  return env.PATH ?? env.Path ?? env.path;
}

export function mergePaths(platform: NodeJS.Platform, ...paths: (string | undefined)[]): string {
  const delimiter = platform === "win32" ? ";" : ":";
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (!path || /[\r\n\0]/u.test(path)) continue;
    for (const entry of path.split(delimiter)) {
      const trimmed = entry.trim();
      const value = platform === "win32" ? trimmed.replaceAll('"', "") : trimmed;
      const key = platform === "win32" ? value.toLowerCase() : value;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      entries.push(value);
    }
  }
  return entries.join(delimiter);
}

export function parseLoginShellPath(output: string): string | undefined {
  const start = output.indexOf(pathStart);
  if (start < 0) return undefined;
  const valueStart = start + pathStart.length;
  const end = output.indexOf(pathEnd, valueStart);
  if (end < 0) return undefined;
  const path = output
    .slice(valueStart, end)
    .replace(/^\r?\n/u, "")
    .replace(/\r?\n$/u, "");
  return path?.trim() && !/[\r\n\0]/u.test(path) ? path : undefined;
}

function captureCommand(shell: string): string {
  if (basename(shell).toLowerCase().startsWith("nu")) {
    const value =
      "if $env.PATH? == null { '' } else if " +
      "$env.ENV_CONVERSIONS?.PATH?.to_string? != null { " +
      "$env.PATH | do $env.ENV_CONVERSIONS.PATH.to_string $env.PATH " +
      "} else if ($env.PATH? | describe | str starts-with 'list') { " +
      "$env.PATH | each {|p| if ($p | str starts-with '~') { " +
      "$p | path expand --no-symlink } else { $p } } | str join (char esep) " +
      "} else { $env.PATH? | default '' }";
    return `print '${pathStart}'; print (${value}); print '${pathEnd}'`;
  }
  return `printf '%s\\n' '${pathStart}'; printenv PATH || true; printf '%s\\n' '${pathEnd}'`;
}

function loginShells(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  let userShell: string | undefined;
  try {
    userShell = userInfo().shell ?? undefined;
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ERR_SYSTEM_ERROR") {
      throw new Error("Could not determine the login shell.");
    }
  }
  return [
    ...new Set(
      [env.SHELL, userShell, platform === "darwin" ? "/bin/zsh" : "/bin/bash"].flatMap((shell) =>
        shell?.trim() ? [shell.trim()] : [],
      ),
    ),
  ];
}

class CommandError extends Error {
  constructor(readonly reason: Failure) {
    super(`Environment command ${reason}.`);
  }
}

async function commandOutput(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error("Invalid command timeout.");
  }
  const tool = await admitTool(command, args, timeoutMs);
  return new Promise((resolve, reject) => {
    const child = tool.spawn(() => {
      try {
        return spawn(command, args, {
          detached: process.platform !== "win32",
          windowsHide: true,
          ...tool.options,
          env: { ...env, ...tool.env },
          shell: false,
          stdio: ["ignore", "pipe", "ignore"],
        });
      } catch {
        // Node validation errors can include an environment value.
        throw new CommandError("failed");
      }
    });
    let output = "";
    let bytes = 0;
    let settled = false;
    const terminate = () => {
      if (process.platform !== "win32" && child.pid !== undefined) {
        try {
          // Kill the probe's group too: shell descendants can keep stdout open.
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") {
            child.kill("SIGKILL");
          }
        }
      } else {
        child.kill("SIGKILL");
      }
      child.stdout?.destroy();
    };
    const fail = (reason: Failure) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      output = "";
      if (tool.leave) leaveRunning(child);
      else terminate();
      reject(new CommandError(reason));
    };
    const timer = setTimeout(() => fail("timeout"), tool.timeoutMs);
    child.on("error", () => fail("failed"));
    // With no file descriptor left the child has no pipe, and only its error arrives.
    if (!child.stdout) return;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1024 * 1024) {
        fail("output-limit");
      } else {
        output += chunk;
      }
    });
    child.stdout.on("error", () => fail("failed"));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) return fail("failed");
      settled = true;
      clearTimeout(timer);
      resolve(output);
      output = "";
    });
  });
}

export async function captureLoginShellPath(
  options: LoginShellPathOptions = {},
): Promise<LoginShellPath> {
  const platform = options.platform ?? process.platform;
  const env = scrubEnvironment(options.env ?? process.env);
  const baseline =
    mergePaths(platform, readPath(env, platform)) || (platform === "win32" ? "" : "/usr/bin:/bin");
  const failures: Failure[] = [];
  if (platform === "win32") return { path: baseline, captured: false, failures };
  for (const shell of options.shells ?? loginShells(platform, env)) {
    try {
      const output = await commandOutput(
        shell,
        ["-ilc", captureCommand(shell)],
        env,
        options.timeoutMs ?? 5000,
      );
      const path = parseLoginShellPath(output);
      const captured = mergePaths(platform, path);
      if (captured) {
        return { path: mergePaths(platform, captured, baseline), captured: true, failures };
      }
      failures.push("invalid-output");
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      failures.push(error.reason);
    }
  }
  return { path: baseline, captured: false, failures };
}

function captureFailed({ captured, failures }: LoginShellPath): boolean {
  return !captured && failures.length > 0;
}

/** Holders read `path` on every use: a check in Settings replaces the value of a failed capture. */
export class LoginPath {
  #value: LoginShellPath | undefined;
  #running: Promise<void> | undefined;

  constructor(
    private readonly capture: () => Promise<LoginShellPath>,
    private readonly log: (message: string) => void,
  ) {}

  get path(): string {
    if (!this.#value) throw new Error("The login-shell PATH was not captured.");
    return this.#value.path;
  }

  async ready(): Promise<void> {
    if (!this.#value) await this.#read();
  }

  /** Captures again after a failure; a capture that worked is kept. */
  async retry(): Promise<void> {
    if (!this.#value || captureFailed(this.#value)) await this.#read();
  }

  #read(): Promise<void> {
    this.#running ??= this.capture()
      .then((value) => {
        this.#value = value;
        if (captureFailed(value))
          this.log(
            `Could not read PATH from the login shell (${value.failures.join(", ")}). Tools it adds are missing until a check in Settings reads it.`,
          );
      })
      .finally(() => {
        this.#running = undefined;
      });
    return this.#running;
  }
}

export function buildToolEnvironment(options: ToolEnvironmentOptions): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const env = scrubEnvironment(options.env ?? process.env);
  for (const name of Object.keys(env)) {
    if (["PATH", "KUBECONFIG", "AZURE_CONFIG_DIR"].includes(name.toUpperCase())) delete env[name];
  }
  env.PATH = mergePaths(platform, options.toolsDir, options.capturedPath);
  env.KUBECONFIG = options.kubeconfig;
  env.AZURE_CONFIG_DIR = options.azureConfigDir;
  for (const name of tokenNames) {
    const value = options.configuredTokens?.[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

export async function ghAuthToken(
  env: NodeJS.ProcessEnv,
  options: { readonly timeoutMs?: number; readonly hostname?: string } = {},
): Promise<string> {
  let output: string;
  try {
    const toolEnv = Object.fromEntries(
      Object.entries(env).filter(([name]) => !isGuardBypass(name)),
    );
    output = await commandOutput(
      "gh",
      ["auth", "token", "--hostname", options.hostname || "github.com"],
      toolEnv,
      options.timeoutMs ?? 5000,
    );
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    throw new Error(
      error.reason === "timeout" ? "gh auth token timed out." : "gh auth token failed.",
    );
  }
  const token = output.trim();
  if (!token) throw new Error("gh auth token returned no token.");
  return token;
}
