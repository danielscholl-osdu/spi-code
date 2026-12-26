// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

// Splits a test pass over CI runners by recorded seconds.
//   node scripts/test-shards.mjs mac-shifted      print the test files macOS runs with the clock shifted
//   node scripts/test-shards.mjs skipped <report> fail when a vitest JSON report has a skipped test
//                                                 that neither they nor clockFree name
//   node scripts/test-shards.mjs record <folder>  rewrite test-weights.json from a run's timings:
//                      gh run download <run> --pattern 'timings-*' --dir <folder>
import { execFileSync } from "node:child_process";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Seconds per test file on each platform. A file quicker than SLOW on both is not listed, and
 * other is what such a file takes on average.
 * @typedef {{ platforms: string[], other: number[], files: Record<string, number[]> }} Weights
 */

const root = fileURLToPath(new URL("..", import.meta.url));
const weightsPath = join(root, "scripts/test-weights.json");
const SLOW = 2;

/** @type {Weights} */
const recorded = JSON.parse(readFileSync(weightsPath, "utf8"));

/**
 * What a test file takes on this platform. A file nobody timed yet counts as an average small one.
 * @param {string} file repository-relative, forward slashes
 * @param {string} [platform]
 * @param {Weights} [weights]
 */
export function secondsOf(file, platform = process.platform, weights = recorded) {
  const column = weights.platforms.indexOf(platform === "win32" ? "windows" : "macos");
  return (weights.files[file] ?? weights.other)[column] ?? 0;
}

/**
 * Longest first, then by name, so every runner sorts one commit's files the same way.
 * @template T
 * @param {T[]} items
 * @param {(item: T) => string} fileOf
 * @param {(file: string) => number} [seconds]
 * @returns {T[]}
 */
export function longestFirst(items, fileOf, seconds = (file) => secondsOf(file)) {
  return items
    .map((item) => ({ item, file: fileOf(item) }))
    .sort((a, b) => seconds(b.file) - seconds(a.file) || (a.file < b.file ? -1 : 1))
    .map(({ item }) => item);
}

/**
 * Deals the items over count shards, each to the one with the least to do so far.
 * @template T
 * @param {T[]} items
 * @param {number} count
 * @param {(item: T) => string} fileOf
 * @param {{ seconds?: (file: string) => number, firstHas?: number }} [options] firstHas is what
 *   the first shard's runner spends on work that is not a test, in test seconds
 * @returns {T[][]}
 */
export function deal(
  items,
  count,
  fileOf,
  { seconds = (file) => secondsOf(file), firstHas = 0 } = {},
) {
  const shards = Array.from({ length: count }, (_, index) => ({
    load: index === 0 ? firstHas : 0,
    items: /** @type {T[]} */ ([]),
  }));
  for (const item of longestFirst(items, fileOf, seconds)) {
    const shard = shards.reduce((least, next) => (next.load < least.load ? next : least));
    shard.load += seconds(fileOf(item));
    shard.items.push(item);
  }
  return shards.map((shard) => shard.items);
}

/**
 * Whether Windows may skip part of the test file: it names the platform or skips a test. macOS
 * runs these again with the clock shifted; Windows runs every other file that way.
 * @param {string} source
 */
export const windowsMaySkip = (source) =>
  /process\.platform|\b(?:skipIf|runIf|skip|todo)\(/.test(source);

/**
 * Test files Windows skips whole that no CI runner repeats with the clock shifted. The shift moves
 * Date and the zone of the test process alone: these tests read neither, and scripts/land and the
 * commands it runs get an environment without the zone and read the machine's own clock.
 */
export const clockFree = ["scripts/land-keeps.test.ts", "scripts/land-together.test.ts"];

/**
 * @param {string} [directory]
 * @returns {string[]} the test files Windows may skip part of, but for clockFree
 */
export function macShiftedFiles(directory = root) {
  return execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "*.test.ts", "*.test.tsx"],
    { cwd: directory, encoding: "utf8" },
  )
    .split("\0")
    .filter((file) => file && !clockFree.includes(file))
    .filter((file) => windowsMaySkip(readTest(join(directory, file))))
    .sort();
}

