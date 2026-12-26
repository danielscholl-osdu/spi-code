// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  clockFree,
  deal,
  longestFirst,
  macShiftedFiles,
  secondsOf,
  uncoveredSkips,
  weightsFrom,
  windowsMaySkip,
} from "./test-shards.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const testFiles = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "*.test.ts", "*.test.tsx"],
  { cwd: root, encoding: "utf8" },
)
  .split("\n")
  .filter(Boolean);
const itself = (file: string) => file;

it.each(["darwin", "win32"])(
  "puts every test file in exactly one shard, by the times of %s",
  (platform) => {
    const files = [...testFiles, "packages/core/src/nobody-timed-this.test.ts"];
    const seconds = (file: string) => secondsOf(file, platform);
    for (const count of [1, 2, 3, 4, 5]) {
      const shards = deal(files, count, itself, { seconds });

      expect(shards).toHaveLength(count);
      expect(shards.flat().sort()).toEqual([...files].sort());
      const loads = shards.map((shard) => shard.reduce((sum, file) => sum + seconds(file), 0));
      expect(Math.max(...loads) - Math.min(...loads)).toBeLessThan(5);
    }
  },
);

it("deals the longest file first, each to the shard with the least to do", () => {
  const times: Record<string, number> = { a: 9, b: 5, c: 4, d: 1, e: 1 };
  const seconds = (file: string) => times[file] ?? 0;

  expect(longestFirst(["e", "c", "d", "a", "b"], itself, seconds)).toEqual([
    "a",
    "b",
    "c",
    "d",
    "e",
  ]);
  expect(deal(["e", "c", "d", "a", "b"], 2, itself, { seconds })).toEqual([
    ["a", "d"],
    ["b", "c", "e"],
  ]);
  expect(deal(["e", "c", "d", "a", "b"], 2, itself, { seconds, firstHas: 12 })).toEqual([
    ["c"],
    ["a", "b", "d", "e"],
  ]);
});

it("counts a file nobody timed as an average small one, on the platform it runs on", () => {
  const weights = {
    platforms: ["macos", "windows"],
    other: [0.4, 0.3],
    files: { "slow.test.ts": [3, 40] },
  };

  expect(secondsOf("slow.test.ts", "darwin", weights)).toBe(3);
  expect(secondsOf("slow.test.ts", "win32", weights)).toBe(40);
  expect(secondsOf("new.test.ts", "darwin", weights)).toBe(0.4);
  expect(secondsOf("new.test.ts", "win32", weights)).toBe(0.3);
});

