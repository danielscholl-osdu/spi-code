// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { basename, win32 } from "node:path";
import { notStarted } from "@spi-code/core";
import { windowsSystemRoot } from "@spi-code/tools";

/** A ceiling: a read that gives up leaves its gh running, and that gh keeps its place until it ends. */
export const GH_LIMIT = 68;

/** gh and glab, each with its own places, so a GitLab that hangs cannot stop GitHub's reads. */
const TOOLS = {
  gh: {
    // gh colours JSON even through a pipe when told to, and spreads it over lines for a terminal.
    // Empty counts as unset to gh.
    plain: { CLICOLOR_FORCE: "", GH_FORCE_TTY: "" },
    mayBeEnded: new Set(["auth login"]),
    // With these off, a tool writes nothing between getting a new sign-in and storing it.
    env: { GH_DEBUG: "" },
    running: 0,
    waiting: new Set<() => void>(),
  },
  glab: {
    // Its own setting beats NO_COLOR, and its config can say "always".
    plain: { GLAB_COLOR: "never" },
    mayBeEnded: new Set(["auth login", "mr create"]),
    // glab warns on stderr about an empty value, and about any DEBUG.
    env: { GLAB_DEBUG: "false", GLAB_DEBUG_HTTP: "false", DEBUG: undefined },
    running: 0,
    waiting: new Set<() => void>(),
  },
};
type Tool = keyof typeof TOOLS;
const toolOf = (command: string) =>
  /^(gh|glab)(\.exe)?$/i.exec(basename(command))?.[1]?.toLowerCase() as Tool | undefined;

/** Makes gh and glab answer as they do through a pipe, over what the operator's shell or their own settings ask. */
export function plainOutput(command: string): Record<string, string> {
  const tool = toolOf(command);
  return tool ? TOOLS[tool].plain : {};
}

const NO_CREDENTIAL = new Set(["--version", "config get"]);

/** What the desktop needs to know which gh or glab it may end at quit. */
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
  env: Record<string, string | undefined>;
  options: { detached?: true };
  program: typeof asGiven;
  /** Must be called at once, for only this gives the place back. Throws when the caller has given up. */
  spawn<C extends ChildProcess>(start: () => C): C;
}

interface Program {
  command: string;
  env: NodeJS.ProcessEnv;
}

const asGiven = (command: string, env: NodeJS.ProcessEnv, _cwd: string): Program => ({
  command,
  env,
});

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * A detached glab has no console on Windows, so each git it looks up its repository with would open
 * a window. No read needs that git, so glab gets a PATH without one (docs/notes/gh-sign-in.md).
 */
export function glabWithoutGit(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = isFile,
): Program {
  const found =
    platform === "win32"
      ? (env.PATH ?? "")
          .split(";")
          .filter(Boolean)
          .map((directory) => win32.resolve(cwd, directory, "glab.exe"))
          .find(exists)
      : undefined;
  return found === undefined
    ? { command, env }
    : { command: found, env: { ...env, PATH: win32.join(windowsSystemRoot(env), "System32") } };
}

const full = (tool: Tool) => `${notStarted(tool)}${GH_LIMIT} ${tool} commands have not finished.`;

let report: ((message: GhProcessMessage) => void) | undefined;

export function onGhProcess(listener: typeof report): void {
  report = listener;
}

function freePlace(tool: Tool): void {
  const [next] = TOOLS[tool].waiting;
  if (next) next();
  else TOOLS[tool].running -= 1;
}

function takePlace(tool: Tool, timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
  const { waiting } = TOOLS[tool];
  if (TOOLS[tool].running < GH_LIMIT) {
    TOOLS[tool].running += 1;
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
    const timer = setTimeout(() => settle(new Error(full(tool))), timeoutMs);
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

export async function admitTool(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
  mayBeEnded = false,
): Promise<GhStart> {
  const ended = { leave: false, timeoutMs, env: {}, options: {}, program: asGiven };
  const found = /^(gh|glab)(\.exe)?$/i.exec(basename(command))?.[1]?.toLowerCase();
  if (found === undefined) return { ...ended, spawn: (start) => start() };
  const tool = found as Tool;
  const name = args[0]?.startsWith("-") ? args[0] : args.slice(0, 2).join(" ");
  if (NO_CREDENTIAL.has(name)) return { ...ended, spawn: (start) => start() };
  if (mayBeEnded || TOOLS[tool].mayBeEnded.has(name))
    return { ...ended, spawn: (start) => reported(start(), true) };
  const asked = performance.now();
  const queued = TOOLS[tool].running >= GH_LIMIT;
  await takePlace(tool, timeoutMs, signal);
  return {
    leave: true,
    timeoutMs: Math.max(1, timeoutMs - (performance.now() - asked)),
    env: TOOLS[tool].env,
    options: { detached: true },
    program: tool === "glab" ? glabWithoutGit : asGiven,
    spawn: <C extends ChildProcess>(start: () => C) => {
      let child: C | undefined;
      try {
        if (signal?.aborted) throw new Error("Command aborted.");
        if (queued && performance.now() - asked >= timeoutMs) throw new Error(full(tool));
        child = reported(start(), false);
        return child;
      } finally {
        const free = () => freePlace(tool);
        if (child?.pid === undefined) free();
        else child.once("exit", free);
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