/** @param {string} path @returns {string} empty for a file the working tree deleted */
function readTest(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
}

/**
 * The files of a vitest JSON report with a test that did not run, other than those macOS covers.
 * @param {{ testResults: { name: string, assertionResults: { status: string }[] }[] }} report
 * @param {string[]} covered
 * @param {string} [directory]
 */
export function uncoveredSkips(report, covered, directory = root) {
  return report.testResults
    .filter((file) =>
      file.assertionResults.some(({ status }) => status !== "passed" && status !== "failed"),
    )
    .map((file) => relative(directory, file.name).split("\\").join("/"))
    .filter((file) => !covered.includes(file))
    .sort();
}

/** @param {number[]} values */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * Weights from the timings.json files of one or more runs, taking the median of what each
 * platform recorded for a file.
 * @param {{ platform: string, rows: { file: string, seconds: (number | null)[] }[] }[]} timings
 * @returns {Weights}
 */
export function weightsFrom(timings) {
  const platforms = ["macos", "windows"];
  /** @type {Map<string, number[][]>} */
  const seen = new Map();
  for (const { platform, rows } of timings) {
    for (const { file, seconds } of rows) {
      const columns = seen.get(file) ?? platforms.map(() => []);
      for (const value of seconds)
        if (value !== null) columns[platforms.indexOf(platform)]?.push(value);
      seen.set(file, columns);
    }
  }
  const round = (/** @type {number} */ value) => Math.round(value * 10) / 10;
  const files = [...seen]
    .map(([file, columns]) => ({
      file,
      seconds: columns.map((values) => median(values.length ? values : columns.flat())),
    }))
    .sort((a, b) => (a.file < b.file ? -1 : 1));
  const small = files.filter(({ seconds }) => Math.max(...seconds) < SLOW);
  return {
    platforms,
    other: platforms.map((_, column) =>
      round(small.reduce((sum, { seconds }) => sum + (seconds[column] ?? 0), 0) / small.length),
    ),
    files: Object.fromEntries(
      files
        .filter((entry) => !small.includes(entry))
        .map(({ file, seconds }) => [file, seconds.map(round)]),
    ),
  };
}

/** @param {string[]} args */
function main([command, argument, ...extra]) {
  if (command === "mac-shifted" && argument === undefined) {
    for (const file of macShiftedFiles()) console.log(file);
    return;
  }
  if (command === "skipped" && argument && !extra.length) {
    const files = uncoveredSkips(JSON.parse(readFileSync(argument, "utf8")), [
      ...macShiftedFiles(),
      ...clockFree,
    ]);
    if (!files.length) return;
    console.error(
      `These files skip a test here, and no runner would run it with the clock shifted:\n${files.map((file) => `  ${file}`).join("\n")}\nName process.platform or call skipIf in the test file itself.`,
    );
    process.exit(1);
  }
  if (command === "record" && argument && !extra.length) {
    const timings = globSync("**/timings.json", { cwd: argument }).map((path) => ({
      platform: basename(dirname(path)).split("-")[1] ?? "",
      rows: JSON.parse(readFileSync(join(argument, path), "utf8")).rows,
    }));
    const { files, ...rest } = weightsFrom(timings);
    const lines = Object.entries(files).map(
      ([file, seconds]) => `    ${JSON.stringify(file)}: [${seconds.join(", ")}]`,
    );
    writeFileSync(
      weightsPath,
      `{
  "platforms": [${rest.platforms.map((name) => JSON.stringify(name)).join(", ")}],
  "other": [${rest.other.join(", ")}],
  "files": {
${lines.join(",\n")}
  }
}
`,
    );
    console.log(`${lines.length} files of ${SLOW} s or more, from ${timings.length} timings`);
    return;
  }
  console.error(
    "usage: node scripts/test-shards.mjs mac-shifted | skipped <report> | record <folder>",
  );
  process.exit(2);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
