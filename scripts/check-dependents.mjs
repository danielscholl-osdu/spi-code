// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

// Reads changed paths on stdin and prints the vitest projects scripts/check --quick runs whole,
// with --rest the projects it leaves to vitest --changed, and with --files the extra test files
// that read changed source, style, docs, workflows or generated watch fixtures from disk.
// Packages import each other's built output, which vitest --changed does not follow, and tests
// read fixtures, styles, docs and shell scripts from disk.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { generatorInputs } from "./watch-inputs.mjs";

const repository = fileURLToPath(new URL("..", import.meta.url));

const FULL_SUITE_INPUTS = new Set([
  "packages/host/test/tsconfig.json",
  "pnpm-lock.yaml",
  "tsconfig.base.json",
]);
const WATCH_SCRIPT = /^scripts\/watch-[^/]*\.mjs$/;

const GENERATED_FIXTURE_PREFIX = ["fixtures", "watch", "generated", ""].join("/");
const WATCH_GENERATOR_MODULES = new Set([
  "packages/host/test/watch/outputs.ts",
  "scripts/watch-generated.mjs",
]);

const STATIC_IMPORT =
  /^\s*(?:import\s+(?!type\s)(?:[^;]*?\sfrom\s*)?|export\s+(?:\*|\{)[^;]*?\sfrom\s*)"([^"]+)"/gm;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*"([^"]+)"\s*\)/g;
const DISK_READ =
  /^\s*import\s+(?:\{[^}]*\b(?:readFileSync|readFile|readdirSync|directoryPaths)\b|\*\s+as\s+\w+\s+from\s+"node:fs(?:\/promises)?"|\w+\s+from\s+"node:fs(?:\/promises)?")/m;
const DIR_SCAN =
  /^\s*import\s+(?:\{[^}]*\b(?:readdirSync|directoryPaths)\b|\*\s+as\s+\w+\s+from\s+"node:fs(?:\/promises)?"|\w+\s+from\s+"node:fs(?:\/promises)?")/m;
const SELF_DIR =
  /(?:new URL\("\.", import\.meta\.url\)|dirname\(fileURLToPath\(import\.meta\.url\)\))/;
const LITERAL = /["'`]([^"'`\n]{2,120})["'`]/g;

/** @param {string} path */
function projectOf(path) {
  return path.startsWith("scripts/") ? "scripts" : path.split("/").slice(0, 2).join("/");
}

/** @param {string} path */
export function isFullSuiteInput(path) {
  return path.startsWith("fixtures/") || FULL_SUITE_INPUTS.has(path) || WATCH_SCRIPT.test(path);
}

/**
 * @param {string} root
 * @param {readonly string[]} [extraPaths] additional repository-relative paths (e.g. deleted files in a diff)
 * @returns {{ existing: string[], files: Set<string>, dirs: Set<string> }}
 */
function repoIndex(root, extraPaths = []) {
  const listed = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  const existing = listed.filter((path) => existsSync(join(root, path)));
  /** @type {Set<string>} */
  const files = new Set([...listed, ...extraPaths]);
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const file of files) {
    let dir = posix.dirname(file);
    while (dir && dir !== ".") {
      dirs.add(dir);
      dir = posix.dirname(dir);
    }
  }
  return { existing, files, dirs };
}

/**
 * @param {string} from
 * @param {string} specifier
 * @param {Set<string>} files
 * @returns {string | undefined}
 */
function resolveRelative(from, specifier, files) {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
  const target = posix.normalize(posix.join(posix.dirname(from), specifier.replace(/\?raw$/, "")));
  if (target.startsWith("..")) return undefined;
  return [target.replace(/\.js$/, ".ts"), target.replace(/\.js$/, ".tsx"), target].find(
    (candidate) => files.has(candidate),
  );
}

/**
 * @param {string} root
 * @returns {Map<string, string[]>} workspace directory to the workspace directories it depends on
 */
export function workspaceDependencies(root) {
  /** @type {Map<string, { directory: string, needs: string[] }>} */
  const byName = new Map();
  for (const group of ["apps", "packages"]) {
    if (!existsSync(join(root, group))) continue;
    for (const entry of readdirSync(join(root, group), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const directory = `${group}/${entry.name}`;
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(join(root, directory, "package.json"), "utf8"));
      } catch {
        continue;
      }
      const needs = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
      byName.set(manifest.name, { directory, needs });
    }
  }
  return new Map(
    [...byName.values()].map(({ directory, needs }) => [
      directory,
      needs.flatMap((name) => byName.get(name)?.directory ?? []),
    ]),
  );
}

/**
 * @param {string} root
 * @returns {Map<string, string[]>} each design/ file a workspace test names to the projects of those tests
 */
export function designReaders(root) {
  const { existing } = repoIndex(root);
  /** @type {Map<string, Set<string>>} */
  const readers = new Map();
  for (const test of existing.filter((path) => /^(?:apps|packages)\/.*\.test\.tsx?$/.test(path))) {
    const project = projectOf(test);
    for (const [read] of readFileSync(join(root, test), "utf8").matchAll(/\bdesign\/[\w.-]+/g)) {
      readers.set(read, (readers.get(read) ?? new Set()).add(project));
    }
  }
  return new Map([...readers].map(([read, projects]) => [read, [...projects]]));
}

/**
 * Every test file that directly or transitively imports the watch fixture generator or reads
 * the generated watch fixtures directory.
 * @param {string} root
 * @returns {string[]} sorted repository-relative test paths
 */
export function watchFixtureReaders(root) {
  const { existing, files } = repoIndex(root);
  const sources = existing.filter((path) =>
    /^(?:apps|packages|scripts)\/.*\.(?:tsx?|mjs)$/.test(path),
  );
  /** @type {Set<string>} */
  const seed = new Set();
  /** @type {Map<string, Set<string>>} */
  const importers = new Map();
  for (const file of sources) {
    const source = readFileSync(join(root, file), "utf8");
    if (source.includes(GENERATED_FIXTURE_PREFIX)) seed.add(file);
    for (const pattern of [STATIC_IMPORT, DYNAMIC_IMPORT]) {
      for (const [, specifier = ""] of source.matchAll(pattern)) {
        const target = resolveRelative(file, specifier, files);
        if (!target) continue;
        if (WATCH_GENERATOR_MODULES.has(target)) seed.add(file);
        const list = importers.get(target) ?? new Set();
        list.add(file);
        importers.set(target, list);
      }
    }
  }
  const reached = new Set(seed);
  const queue = [...seed];
  for (let current = queue.pop(); current !== undefined; current = queue.pop()) {
    for (const importer of importers.get(current) ?? []) {
      if (reached.has(importer)) continue;
      reached.add(importer);
      queue.push(importer);
    }
  }
  return [...reached].filter((path) => /\.test\.tsx?$/.test(path)).sort();
}

/**
 * Every test file that reads repository files or directories from disk (source, styles, docs,
 * workflows, rulesets, manifests) mapped to the exact file paths and "dir/" prefixes it reads.
 * @param {string} root
 * @param {readonly string[]} [extraPaths] additional paths (e.g. deleted files from a diff) to keep matchable
 * @returns {Map<string, string[]>}
 */
export function diskReaders(root, extraPaths = []) {
  const { existing, files, dirs } = repoIndex(root, extraPaths);
  /** @type {Map<string, string[]>} */
  const readers = new Map();
  for (const test of existing) {
    if (!/^(?:apps|packages|scripts)\/.*\.test\.tsx?$/.test(test)) continue;
    const source = readFileSync(join(root, test), "utf8");
    if (!DISK_READ.test(source)) continue;
    const scansDir = DIR_SCAN.test(source);
    const project = projectOf(test);
    const directory = posix.dirname(test);
    /** @type {Set<string>} */
    const targets = new Set();

    if (scansDir && SELF_DIR.test(source)) targets.add(`${directory}/`);

    for (const [, raw0 = ""] of source.matchAll(LITERAL)) {
      let raw = raw0;
      const expr = raw.indexOf("${");
      if (expr !== -1) raw = raw.slice(0, expr);
      raw = raw.replace(/\?raw$/, "").replace(/\/+$/, "");
      if (!raw || raw.startsWith("http") || raw.startsWith("/") || raw === "." || raw === "..") {
        continue;
      }
      /** @type {string[]} */
      const candidates = [];
      if (raw.startsWith("./") || raw.startsWith("../")) {
        const resolved = posix.normalize(posix.join(directory, raw));
        if (!resolved.startsWith("..")) candidates.push(resolved);
      } else if (raw.includes("/")) {
        candidates.push(raw);
        if (project !== "scripts") candidates.push(`${project}/src/${raw}`);
      } else if (raw === "AGENTS.md" || raw === "package.json" || raw === ".agents") {
        candidates.push(raw);
      } else if (scansDir && (raw === "apps" || raw === "packages")) {
        candidates.push(raw);
      }
      for (const candidate of candidates) {
        if (candidate === test) continue;
        if (files.has(candidate)) {
          targets.add(candidate);
          // Tests like packages/threads/src/import-boundary.test.ts locate their package root via
          // dirname(fileURLToPath(new URL("../package.json", import.meta.url))) and scan it.
          if (scansDir && candidate.endsWith("/package.json")) {
            targets.add(`${posix.dirname(candidate)}/`);
          }
        } else if ((scansDir || candidate === ".agents") && dirs.has(candidate)) {
          targets.add(`${candidate}/`);
        }
      }
    }
    if (targets.size > 0) readers.set(test, [...targets].sort());
  }
  return readers;
}

/**
 * @param {string} root
 * @returns {Map<string, number>}
 */
function projectTestCounts(root) {
  const { existing } = repoIndex(root);
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const path of existing) {
    if (!/^(?:apps|packages|scripts)\/.*\.test\.tsx?$/.test(path)) continue;
    const project = projectOf(path);
    counts.set(project, (counts.get(project) ?? 0) + 1);
  }
  return counts;
}

/**
 * @param {string[]} changed repository-relative paths, forward slashes
 * @param {Map<string, string[]>} dependencies
 * @param {(path: string) => boolean} [isGeneratorInput] whether a change to the path can change the generated watch fixtures
 * @param {Map<string, string[]>} [readersOfDesign] each design/ file a test reads to the projects of those tests
 * @param {string[]} [readersOfWatch] test files that read generated watch fixtures
 * @param {Map<string, number>} [testCounts] test file counts per project
 * @returns {string[]} vitest project names to run whole, sorted
 */
export function wholeProjects(
  changed,
  dependencies,
  isGeneratorInput = generatorInputs(repository),
  readersOfDesign = designReaders(repository),
  readersOfWatch = watchFixtureReaders(repository),
  testCounts = projectTestCounts(repository),
) {
  const directories = [...dependencies.keys()];
  if (changed.some(isFullSuiteInput)) return [...directories, "scripts"].sort();
  const touched = directories.filter((directory) =>
    changed.some((path) => path.startsWith(`${directory}/`)),
  );
  // A dependent runs whole even when it has changes of its own: those select only what
  // imports them, not what reads the package it depends on.
  const whole = new Set();
  for (let frontier = touched; frontier.length > 0; ) {
    const next = [];
    for (const [directory, needs] of dependencies) {
      if (!whole.has(directory) && needs.some((need) => frontier.includes(need))) {
        whole.add(directory);
        next.push(directory);
      }
    }
    frontier = next;
  }
  if (changed.some((path) => path.startsWith("scripts/") && !/\.tsx?$/.test(path))) {
    whole.add("scripts");
  }
  for (const path of changed)
    for (const project of readersOfDesign.get(path) ?? []) whole.add(project);
  if (changed.some((path) => isGeneratorInput(path))) {
    /** @type {Map<string, number>} */
    const watchByProject = new Map();
    for (const test of readersOfWatch) {
      const project = projectOf(test);
      watchByProject.set(project, (watchByProject.get(project) ?? 0) + 1);
    }
    for (const [project, count] of watchByProject) {
      const total = testCounts.get(project) ?? 0;
      if (total > 0 && count * 2 >= total) whole.add(project);
    }
  }
  return [...whole].sort();
}

/**
 * The projects left for the import-following run: every one that does not run whole.
 * @param {string[]} whole
 * @param {Map<string, string[]>} dependencies
 * @returns {string[]} sorted
 */
export function restProjects(whole, dependencies) {
  return [...dependencies.keys(), "scripts"].filter((project) => !whole.includes(project)).sort();
}

/**
 * Individual test files outside whole projects that scripts/check --quick must run because they
 * read a changed file/directory from disk or read generated watch fixtures when a generator input
 * changed.
 * @param {string[]} changed
 * @param {string[]} whole
 * @param {(path: string) => boolean} [isGeneratorInput]
 * @param {Map<string, string[]>} [readersOfDisk]
 * @param {string[]} [readersOfWatch]
 * @returns {string[]} sorted repository-relative test paths
 */
export function extraTestFiles(
  changed,
  whole,
  isGeneratorInput = generatorInputs(repository),
  readersOfDisk = diskReaders(repository, changed),
  readersOfWatch = watchFixtureReaders(repository),
) {
  const wholeSet = new Set(whole);
  /** @type {Set<string>} */
  const selected = new Set();
  for (const [test, targets] of readersOfDisk) {
    if (wholeSet.has(projectOf(test))) continue;
    if (
      changed.some((path) =>
        targets.some((target) =>
          target.endsWith("/") ? path.startsWith(target) : path === target,
        ),
      )
    ) {
      selected.add(test);
    }
  }
  if (changed.some((path) => isGeneratorInput(path))) {
    for (const test of readersOfWatch) {
      if (!wholeSet.has(projectOf(test))) selected.add(test);
    }
  }
  return [...selected].sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const delimiter = args.has("-z") || args.has("--nul") ? "\0" : "\n";
  const changed = [...new Set(readFileSync(0, "utf8").split(delimiter).filter(Boolean))];
  const dependencies = workspaceDependencies(repository);
  const isGeneratorInput = generatorInputs(repository);
  const readersOfWatch = watchFixtureReaders(repository);
  const whole = wholeProjects(
    changed,
    dependencies,
    isGeneratorInput,
    designReaders(repository),
    readersOfWatch,
    projectTestCounts(repository),
  );
  const output = args.has("--rest")
    ? restProjects(whole, dependencies)
    : args.has("--files")
      ? extraTestFiles(
          changed,
          whole,
          isGeneratorInput,
          diskReaders(repository, changed),
          readersOfWatch,
        )
      : whole;
  for (const item of output) {
    process.stdout.write(`${item}${delimiter}`);
  }
}
