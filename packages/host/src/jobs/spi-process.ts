// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { constants, writeFileSync } from "node:fs";
import { access, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  type CheckRead,
  type JobEnding,
  type JobResult,
  JobResultSchema,
  type JobStream,
} from "@spi-code/contracts";
import { mergePaths, readPath, scrubEnvironment } from "../env/shell-environment.js";
import { killTree } from "../exec/host-exec.js";
import { liveText, profiles } from "../exec/live-redactor.js";

const JSON_LIMIT = 256 * 1024;
const TAIL_LIMIT = 8 * 1024;
const LOG_PAGE = 64 * 1024;
const LINE_LIMIT = 200;

export function spiEnvironment(env: NodeJS.ProcessEnv, capturedPath?: string): NodeJS.ProcessEnv {
  const platform = process.platform;
  const clean = scrubEnvironment(env);
  const path = mergePaths(
    platform,
    capturedPath,
    readPath(clean, platform),
    join(homedir(), ".local", "bin"),
  );
  for (const name of Object.keys(clean)) if (name.toUpperCase() === "PATH") delete clean[name];
  return { ...clean, PATH: path };
}

async function findSpi(env: NodeJS.ProcessEnv): Promise<string> {
  const name = process.platform === "win32" ? "spi.exe" : "spi";
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const path = join(directory, name);
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch {
      // Keep looking on the operator's PATH.
    }
  }
  throw new Error("The spi CLI is not installed on the operator's PATH.");
}

const logFile = (directory: string, stream: JobStream) => join(directory, `${stream}.log`);

async function tail(path: string) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const truncated = size > TAIL_LIMIT;
    const bytes = Buffer.alloc(Math.min(TAIL_LIMIT, size));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, size - bytes.length);
    const text = bytes.subarray(0, bytesRead).toString("utf8");
    return { text: truncated ? text.replace(/^\uFFFD+/u, "") : text, truncated };
  } finally {
    await file.close();
  }
}

export function lastLineOf(text: string): string | undefined {
  const line = stripVTControlCharacters(text)
    .split(/[\r\n]+/u)
    .filter((candidate) => candidate.trim())
    .at(-1);
  return line
    ?.trim()
    .slice(0, LINE_LIMIT)
    .replace(/[\uD800-\uDBFF]$/, "");
}

/** The newest line a running command wrote to its redacted log; undefined before there is one. */
export async function lastOutput(directory: string): Promise<string | undefined> {
  try {
    return lastLineOf((await tail(logFile(directory, "stdout"))).text);
  } catch {
    return undefined;
  }
}

function jsonResult(stdout: string): JobResult | undefined {
  try {
    const value = profiles.journal.value(JSON.parse(stdout));
    const result = JobResultSchema.safeParse({ kind: "json", value });
    if (result.success) return result.data;
  } catch {
    // The on-disk log supplies the text result.
  }
}

export async function spiResult(directory: string): Promise<JobResult> {
  const [stdout, stderr] = await Promise.all([
    tail(logFile(directory, "stdout")),
    tail(logFile(directory, "stderr")),
  ]);
  return {
    kind: "text",
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: stdout.truncated || stderr.truncated,
  };
}

export async function readJobLog(directory: string, stream: JobStream, offset: number) {
  const file = await open(logFile(directory, stream), "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) return { text: "", nextOffset: offset, eof: true, available: false };
  try {
    const bytes = Buffer.alloc(LOG_PAGE + 3);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
    let end = Math.min(bytesRead, LOG_PAGE);
    // Include the rest of a UTF-8 character that crosses the page boundary.
    while (end < bytesRead && ((bytes[end] ?? 0) & 0xc0) === 0x80) end++;
    return {
      text: bytes.subarray(0, end).toString("utf8"),
      nextOffset: offset + end,
      eof: end === bytesRead && bytesRead < bytes.length,
    };
  } finally {
    await file.close();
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

/** Rejects only when the process never ran. */
export type RunSpi = (argv: string[], directory: string, signal: AbortSignal) => Promise<SpiExit>;

export function spiRunner(
  env: NodeJS.ProcessEnv,
  capturedPath?: () => Promise<string | undefined>,
): RunSpi {
  return async (argv, directory, signal) => {
    const childEnv = spiEnvironment(env, await capturedPath?.());
    return runSpiProcess(await findSpi(childEnv), argv, childEnv, directory, signal);
  };
}

export async function runSpiProcess(
  executable: string,
  argv: string[],
  env: NodeJS.ProcessEnv,
  directory: string,
  signal: AbortSignal,
): Promise<SpiExit> {
  const stdout = await open(logFile(directory, "stdout"), "wx", 0o600);
  try {
    const stderr = await open(logFile(directory, "stderr"), "wx", 0o600);
    try {
      signal.throwIfAborted();
      return await new Promise<SpiExit>((resolve) => {
        const child = spawn(executable, argv, {
          cwd: directory,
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
              reason = "The spi process tree could not be stopped.";
              child.kill("SIGKILL");
            })
            .then(() => {
              closePipes = setTimeout(() => {
                child.stdout.destroy();
                child.stderr.destroy();
              }, 1000).unref();
            });
        };
        let output: string[] | undefined = [];
        let outputBytes = 0;
        const failure = (error: Error) => {
          reason ??= liveText(error.message);
          endProcess();
        };
        const capture = (stream: NodeJS.ReadableStream, fd: number, retainJson = false) => {
          const redactor = profiles.journal.assistantText();
          const write = (text: string) => {
            if (text) writeFileSync(fd, text);
          };
          stream
            .setEncoding("utf8")
            .on("data", (text: string) => {
              try {
                if (retainJson && output) {
                  outputBytes += Buffer.byteLength(text);
                  if (outputBytes <= JSON_LIMIT) output.push(text);
                  else output = undefined;
                }
                write(redactor.push(text));
              } catch (error) {
                failure(error instanceof Error ? error : new Error("Could not write the spi log."));
              }
            })
            .on("error", failure);
          return () => write(redactor.flush());
        };
        const flushStdout = capture(child.stdout, stdout.fd, true);
        const flushStderr = capture(child.stderr, stderr.fd);
        signal.addEventListener("abort", endProcess, { once: true });
        child.on("error", failure);
        child.once("close", async (exitCode, killedBy) => {
          signal.removeEventListener("abort", endProcess);
          await termination;
          clearTimeout(closePipes);
          try {
            flushStdout();
            flushStderr();
          } catch {
            reason ??= "Could not finish writing the spi log.";
          }
          const result = output && jsonResult(output.join(""));
          const started = child.pid !== undefined;
          if (killedBy && !termination) reason ??= `The spi process was ended by ${killedBy}.`;
          // A process the host ended after a failed log write has no exit code of its own.
          const code = started && !termination ? exitCode : null;
          resolve({
            exitCode: code,
            ...(code === null ? { ending: started ? "interrupted" : "could_not_start" } : {}),
            ...(reason === undefined ? {} : { reason }),
            ...(result === undefined ? {} : { result }),
          });
        });
      });
    } finally {
      await stderr.close();
    }
  } finally {
    await stdout.close();
  }
}
