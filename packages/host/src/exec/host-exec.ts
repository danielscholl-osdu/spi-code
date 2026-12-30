// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile, spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import {
  type Exec,
  type ExecOptions,
  type ExecOutput,
  type ExecResult,
  execOutputDelivery,
  execRedactor,
  jsonResult,
  textResult,
} from "@spi-code/core";
import { windowsSystemRoot } from "@spi-code/tools";
import {
  createManagedToolEnvironment,
  type ManagedToolEnvironmentOptions,
} from "../env/tool-environment.js";
import { admitTool, leaveRunning, plainOutput } from "./gh-processes.js";
import { failureText } from "./live-redactor.js";

export interface HostExecLog {
  cmd: string;
  args: string[];
  stderr: string;
  exit: number | null;
  error?: string;
}

export interface HostExecOptions extends Omit<ManagedToolEnvironmentOptions, "platform"> {
  log?: (entry: HostExecLog) => void;
}

const PIPE_GRACE_MS = 1000;

export function taskkillCommand(env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(windowsSystemRoot(env), "System32", "taskkill.exe");
}

export interface HostExecRawOutput extends Omit<ExecOutput, "stdout"> {
  stdout: Buffer;
}

export async function killTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    const taskkill = taskkillCommand();
    try {
      await promisify(execFile)(taskkill, ["/pid", String(pid), "/T", "/F"], {
        timeout: 5000,
        windowsHide: true,
      });
    } catch (error) {
      // 128: the process exited on its own before taskkill reached it.
      if (!(error instanceof Error) || !("code" in error) || error.code !== 128) throw error;
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
  }
}

export class HostExec implements Exec {
  constructor(private readonly options: HostExecOptions) {}