it("vitest runs every test once over the shards of the repository's config, untimed files too", () => {
  const directory = mkdtempSync(join(tmpdir(), "spi code shards-"));
  const long = "packages/host/src/scopes/git.test.ts";
  const files = [
    long,
    "scripts/one.test.ts",
    "scripts/two.test.ts",
    "packages/core/src/three.test.ts",
    "packages/core/test/four.test.ts",
  ];
  try {
    execFileSync("git", ["init", "--quiet", directory]);
    symlinkSync(join(root, "node_modules"), join(directory, "node_modules"), "junction");
    for (const file of files) {
      mkdirSync(join(directory, file, ".."), { recursive: true });
      writeFileSync(join(directory, file), 'import { it } from "vitest";\nit("runs", () => {});\n');
    }
    const run = (shard: string) => {
      const result = spawnSync(
        process.execPath,
        [
          join(root, "node_modules/vitest/vitest.mjs"),
          "run",
          ...["--config", join(root, "vitest.config.ts"), "--shard", shard],
          ...["--maxWorkers=1", "--reporter=json", "--outputFile.json=report.json"],
        ],
        {
          cwd: directory,
          encoding: "utf8",
          env: { ...process.env, SPI_TEST_CLOCK_SHIFT: "1" },
          timeout: 60_000,
        },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const report: { testResults: { name: string }[] } = JSON.parse(
        readFileSync(join(directory, "report.json"), "utf8"),
      );
      return report.testResults.map(({ name }) => files.find((file) => name.endsWith(file)));
    };

    const first = run("1/2");
    const second = run("2/2");

    expect(first).toEqual([long]);
    expect([...first, ...second].sort()).toEqual([...files].sort());
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 120_000);

it("knows a test file Windows may skip part of", () => {
  for (const source of [
    'it.skipIf(process.platform === "win32")("links", () => {});',
    "describe.runIf(posix)('links', () => {});",
    'if (process.platform === "win32") return;',
    "ctx.skip();",
    'it.skip("later", () => {});',
    'it.todo("later");',
  ])
    expect(windowsMaySkip(source), source).toBe(true);
  expect(windowsMaySkip('expect(titleBar("win32")).toEqual({ skipped: 0 });')).toBe(false);

  const files = macShiftedFiles();
  expect(files).toContain("packages/host/src/scopes/git.test.ts");
  expect(files.length).toBeLessThan(testFiles.length / 4);
  for (const file of files) expect(testFiles).toContain(file);
});

it("leaves only the two landing files out of the shifted pass on macOS", () => {
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const present = testFiles.filter((file) => existsSync(join(root, file)));

  expect(clockFree).toEqual(["scripts/land-keeps.test.ts", "scripts/land-together.test.ts"]);
  expect([...macShiftedFiles(), ...clockFree].sort()).toEqual(
    present.filter((file) => windowsMaySkip(read(file))).sort(),
  );
  // What the shift changes. A landing test that starts to use it belongs in the shifted pass.
  for (const file of [...clockFree, "scripts/land-fixture.ts"])
    expect(read(file), file).not.toMatch(/\bDate\b|\bTZ\b|\bSPI_TEST_|useFakeTimers|\bIntl\b/);
});

it("fails a shifted pass on Windows over a skip in any file but those macOS runs or clockFree names", () => {
  const directory = mkdtempSync(join(tmpdir(), "spi code skipped-"));
  const report = join(directory, "pass.json");
  const skipped = (...files: string[]) => {
    const testResults = files.map((file) => ({
      name: join(root, file),
      assertionResults: [{ status: "skipped" }],
    }));
    writeFileSync(report, JSON.stringify({ testResults }));
    return spawnSync(process.execPath, [join(root, "scripts/test-shards.mjs"), "skipped", report], {
      encoding: "utf8",
    });
  };
  try {
    const covered = skipped(...clockFree, "packages/host/src/scopes/git.test.ts");
    expect(covered.status, covered.stderr).toBe(0);

    const uncovered = skipped(...clockFree, "scripts/land-other.test.ts");
    expect(uncovered.status).toBe(1);
    expect(uncovered.stderr).toContain("  scripts/land-other.test.ts\n");
    expect(uncovered.stderr).not.toContain("land-keeps");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("lists past a deleted test file and stops at one it cannot read", () => {
  const directory = mkdtempSync(join(tmpdir(), "spi code shifted-"));
  try {
    execFileSync("git", ["init", "--quiet", directory]);
    for (const file of ["deleted.test.ts", "kept.test.ts", "unread.test.ts"])
      writeFileSync(join(directory, file), 'it.skip("later", () => {});\n');
    execFileSync("git", ["-C", directory, "add", "."]);
    rmSync(join(directory, "deleted.test.ts"));
    expect(macShiftedFiles(directory)).toEqual(["kept.test.ts", "unread.test.ts"]);

    // A folder under the file's name fails to read on every platform, whoever runs the test.
    rmSync(join(directory, "unread.test.ts"));
    mkdirSync(join(directory, "unread.test.ts"));
    expect(() => macShiftedFiles(directory)).toThrow();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("names a file that skipped a test macOS will not run shifted", () => {
  const file = (name: string, ...statuses: string[]) => ({
    name: `${root.replace(/[\\/]$/, "")}${sep}${name.replaceAll("/", sep)}`,
    assertionResults: statuses.map((status) => ({ status })),
  });
  const report = {
    testResults: [
      file("scripts/ran.test.ts", "passed", "failed"),
      file("scripts/covered.test.ts", "passed", "skipped"),
      file("packages/host/src/hidden.test.ts", "passed", "pending"),
      file("packages/host/src/later.test.ts", "todo"),
    ],
  };

  expect(uncoveredSkips(report, ["scripts/covered.test.ts"])).toEqual([
    "packages/host/src/hidden.test.ts",
    "packages/host/src/later.test.ts",
  ]);
});

it("records the median of a platform's runs and lists only the slow files", () => {
  const rows = (...entries: [string, number | null, number | null][]) =>
    entries.map(([file, asIs, shifted]) => ({ file, seconds: [asIs, shifted] }));

  expect(
    weightsFrom([
      {
        platform: "macos",
        rows: rows(["slow.test.ts", 10, null], ["quick.test.ts", 0.5, null], ["b.test.ts", 1, 1]),
      },
      { platform: "macos", rows: rows(["slow.test.ts", 20, 14.04]) },
      {
        platform: "windows",
        rows: rows(["slow.test.ts", null, 31], ["quick.test.ts", null, 1.5]),
      },
      { platform: "windows", rows: rows(["windows-only.test.ts", 6, 8]) },
    ]),
  ).toEqual({
    platforms: ["macos", "windows"],
    other: [0.8, 1.3],
    files: { "slow.test.ts": [14, 31], "windows-only.test.ts": [7, 7] },
  });
});
