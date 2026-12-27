// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { KNOWN_SERVICES } from "@spi-code/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MxcApi } from "../scopes/confined.js";
import { PrivilegedGit, type PrivilegedGitOptions, type WorktreeTarget } from "../scopes/git.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { windowsConfinementSwitch } from "../scopes/windows-confinement.js";
import { ScopeWorkspaces } from "../scopes/workspace.js";
import { commitChanges, readChanges, readFileDiff } from "./changes.js";
import { operatorIdentity, parseUserIdentity } from "./identity.js";

const exec = promisify(execFile);
const capturedPath = process.env.PATH ?? process.env.Path ?? "";
const macOnly = process.platform !== "darwin";
const identity = { name: "Fixture Operator", email: "operator@example.invalid" };
const found = new ScopeRegistry().lookup(KNOWN_SERVICES[0]?.id ?? "");
if (found?.kind !== "service") throw new Error("Expected a service scope");
const scope = found;

let root: string;
let db: DatabaseSync;
let shared: string;
let origin: string;

async function fixtureGit(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, {
    cwd,
    windowsHide: true,
    env: {
      PATH: capturedPath,
      ...(process.platform === "win32"
        ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" }
        : {}),
      HOME: root,
      USERPROFILE: root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(root, "empty-config"),
      GIT_ALLOW_PROTOCOL: "file",
    },
  });
  return stdout.trim();
}

/** A thread landed on Fork main, as spicode-xia.10 lands one, with its git and base. */
async function landed() {
  const git = new PrivilegedGit({
    appData: join(root, "app data"),
    capturedPath,
    allowLocalRemotes: true,
  });
  const workspaces = new ScopeWorkspaces(git, () => pathToFileURL(origin).href);
  const result = await workspaces.land(db, scope, "t1", { target: "fork-main" });
  if (!result.ok || result.landsIn.target === "asking") throw new Error("Expected a worktree");
  const prepared = await workspaces.prepareThread(db, scope, "t1", result.landsIn);
  if (!prepared.ok || prepared.workspace.kind !== "worktree") throw new Error("Not prepared");
  const target: WorktreeTarget = {
    clone: prepared.workspace.clonePath,
    worktree: { id: prepared.workspace.worktreeId, cwd: prepared.workspace.cwd },
  };
  return { git, target, base: result.landsIn.head, cwd: target.worktree.cwd };
}

/** The repository every thread here clones; no test writes to it. */
beforeAll(async () => {
  shared = await realpath(await mkdtemp(join(tmpdir(), "spi-changes-origin-")));
  root = shared;
  const seed = join(shared, "seed");
  origin = join(shared, "github.git");
  await fixtureGit(shared, "init", "--initial-branch", "main", seed);
  await writeFile(join(seed, "answer.txt"), "one\ntwo\nthree\n");
  await fixtureGit(seed, "add", "--", "answer.txt");
  await fixtureGit(
    seed,
    "-c",
    "user.name=F",
    "-c",
    "user.email=f@example.invalid",
    "commit",
    "-m",
    "First",
  );
  await fixtureGit(shared, "clone", "--bare", seed, origin);
});

afterAll(() => rm(shared, { recursive: true, force: true }));

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "spi-changes-test-")));
  db = new DatabaseSync(":memory:");
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

