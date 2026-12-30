// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

// The packaged app has no console, so on Windows a program started without windowsHide opens a window.
// Each file with how many of its starts hide theirs.
const HIDES: Record<string, number> = {
  "apps/desktop/src/host-tree.ts": 1,
  "apps/desktop/src/updates/install.ts": 1,
  "packages/host/src/env/shell-environment.ts": 1,
  "packages/host/src/exec/host-exec.ts": 2,
  "packages/host/src/jobs/spi-process.ts": 1,
  "packages/host/src/scopes/git.ts": 1,
  "packages/tools/src/git/installer.ts": 1,
  "packages/tools/src/installer.ts": 2,
};
const STARTS_NOTHING_IN_THE_WINDOWS_APP = [
  "apps/desktop/src/smoke-launch.ts",
  "packages/host/src/copilot/probe-report.ts",
  "packages/host/src/exec/gh-processes.ts",
  "packages/host/src/sandbox/probe.ts",
  "packages/host/src/sandbox/seatbelt.ts",
];

it("knows every file that can start a program, and that it hides the window", () => {
  const found = execFileSync(
    "git",
    [
      ...["grep", "-lE", "--untracked", "[\"'](node:)?child_process[\"']"],
      ...["--", "apps/*/src/*", "packages/*/src/*"],
    ],
    { cwd: root, encoding: "utf8" },
  )
    .split("\n")
    .filter((path) => path && !/\.test\.|\/fixtures\//.test(path));
  expect(found.sort()).toEqual(
    [...Object.keys(HIDES), ...STARTS_NOTHING_IN_THE_WINDOWS_APP].sort(),
  );
  for (const [path, starts] of Object.entries(HIDES)) {
    const source = readFileSync(join(root, path), "utf8");
    expect(source.split("windowsHide: true").length - 1, path).toBe(starts);
  }
});
