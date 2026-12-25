// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main, plan } from "./clean-worktrees.mjs";

let sandbox: string;
let root: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=f@example.test", ...args], {
    cwd,
    encoding: "utf8",
  });

const write = (directory: string, path: string) => {
  mkdirSync(dirname(join(directory, path)), { recursive: true });
  writeFileSync(join(directory, path), "contents\n");
};

/** A worktree at main holding an install and a build, then whatever `change` adds. */
function worktree(name: string, change: (directory: string) => void = () => {}) {
  const directory = join(sandbox, name);
  git(root, "worktree", "add", "--quiet", "--detach", directory, "main");
  for (const path of ["node_modules/a/index.js", "packages/core/dist/a.js", "tsconfig.tsbuildinfo"])
    write(directory, path);
  change(directory);
  return directory;
}

beforeEach(() => {
  sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "spi-clean-")));
  root = join(sandbox, "main");
  mkdirSync(root);
  git(root, "init", "--quiet", "-b", "main");
  writeFileSync(join(root, ".gitignore"), "node_modules/\ndist/\n*.tsbuildinfo\nfixtures/local/\n");
  write(root, "packages/core/src/a.ts");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "--no-gpg-sign", "-m", "base");
});
afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

// The file system's clock, which the shifted pass does not move as it moves Date.now.
const written = () => statSync(join(root, ".gitignore")).mtimeMs;
const later = () => written() + 3 * 24 * 60 * 60_000;

it("clears only a merged, idle, unused worktree that holds nothing but what is rebuilt", () => {
  const spent = worktree("spent");
  worktree("edited", (at) => write(at, "packages/core/src/new.ts"));
  worktree("data", (at) => write(at, "fixtures/local/recorded.json"));
  worktree("unmerged", (at) => {
    write(at, "packages/core/src/b.ts");
    git(at, "add", "packages/core/src/b.ts");
    git(at, "commit", "--quiet", "--no-gpg-sign", "-m", "ahead");
  });
  const inUse = worktree("in-use");

  const result = plan(root, { days: 2, busy: [join(inUse, "packages")], now: later() });

  expect(Object.fromEntries(result.map((entry) => [entry.worktree, "kept" in entry]))).toEqual({
    [spent]: false,
    [join(sandbox, "data")]: true,
    [join(sandbox, "edited")]: true,
    [inUse]: true,
    [join(sandbox, "unmerged")]: true,
  });
});

it("keeps a worktree used within the days asked for", () => {
  worktree("fresh");
  expect(plan(root, { days: 2, busy: [], now: written() })).toEqual([
    { worktree: join(sandbox, "fresh"), kept: "used in the last 2 days" },
  ]);
});

it("lists without removing, and with --delete removes what is rebuilt and nothing else", async () => {
  const spent = worktree("spent");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await main(root, ["--days", "0"], []);
    expect(existsSync(join(spent, "node_modules"))).toBe(true);
    await main(root, ["--days", "0", "--delete"], []);
  } finally {
    log.mockRestore();
  }
  for (const path of ["node_modules", "packages/core/dist", "tsconfig.tsbuildinfo"])
    expect(existsSync(join(spent, path)), path).toBe(false);
  expect(existsSync(join(spent, "packages/core/src/a.ts"))).toBe(true);
});