  async runText(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult<string>> {
    return textResult(await this.run(cmd, args, opts), opts, failureText);
  }

  async runJSON<T = unknown>(
    cmd: string,
    args: string[],
    opts: ExecOptions = {},
  ): Promise<ExecResult<T>> {
    return jsonResult<T>(await this.runText(cmd, args, opts));
  }

  // Can also be passed to core's RecordingExec.
  readonly run = async (cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecOutput> =>
    (await this.#run(cmd, args, opts, false)) as ExecOutput;

  readonly runRaw = async (
    cmd: string,
    args: string[],
    opts: ExecOptions = {},
  ): Promise<HostExecRawOutput> => (await this.#run(cmd, args, opts, true)) as HostExecRawOutput;

  readonly #run = async (
    cmd: string,
    args: string[],
    opts: ExecOptions,
    raw: boolean,
  ): Promise<ExecOutput | HostExecRawOutput> => {
    const inherited = {
      ...(this.options.env ?? process.env),
      ...plainOutput(cmd),
      ...opts.env,
    };
    const credential = opts.credential?.env();
    const secrets = Object.fromEntries(
      Object.entries({ ...inherited, ...credential }).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    const safe = execRedactor(opts, secrets);
    const timeoutMs = opts.timeoutMs ?? 30_000;
    let output: ExecOutput | HostExecRawOutput;
    let started = false;
    try {
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
        throw new Error("Invalid command timeout.");
      }
      if (opts.signal?.aborted) throw new Error("Command aborted.");
      const env = await createManagedToolEnvironment({ ...this.options, env: inherited });
      await Promise.all([
        mkdir(join(this.options.appData, "kube"), { recursive: true }),
        mkdir(join(this.options.appData, "azure"), { recursive: true }),
      ]);
      if (opts.signal?.aborted) throw new Error("Command aborted.");
      const tool = await admitTool(
        cmd,
        args,
        timeoutMs,
        opts.signal,
        opts.mayBeEnded || !!credential,
      );
      output = await new Promise<ExecOutput | HostExecRawOutput>((resolve) => {
        const child = tool.spawn(() => {
          const childEnv = { ...env, ...tool.env, ...credential };
          const program = tool.program(cmd, childEnv, opts.cwd ?? process.cwd());
          const made = spawn(program.command, args, {
            detached: process.platform !== "win32",
            windowsHide: true,
            ...tool.options,
            env: program.env,
            cwd: opts.cwd,
            shell: false,
            stdio: ["pipe", "pipe", "pipe"],
          });
          started = made.pid !== undefined;
          return made;
        });
        const stdoutDecoder = new StringDecoder("utf8");
        const stdoutBytes: Buffer[] = [];
        let stdout = "";
        let stderr = "";
        let error: string | undefined;
        let interrupted = false;
        // What it had exited with when it was ended: Windows then reports a code that the ending gave it.
        let leftExit: number | null = null;
        let settled = false;
        let termination: Promise<void> | undefined;
        const delivery = execOutputDelivery(opts, secrets);
        const finish = (exit: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", abort);
          try {
            delivery.finish(interrupted ? "interrupted" : undefined);
          } catch (failure) {
            error ??= safe(String(failure));
          }
          const common = {
            stderr: interrupted ? delivery.snapshot(stderr) : safe(stderr),
            exit: interrupted ? leftExit : started ? exit : null,
            ...(error === undefined ? {} : { error }),
            ...(started ? {} : { notStarted: true as const }),
            ...(interrupted ? { snapshot: true as const } : {}),
          };
          resolve(
            raw
              ? { ...common, stdout: Buffer.concat(stdoutBytes) }
              : {
                  ...common,
                  // An interrupted command's output is cut, so it leaves the same snapshot it delivered.
                  stdout: interrupted ? delivery.snapshot(stdout) : stdout,
                },
          );
        };
        const fail = (message: string) => {
          if (settled) return;
          if (!interrupted) leftExit = child.exitCode;
          interrupted = true;
          error ??= safe(message);
          if (tool.leave) {
            leaveRunning(child);
            finish(child.exitCode);
            stdoutBytes.length = 0;
            stdout = stderr = "";
            return;
          }
          if (child.pid !== undefined && termination === undefined) {
            termination = killTree(child.pid)
              .catch((failure: unknown) => {
                error = `${error} Process-tree termination failed: ${safe(String(failure))}`;
                child.kill("SIGKILL");
              })
              .then(() => {
                // A descendant outside the process group can still hold the pipes open,
                // so the result cannot wait for them to close.
                child.stdout.destroy();
                child.stderr.destroy();
                setTimeout(() => finish(child.exitCode), PIPE_GRACE_MS).unref();
              });
          }
        };
        const timer = setTimeout(() => {
          fail(`Command timed out after ${timeoutMs}ms.`);
        }, tool.timeoutMs);
        const abort = () => fail("Command aborted.");
        opts.signal?.addEventListener("abort", abort, { once: true });
        if (opts.signal?.aborted) abort();
        const deliver = (stream: "stdout" | "stderr", chunk: string) => {
          try {
            delivery.push(stream, chunk);
          } catch (failure) {
            fail(String(failure));
          }
        };
        child.on("error", (failure) => {
          error ??= safe(failure.message);
          if (!child.stdout) finish(null);
        });
        // With no file descriptor left the child has no pipes, and only its error arrives.
        if (!child.stdout) return;
        child.stdout.on("data", (chunk: Buffer) => {
          if (settled) return;
          stdoutBytes.push(Buffer.from(chunk));
          const text = stdoutDecoder.write(chunk);
          stdout += text;
          deliver("stdout", text);
        });
        child.stdout.on("end", () => {
          if (settled) return;
          const text = stdoutDecoder.end();
          stdout += text;
          deliver("stdout", text);
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          if (settled) return;
          stderr += chunk;
          deliver("stderr", chunk);
        });
        child.stdout.on("error", (failure) => fail(failure.message));
        child.stderr.on("error", (failure) => fail(failure.message));
        child.stdin.on("error", (failure: NodeJS.ErrnoException) => {
          if (failure.code !== "EPIPE") fail(failure.message);
        });
        child.on("exit", () => {
          if (settled && tool.leave) return;
          try {
            opts.onExit?.();
          } catch (failure) {
            error ??= safe(String(failure));
          }
        });
        child.on("close", async (exit) => {
          clearTimeout(timer);
          await termination;
          finish(exit);
        });
        child.stdin.end(opts.stdin);
      });
    } catch (error) {
      const failed = {
        stderr: "",
        exit: null,
        error: safe(error instanceof Error ? error.message : String(error)),
        ...(started ? {} : { notStarted: true as const }),
      };
      output = raw ? { ...failed, stdout: Buffer.alloc(0) } : { ...failed, stdout: "" };
    }
    this.options.log?.({
      cmd: safe(cmd),
      args: args.map(safe),
      stderr: output.stderr,
      exit: output.exit,
      ...(output.error === undefined ? {} : { error: output.error }),
    });
    return output;
  };
}
