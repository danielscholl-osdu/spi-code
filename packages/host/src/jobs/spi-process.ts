// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import {
  type CheckRead,
  type JobEnding,
  type JobResult,
  JobResultSchema,
  type JobStream,
} from "@spi-code/contracts";
import { windowsSystemRoot } from "@spi-code/tools";
import { mergePaths, readPath, scrubEnvironment } from "../env/shell-environment.js";
import { killTree } from "../exec/host-exec.js";
import { liveText, profiles } from "../exec/live-redactor.js";
import type { JobOutput } from "./job-output.js";

const JSON_LIMIT = 64 * 1024;
const LOG_LIMIT = 64 * 1024 * 1024;

/** The operator's environment and sign-ins, without what the app's own processes were given. */
export function commandEnvironment(
  env: NodeJS.ProcessEnv,
  capturedPath?: string,
): NodeJS.ProcessEnv {
  const platform = process.platform;
  const clean = Object.fromEntries(
    Object.entries(scrubEnvironment(env)).filter(
      ([name]) => !/^(?:ELECTRON|SPI_CODE)_/iu.test(name),
    ),
  );
  const path = mergePaths(
    platform,
    capturedPath,
    readPath(clean, platform),
    join(homedir(), ".local", "bin"),
  );
  for (const name of Object.keys(clean)) if (name.toUpperCase() === "PATH") delete clean[name];
  return { ...clean, PATH: path };
}

const POWERSHELL_ENDS = `
if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }`;

/** The shell that reads a command, which reaches it as one argument, exactly as written. */
export function shellCommand(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): [executable: string, argv: string[]] {
  if (platform !== "win32") return ["/bin/bash", ["-c", command]];
  const shell = win32.join(
    windowsSystemRoot(env),
    String.raw`System32\WindowsPowerShell\v1.0\powershell.exe`,
  );
  const utf8 = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n";
  return [
    shell,
    ["-NoProfile", "-NonInteractive", "-Command", `${utf8}${command}${POWERSHELL_ENDS}`],
  ];
}

function jsonResult(stdout: string): JobResult | undefined {
  try {
    const value = profiles.journal.value(JSON.parse(stdout));
    const result = JobResultSchema.safeParse({ kind: "json", value });
    if (result.success) return result.data;
  } catch {
    // The output itself supplies the text result.
  }
}

export interface SpiExit {
  exitCode: number | null;
  reason?: string;
  result?: JobResult;
  /** How it ended, when an exit code does not say. */
  ending?: JobEnding;
  /** A wait: the last complete read it made, and the head the request moved to. */
  checks?: CheckRead;
  movedTo?: string;
}

/** Rejects only when the process never ran. A wait has no working folder and no launch to record. */
export type RunJob = (
  argv: string[],
  output: JobOutput,
  signal: AbortSignal,
  cwd?: string,
  launching?: () => void,
) => Promise<SpiExit>;

/** Runs a command's one argument in the operator's shell. */
export function shellRunner(
  env: NodeJS.ProcessEnv,
  capturedPath?: () => Promise<string | undefined>,
): RunJob {
  return async ([command = ""], output, signal, cwd, launching) => {
    const childEnv = commandEnvironment(env, await capturedPath?.());
    const [executable, argv] = shellCommand(command, childEnv);
    return runProcess(executable, argv, childEnv, output, signal, { cwd, launching });
  };
}

/** Kills what a finished command left in its group, so nothing runs without a row or a Stop. */
async function endLeftovers(pid: number) {
  if (process.platform !== "win32") await killTree(pid).catch(() => {});
}

interface RunOptions {
  cwd?: string | undefined;
  logLimit?: number;
  /** Told just before the process starts. */
  launching?: (() => void) | undefined;
}

export async function runProcess(
  executable: string,
  argv: string[],
  env: NodeJS.ProcessEnv,
  output: JobOutput,
  signal: AbortSignal,
  { cwd, logLimit = LOG_LIMIT, launching }: RunOptions = {},
): Promise<SpiExit> {
  signal.throwIfAborted();
  launching?.();
  return new Promise<SpiExit>((resolve) => {
    const child = spawn(executable, argv, {
      cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let reason: string | undefined;
    let termination: Promise<void> | undefined;
    let closePipes: ReturnType<typeof setTimeout> | undefined;
    const endProcess = () => {
      if (child.pid === undefined || termination) return;
      termination = killTree(child.pid)
        .catch(() => {
          reason = "The command's processes could not be stopped.";
          child.kill("SIGKILL");
        })
        .then(() => {
          closePipes = setTimeout(() => {
            child.stdout.destroy();
            child.stderr.destroy();
          }, 1000).unref();
        });
    };
    const failure = (error: Error) => {
      reason ??= liveText(error.message);
      endProcess();
    };
    let json: string[] | undefined = [];
    let jsonBytes = 0;
    const capture = (stream: JobStream) => {
      const redactor = profiles.journal.assistantText();
      let printed = 0;
      const write = (text: string) => {
        if (text) output.write(stream, text);
      };
      child[stream]
        .setEncoding("utf8")
        .on("data", (text: string) => {
          if (printed > logLimit) return;
          printed += Buffer.byteLength(text);
          try {
            if (stream === "stdout" && json) {
              jsonBytes += Buffer.byteLength(text);
              if (jsonBytes <= JSON_LIMIT) json.push(text);
              else json = undefined;
            }
            write(redactor.push(text));
          } catch (error) {
            failure(error instanceof Error ? error : new Error("Could not keep the output."));
          }
          if (printed > logLimit)
            failure(new Error("The command was ended because its output passed the log's limit."));
        })
        .on("error", failure);
      return () => write(redactor.flush());
    };
    const flushes = [capture("stdout"), capture("stderr")];
    signal.addEventListener("abort", endProcess, { once: true });
    child.on("error", failure);
    child.once("close", async (exitCode, killedBy) => {
      signal.removeEventListener("abort", endProcess);
      await termination;
      clearTimeout(closePipes);
      if (child.pid !== undefined && !termination) await endLeftovers(child.pid);
      try {
        for (const flush of flushes) flush();
      } catch {
        reason ??= "Could not keep the end of the output.";
      }
      const result = json && jsonResult(json.join(""));
      const started = child.pid !== undefined;
      if (killedBy && !termination) reason ??= `The command was ended by ${killedBy}.`;
      // A process the host ended itself has no exit code of its own.
      const code = started && !termination ? exitCode : null;
      resolve({
        exitCode: code,
        ...(code === null ? { ending: started ? "interrupted" : "could_not_start" } : {}),
        ...(reason === undefined ? {} : { reason }),
        ...(result === undefined ? {} : { result }),
      });
    });
  });
}
