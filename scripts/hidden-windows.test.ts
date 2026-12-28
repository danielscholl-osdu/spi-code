// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

// The packaged app has no console, so on Windows a program started without windowsHide opens a window.
const HIDES = [
  "apps/desktop/src/host-tree.ts",
  "apps/desktop/src/updates/install.ts",
  "packages/host/src/env/shell-environment.ts",
  "packages/host/src/exec/host-exec.ts",
  "packages/host/src/scopes/git.ts",
  "packages/tools/src/git/installer.ts",
  "packages/tools/src/installer.ts",
];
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
    ["grep", "-l", "--untracked", "node:child_process", "--", "apps/*/src/*", "packages/*/src/*"],
    { cwd: root, encoding: "utf8" },
  )
    .split("\n")
    .filter((path) => path && !/\.test\.|\/fixtures\//.test(path));
  expect(found.sort()).toEqual([...HIDES, ...STARTS_NOTHING_IN_THE_WINDOWS_APP].sort());
  for (const path of HIDES)
    expect(readFileSync(join(root, path), "utf8"), path).toContain("windowsHide: true");
});
