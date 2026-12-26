// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, parse, resolve } from "node:path";
import { GH_NOT_STARTED } from "@spi-code/core";

/** A ceiling: a read that gives up leaves its gh running, and that gh keeps its place until it ends. */
export const GH_LIMIT = 68;

const MAY_BE_ENDED = new Set(["auth login", "pr merge", "workflow run", "pr create"]);
const NO_CREDENTIAL = new Set(["--version", "config get"]);

/** What the desktop needs to know which gh it may end at quit. */
export interface GhProcessMessage {
  type: "gh-process";
  pid: number;
  started: number;
  mayBeEnded: boolean;
  /** Sent again with this once the process has ended. */
  ended?: number;
}

export interface GhStart {
  /** Nothing may end this process: it may be storing a refreshed sign-in (docs/notes/gh-sign-in.md). */
  leave: boolean;
  /** What is left of the caller's limit. */
  timeoutMs: number;
  command: string;
  env: Record<string, string>;
  options: { detached?: true; windowsHide?: true; cwd?: string };
  /** Must be called at once, for only this gives the place back. Throws when the caller has given up. */
  spawn<C extends ChildProcess>(start: () => C): C;
}

const FULL = `${GH_NOT_STARTED}${GH_LIMIT} gh commands have not finished.`;

let running = 0;
const waiting = new Set<() => void>();
let report: ((message: GhProcessMessage) => void) | undefined;

export function onGhProcess(listener: typeof report): void {
  report = listener;
}

function freePlace(): void {
  const [next] = waiting;
  if (next) next();
  else running -= 1;
}

function takePlace(timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
  if (running < GH_LIMIT) {
    running += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const settle = (error?: Error) => {
      waiting.delete(take);
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    const take = () => settle();
    const abort = () => settle(new Error("Command aborted."));
    const timer = setTimeout(() => settle(new Error(FULL)), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    waiting.add(take);
  });
}

function reported<C extends ChildProcess>(child: C, mayBeEnded: boolean): C {
  const { pid } = child;
  if (pid === undefined) return child;
  const message = { type: "gh-process", pid, started: Date.now(), mayBeEnded } as const;
  report?.(message);
  child.once("exit", () => report?.({ ...message, ended: Date.now() }));
  return child;
}

/** An update must be able to replace the install folder, so on Windows a gh that is left runs elsewhere. */
function outsideInstall(command: string, path: string | undefined) {
  if (process.platform !== "win32" || path === undefined) return { command };
  // Windows would look for it from the new folder, so it is found first, in the order Windows uses.
  const here = process.env.NoDefaultCurrentDirectoryInExePath === undefined ? [""] : [];
  const names = /\.exe$/i.test(command) ? [command] : [`${command}.com`, `${command}.exe`];
  const found = [...here, ...path.split(";")]
    .flatMap((directory) => names.map((name) => resolve(directory, name)))
    .find((file) => existsSync(file));
  return found ? { command: found, cwd: parse(process.execPath).root } : { command };
}

export async function admitTool(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
  /** The child's PATH, unless the caller chose its folder. */
  path?: string,
): Promise<GhStart> {
  const ended = { leave: false, timeoutMs, command, env: {}, options: {} };
  if (!/^gh(\.exe)?$/i.test(basename(command))) return { ...ended, spawn: (start) => start() };
  const name = args[0]?.startsWith("-") ? args[0] : args.slice(0, 2).join(" ");
  if (NO_CREDENTIAL.has(name)) return { ...ended, spawn: (start) => start() };
  if (MAY_BE_ENDED.has(name)) return { ...ended, spawn: (start) => reported(start(), true) };
  const asked = performance.now();
  const queued = running >= GH_LIMIT;
  await takePlace(timeoutMs, signal);
  const { command: found, ...folder } = outsideInstall(command, path);
  return {
    leave: true,
    timeoutMs: Math.max(1, timeoutMs - (performance.now() - asked)),
    command: found,
    // With it off, gh writes nothing between getting a new sign-in and storing it.
    env: { GH_DEBUG: "" },
    options: { detached: true, windowsHide: true, ...folder },
    spawn: <C extends ChildProcess>(start: () => C) => {
      let child: C | undefined;
      try {
        if (signal?.aborted) throw new Error("Command aborted.");
        if (queued && performance.now() - asked >= timeoutMs) throw new Error(FULL);
        child = reported(start(), false);
        return child;
      } finally {
        if (child?.pid === undefined) freePlace();
        else child.once("exit", freePlace);
      }
    },
  };
}

/** Lets the host end without this process. The caller goes on reading its output, so it cannot block. */
export function leaveRunning(child: ChildProcess): void {
  child.unref();
  for (const pipe of [child.stdin, child.stdout, child.stderr]) {
    if (pipe && "unref" in pipe && typeof pipe.unref === "function") pipe.unref();
  }
}
