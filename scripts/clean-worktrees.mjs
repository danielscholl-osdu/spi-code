// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

// Frees what finished worktrees can rebuild. It lists by default and never removes a worktree,
// a branch or a file an install or a build would not put back.
//   node scripts/clean-worktrees.mjs [--days <n>] [--delete]
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, statfsSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// What an install or a build puts back. scripts/land clears away a worktree on the same rule.
const REBUILT =
  /^!! ((?:.+\/)?(?:(?:node_modules|dist|build|coverage|\.turbo)\/|[^/]+\.tsbuildinfo))$/;
const HARMLESS = /^!! (?:(?:.+\/)?\.DS_Store|fixtures\/watch\/generated\/)$/;
const DAY = 24 * 60 * 60_000;

/** @param {string} directory @param {string[]} args */
const git = (directory, ...args) =>
  execFileSync("git", ["--no-optional-locks", "-C", directory, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });

/** @param {string} path @param {string} parent */
const within = (path, parent) => path === parent || path.startsWith(`${parent}${sep}`);

/** @param {string} worktree when anything last committed, staged or installed there */
function lastUsed(worktree) {
  const admin = resolve(worktree, git(worktree, "rev-parse", "--git-dir").trim());
  const marks = [
    join(admin, "HEAD"),
    join(admin, "index"),
    join(admin, "logs/HEAD"),
    join(worktree, "node_modules/.modules.yaml"),
  ];
  return Math.max(...marks.filter(existsSync).map((mark) => statSync(mark).mtimeMs));
}

/**
 * Why the worktree stays whole, or the rebuildable paths it holds.
 * @param {string} worktree
 * @param {{ days: number, busy: string[], now: number }} options busy holds what running
 *   processes name
 * @returns {{ kept: string } | { paths: string[] }}
 */
function judge(worktree, { days, busy, now }) {
  if (busy.some((line) => within(line, worktree) || line.includes(`${worktree}${sep}`))) {
    return { kept: "a process is using it" };
  }
  try {
    git(worktree, "merge-base", "--is-ancestor", "HEAD", "main");
  } catch {
    return { kept: "its head is not on main" };
  }
  if (days > 0 && now - lastUsed(worktree) < days * DAY)
    return { kept: `used in the last ${days} days` };
  const paths = [];
  const status = git(
    worktree,
    "-c",
    "core.quotePath=false",
    "status",
    "--porcelain",
    "--ignored=matching",
  );
  for (const line of status.split("\n")) {
    if (!line || HARMLESS.test(line)) continue;
    const rebuilt = REBUILT.exec(line)?.[1];
    if (!rebuilt) return { kept: "it holds work or data no commit has" };
    paths.push(join(worktree, rebuilt));
  }
  return paths.length ? { paths } : { kept: "nothing to reclaim" };
}

/**
 * Every linked worktree of the repository at root, other than the one running this.
 * @param {string} root
 * @param {{ days: number, busy: string[], now?: number }} options
 */
export function plan(root, { days, busy, now = Date.now() }) {
  const [main, ...linked] = git(root, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  const here = realpathSync.native(root);
  return linked
    .filter((path) => existsSync(path))
    .map((path) => realpathSync.native(path))
    .filter((path) => path !== here && path !== realpathSync.native(main ?? root))
    .map((worktree) => ({ worktree, ...judge(worktree, { days, busy, now }) }));
}

/** The working directory and command line of every running process. */
function running() {
  const read = (/** @type {string} */ file, /** @type {string[]} */ args) =>
    execFileSync(file, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n");
  // lsof exits 1 when it could not look at some process, with the rest still listed.
  let cwds;
  try {
    cwds = read("lsof", ["-d", "cwd", "-Fn"]);
  } catch (error) {
    const { stdout } = /** @type {{ stdout?: string }} */ (error);
    if (!stdout) throw error;
    cwds = stdout.split("\n");
  }
  return [
    ...cwds.filter((line) => line.startsWith("n")).map((line) => line.slice(1)),
    ...read("ps", ["-Ao", "command="]),
  ];
}

/** @param {string} root @param {string[]} args */
export async function main(root, args, busy = running()) {
  let days = 2;
  let remove = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--delete") remove = true;
    else if (args[index] === "--days" && /^\d+$/.test(args[index + 1] ?? "")) {
      days = Number(args[++index]);
    } else throw new Error("usage: node scripts/clean-worktrees.mjs [--days <n>] [--delete]");
  }
  const worktrees = plan(root, { days, busy });
  /** @type {Map<string, number>} */
  const kept = new Map();
  let reclaimable = 0;
  const free = () => {
    const { bavail, bsize } = statfsSync(root);
    return bavail * bsize;
  };
  const before = free();
  for (const entry of worktrees) {
    if ("kept" in entry) {
      kept.set(entry.kept, (kept.get(entry.kept) ?? 0) + 1);
      continue;
    }
    reclaimable++;
    console.log(
      `${remove ? "clearing" : "would clear"} ${entry.paths.length} paths in ${entry.worktree}`,
    );
    if (!remove) continue;
    for (const path of entry.paths) await rm(path, { recursive: true, force: true });
  }
  console.log(
    `\n${reclaimable} of ${worktrees.length} worktrees ${remove ? "cleared" : "can be cleared"}`,
  );
  for (const [why, count] of kept) console.log(`  ${count} kept: ${why}`);
  if (remove) console.log(`free disk grew by ${((free() - before) / 1e9).toFixed(1)} GB`);
  else if (reclaimable) console.log("run again with --delete to clear them");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = git(process.cwd(), "rev-parse", "--show-toplevel").trim();
  await main(root, process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