it("reads an untracked diff through Windows ProcessContainer only with the switch on", {
  timeout: 120_000,
}, async () => {
  const { target, base, cwd } = await landed();
  const path = "new file.txt";
  await writeFile(join(cwd, path), "windows sandbox\n");
  const executor = String.raw`C:\resources\mxc-sdk\bin\x64\wxc-exec.exe`;
  const ffi = String.raw`C:\resources\app.asar.unpacked\node_modules\@microsoft\mxc-sdk\bin\x64\mxc_ffi.dll`;
  const run = vi.fn<MxcApi["run"]>(async (request) => {
    const temp = request.environment?.TEMP;
    if (!temp) throw new Error("No Windows temp");
    const script = await readFile(join(temp, "git.ps1"), "utf8");
    const encoded = /\$start\.Arguments = .*FromBase64String\('([^']+)'\)/u.exec(script)?.[1];
    if (!encoded) throw new Error("No Git arguments");
    expect(Buffer.from(encoded, "base64").toString("utf16le")).toContain(
      '"hash-object" "-w" "--no-filters" "--" "new file.txt"',
    );
    await writeFile(join(temp, "inside"), "x");
    const oid = await fixtureGit(cwd, "hash-object", "-w", "--no-filters", "--", path);
    return {
      stdout: `${request.containerName}:ACCESS_DENIED\r\n${oid}\n`,
      stderr: "",
      timedOut: false,
      exitCode: 0,
      warnings: [],
    };
  });
  const git = new PrivilegedGit({
    appData: join(root, "app data"),
    capturedPath,
    platform: "win32",
    mxc: async () => ({
      getPlatformSupport: () => ({
        isSupported: true,
        availableMethods: ["processcontainer"],
        isolationTier: "base-container",
      }),
      windowsBinaries: { executor, ffi, resolvedExecutor: executor, resolvedFfi: ffi },
      probe: () => ({ tier: "base-container", needsDaclAugmentation: false }),
      run,
    }),
  });
  try {
    vi.stubEnv(windowsConfinementSwitch, undefined);
    expect(await readFileDiff(git, target, base, path)).toMatchObject({ state: "not read" });
    expect(run).not.toHaveBeenCalled();
    vi.stubEnv(windowsConfinementSwitch, "1");
    expect(await readFileDiff(git, target, base, path)).toEqual({
      state: "read",
      patch: "--- /dev/null\n+++ b/new file.txt\n@@ -0,0 +1,1 @@\n+windows sandbox\n",
      truncated: false,
    });
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("a thread's changes", { timeout: 120_000 }, () => {
  it("shows a tool's new file and an outside edit after refresh, each with its diff", async () => {
    const { git, target, base, cwd } = await landed();
    expect(await readChanges(git, target, base)).toEqual({
      state: "read",
      head: base,
      ahead: 0,
      uncommitted: false,
      files: [],
    });

    // Hand edit: the file a Copilot write tool creates in the worktree (no recorded scenario writes one).
    await mkdir(join(cwd, "notes"));
    await writeFile(join(cwd, "notes", "new.txt"), "alpha\nbeta\n");
    // An edit made outside the app.
    await writeFile(join(cwd, "answer.txt"), "one\n2\nthree\nfour\n");

    expect(await readChanges(git, target, base)).toEqual({
      state: "read",
      head: base,
      ahead: 0,
      uncommitted: true,
      files: [
        { path: "answer.txt", added: 2, removed: 1, untracked: false },
        macOnly
          ? { path: "notes/new.txt", added: null, removed: null, untracked: true }
          : { path: "notes/new.txt", added: 2, removed: 0, untracked: true },
      ],
    });
    expect(await readFileDiff(git, target, base, "answer.txt")).toMatchObject({
      state: "read",
      patch: expect.stringContaining("-two\n+2\n three\n+four\n"),
      truncated: false,
    });
    expect(await readFileDiff(git, target, base, "notes/new.txt")).toEqual(
      macOnly
        ? { state: "not read", reason: "Confined Git is not available on this platform yet." }
        : {
            state: "read",
            patch: "--- /dev/null\n+++ b/notes/new.txt\n@@ -0,0 +1,2 @@\n+alpha\n+beta\n",
            truncated: false,
          },
    );
  });

  it("reads no untracked file when the sandbox for the read is not there", async () => {
    const { target, base, cwd } = await landed();
    await writeFile(join(cwd, "new.txt"), "fixture-content\n");
    const git = new PrivilegedGit({
      appData: join(root, "app data"),
      capturedPath,
      allowLocalRemotes: true,
      platform: "darwin",
      mxc: () => Promise.reject(new Error("Cannot find module")),
    });
    expect(await readChanges(git, target, base)).toMatchObject({
      files: [{ path: "new.txt", added: null, removed: null, untracked: true }],
    });
    expect(await readFileDiff(git, target, base, "new.txt")).toEqual({
      state: "not read",
      reason: "The sandbox for Git is not available.",
    });
  });

  it.skipIf(macOnly)(
    "holds the read in the worktree when a parent becomes a link after status",
    async () => {
      const { git, target, base, cwd } = await landed();
      const outside = join(root, "outside");
      await mkdir(outside);
      await writeFile(join(outside, "new.txt"), "fixture-secret\n");
      await mkdir(join(cwd, "notes"));
      await writeFile(join(cwd, "notes", "new.txt"), "alpha\n");
      const swapped = new Proxy(git, {
        get(object, key) {
          if (key === "statusAll")
            return async (...args: Parameters<PrivilegedGit["statusAll"]>) => {
              const status = await object.statusAll(...args);
              await rename(join(cwd, "notes"), join(root, "moved"));
              await symlink(outside, join(cwd, "notes"));
              return status;
            };
          const value = Reflect.get(object, key);
          return typeof value === "function" ? value.bind(object) : value;
        },
      });
      const read = await readChanges(swapped, target, base);
      expect(read).toMatchObject({
        files: [{ path: "notes/new.txt", added: null, removed: null, untracked: true }],
      });
      await rm(join(cwd, "notes"));
      await rename(join(root, "moved"), join(cwd, "notes"));
      const diff = await readFileDiff(swapped, target, base, "notes/new.txt");
      expect(diff).toMatchObject({ state: "not read" });
      expect(JSON.stringify(diff)).not.toContain("fixture-secret");
    },
  );

  it.skipIf(macOnly)(
    "counts a file staged for deletion and recreated against the base",
    async () => {
      const { git, target, base, cwd } = await landed();
      await fixtureGit(cwd, "rm", "--quiet", "--", "answer.txt");
      await writeFile(join(cwd, "answer.txt"), "one\n2\nthree\n");
      expect(await readChanges(git, target, base)).toMatchObject({
        uncommitted: true,
        files: [{ path: "answer.txt", added: 1, removed: 1, untracked: false }],
      });
      const diff = await readFileDiff(git, target, base, "answer.txt");
      expect(diff).toMatchObject({ state: "read", truncated: false });
      expect(diff.state === "read" && diff.patch).toContain(
        "@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n",
      );
      expect(diff.state === "read" && diff.patch).not.toContain("/dev/null");
    },
  );

  it.skipIf(macOnly)(
    "leaves out a file only the index lost, which is as the base has it",
    async () => {
      const { git, target, base, cwd } = await landed();
      await fixtureGit(cwd, "rm", "--quiet", "--cached", "--", "answer.txt");
      expect(await readChanges(git, target, base)).toMatchObject({ uncommitted: true, files: [] });
    },
  );

  it.for(["too large", "a link", "without a sandbox"] as const)(
    "never calls a file the base holds new when it is %s",
    async (why, { skip }) => {
      skip(why === "a link" && process.platform === "win32", "symlinks need privileges on Windows");
      const { git, target, base, cwd } = await landed();
      const path = join(cwd, "answer.txt");
      await fixtureGit(cwd, "rm", "--quiet", "--cached", "--", "answer.txt");
      if (why === "too large") await writeFile(path, "x".repeat(1024 * 1024 + 1));
      const hidden = new Proxy(git, {
        get(object, key) {
          if (key === "hashFiles" && why === "without a sandbox")
            return async () => ({ ok: false, error: "No sandbox.", code: null });
          const value = Reflect.get(object, key);
          return typeof value === "function" ? value.bind(object) : value;
        },
      });
      if (why === "a link") {
        await rm(path);
        await symlink(join(root, "elsewhere"), path);
      }
      expect(await readChanges(hidden, target, base)).toMatchObject({
        files: [{ path: "answer.txt", added: null, removed: null, untracked: false, unread: true }],
      });
      expect(await readFileDiff(hidden, target, base, "answer.txt")).toEqual({
        state: "not read",
        reason: why === "without a sandbox" ? "No sandbox." : "The file could not be read.",
      });
    },
  );

  it("reads no untracked file through a link, at the leaf or in a parent", async ({ skip }) => {
    skip(process.platform === "win32", "symlinks need privileges on Windows");
    const { git, target, base, cwd } = await landed();
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "fixture-secret\n");
    await symlink(join(outside, "secret.txt"), join(cwd, "leaf"));
    await symlink(outside, join(cwd, "parent"));

    const read = await readChanges(git, target, base);
    expect(read).toMatchObject({
      files: [
        { path: "leaf", added: null, removed: null, untracked: true },
        { path: "parent", added: null, removed: null, untracked: true },
      ],
    });
    for (const path of ["leaf", "parent/secret.txt"]) {
      const diff = await readFileDiff(git, target, base, path);
      expect(JSON.stringify(diff)).not.toContain("fixture-secret");
    }
  });

  it("says why it read nothing when the worktree's .git is repointed", async () => {
    const { git, target, base, cwd } = await landed();
    await rm(join(cwd, ".git"));
    await writeFile(join(cwd, ".git"), `gitdir: ${join(root, "elsewhere")}\n`);
    await expect(readChanges(git, target, base)).rejects.toThrow(
      "Worktree .git file does not point to its recorded Git directory.",
    );
  });

  it.skipIf(macOnly)("commits everything confined, then lists the files as committed", async () => {
    const { git, target, base, cwd } = await landed();
    expect(await commitChanges(git, target, "Nothing yet", identity)).toEqual({
      outcome: "refused",
      reason: "Nothing to commit.",
    });
    await writeFile(join(cwd, "answer.txt"), "changed\n");
    await writeFile(join(cwd, "added.txt"), "new\n");

    const committed = await commitChanges(git, target, "Change the answer", identity);
    expect(committed).toEqual({
      outcome: "committed",
      head: expect.stringMatching(/^[0-9a-f]{40}$/u),
    });
    expect(await fixtureGit(cwd, "log", "-1", "--format=%s|%an <%ae>")).toBe(
      "Change the answer|Fixture Operator <operator@example.invalid>",
    );
    expect(await readChanges(git, target, base)).toMatchObject({
      ahead: 1,
      uncommitted: false,
      files: [
        { path: "added.txt", added: 1, removed: 0, untracked: false },
        { path: "answer.txt", added: 1, removed: 3, untracked: false },
      ],
    });
  });
});

it("shows a refused commit as refused, one that may have run as not known, and a git exit as failed", {
  timeout: 120_000,
}, async () => {
  const { target, cwd } = await landed();
  await writeFile(join(cwd, "answer.txt"), "changed\n");
  const proof = (command: string) => `${/spi-confined-[\da-f-]{36}/u.exec(command)?.[0]}:EPERM\n`;
  const result = (stdout: string, exitCode: number) => ({
    stdout,
    stderr: exitCode ? "error: pathspec did not match" : "",
    exitCode,
    timedOut: false,
    warnings: [],
  });
  const committing = (request: { command: string }) => request.command.includes("--no-verify");
  const sandbox = (run: MxcApi["run"]): Pick<PrivilegedGitOptions, "mxc" | "platform"> => ({
    platform: "darwin",
    mxc: async () => ({
      getPlatformSupport: () => ({ isSupported: true, availableMethods: ["seatbelt"] }),
      run,
    }),
  });
  const rows: [string, Pick<PrivilegedGitOptions, "mxc" | "platform">, object][] = [
    [
      "Windows",
      { platform: "win32" },
      { outcome: "refused", reason: "Confined Git is not available on this platform yet." },
    ],
    [
      "a sandbox that rejects after it was asked",
      sandbox(() => Promise.reject(new Error("spawn mxc-exec-mac ENOENT"))),
      { outcome: "not known" },
    ],
    ["a sandbox that proves nothing", sandbox(async () => result("", 0)), { outcome: "not known" }],
    [
      "git exiting with an error",
      sandbox(async (request) => result(proof(request.command), 1)),
      { outcome: "failed", reason: "error: pathspec did not match" },
    ],
    [
      "a commit timing out before the head moved",
      sandbox(async (request) => ({
        ...result(proof(request.command), 0),
        timedOut: committing(request),
      })),
      { outcome: "not known", reason: "Git timed out before the head moved. Refresh to check." },
    ],
    [
      "a commit timing out after the head moved",
      sandbox(async (request) => {
        if (committing(request))
          await fixtureGit(
            cwd,
            "-c",
            "user.name=F",
            "-c",
            "user.email=f@example.invalid",
            "commit",
            "--quiet",
            "-am",
            "Timed",
          );
        return { ...result(proof(request.command), 0), timedOut: committing(request) };
      }),
      { outcome: "committed", head: expect.stringMatching(/^[0-9a-f]{40}$/u) },
    ],
  ];
  for (const [label, confinement, expected] of rows) {
    const git = new PrivilegedGit({
      appData: join(root, "app data"),
      capturedPath,
      allowLocalRemotes: true,
      ...confinement,
    });
    expect(await commitChanges(git, target, "Change it", identity), label).toMatchObject(expected);
  }
});

describe("the operator's identity", () => {
  it.each([
    ["[user]\n\tname = Fixture Operator\n\temail = operator@example.invalid\n", identity],
    [
      '[User]\n  Name = "Fixture Operator" # a comment\n  EMAIL=operator@example.invalid ; another\n',
      identity,
    ],
    ["[user]\n\tname = Earlier\n\tname = Fixture Operator\n", { name: "Fixture Operator" }],
    ['[user "work"]\n\tname = Not this\n[core]\n\tname = Nor this\n', {}],
    ["[user] name = Fixture Operator\n[include]\n\tpath = other\n", { name: "Fixture Operator" }],
    ["[user]\n\tname =\n\temail\n", {}],
  ])("reads %j", (text, expected) => {
    expect(parseUserIdentity(text)).toEqual(expected);
  });

  it.each([
    ["[user]\n\tname = Fixture \\\n Operator\n\temail = operator@example.invalid\n"],
    ['[user]\n\tname = "Fixture \\\nOperator" ; quoted\n'],
    ["[user]\n\tsigningkey = abc \\\nname = Not this\n\temail = operator@example.invalid\n"],
    ["[alias]\n\tx = !echo \\\n[user]\n\tname = Not this\n"],
  ])("reads a continued value as git does: %j", async (text) => {
    const file = join(root, "continued-config");
    await writeFile(file, text);
    const git = async (key: string) =>
      fixtureGit(root, "config", "--file", file, "--get", key).catch(() => undefined);
    const [name, email] = [await git("user.name"), await git("user.email")];
    expect(parseUserIdentity(text)).toEqual({
      ...(name ? { name } : {}),
      ...(email ? { email } : {}),
    });
  });

  it("takes ~/.gitconfig first and the XDG file for what it lacks, and is not known without both", async () => {
    const home = join(root, "home");
    const xdg = join(root, "xdg");
    await mkdir(join(xdg, "git"), { recursive: true });
    await mkdir(home);
    expect(await operatorIdentity({ XDG_CONFIG_HOME: xdg }, home)).toBeUndefined();
    await writeFile(
      join(xdg, "git", "config"),
      "[user]\n\tname = Other\n\temail = operator@example.invalid\n",
    );
    await writeFile(join(home, ".gitconfig"), "[user]\n\tname = Fixture Operator\n");
    expect(await operatorIdentity({ XDG_CONFIG_HOME: xdg }, home)).toEqual(identity);
    expect(await operatorIdentity({}, home)).toBeUndefined();
  });
});
