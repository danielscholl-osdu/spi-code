// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { defaultSmokeReportPath, launchSmoke, unbundledSmokeArgs } from "./smoke-launch.js";
import { SMOKE_TIMEOUT_MS } from "./smoke-report.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

it.each([false, true])("isolates and cleans Electron user-data even on failure (%s)", (fail) => {
  let directory = "";
  const failure = new Error("Fixture Electron failure");
  vi.mocked(execFileSync).mockImplementationOnce((_executable, args, options) => {
    directory = args?.find((arg) => arg.startsWith("--user-data-dir="))?.slice(16) ?? "";
    expect(existsSync(directory)).toBe(true);
    writeFileSync(join(directory, "fixture.sqlite"), "fixture");
    expect(args).toContain("--smoke");
    expect(options).toMatchObject({
      env: { PATH: "fixture" },
      timeout: SMOKE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    expect(options?.env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
    if (fail) throw failure;
    return Buffer.alloc(0);
  });
  const run = () =>
    launchSmoke("fixture-electron", [], { PATH: "fixture", ELECTRON_RUN_AS_NODE: "1" });
  if (fail) expect(run).toThrow(failure);
  else expect(run).not.toThrow();
  expect(directory).not.toBe("");
  expect(existsSync(directory)).toBe(false);
});

it("defaults unbundled smoke reports to each worktree's build directory", () => {
  const firstRoot = resolve("/worktrees", "alpha");
  const secondRoot = resolve("/worktrees", "beta");
  const firstUrl = pathToFileURL(join(firstRoot, "apps/desktop/dist/smoke-launch.js")).href;
  const secondUrl = pathToFileURL(join(secondRoot, "apps/desktop/dist/smoke-launch.js")).href;

  const first = unbundledSmokeArgs(["--force-device-scale-factor=1.25"], {}, firstUrl);
  const second = unbundledSmokeArgs([], {}, secondUrl);

  expect(first).toEqual([
    ".",
    "--smoke-report",
    defaultSmokeReportPath(firstUrl),
    "--force-device-scale-factor=1.25",
  ]);
  expect(first[2]).toBe(join(firstRoot, "apps/desktop/build/smoke-local/smoke.json"));
  expect(second[2]).toBe(join(secondRoot, "apps/desktop/build/smoke-local/smoke.json"));
  expect(first[2]).not.toBe(second[2]);
});

it("preserves explicit --smoke-report flags and SPI_CODE_SMOKE_REPORT env overrides", () => {
  expect(unbundledSmokeArgs(["--smoke-report", "/custom/smoke.json"], {})).toEqual([
    ".",
    "--smoke-report",
    "/custom/smoke.json",
  ]);
  expect(unbundledSmokeArgs(["--smoke-report=/custom/smoke.json"], {})).toEqual([
    ".",
    "--smoke-report=/custom/smoke.json",
  ]);
  expect(unbundledSmokeArgs([], { SPI_CODE_SMOKE_REPORT: "/env/smoke.json" })).toEqual(["."]);
  expect(unbundledSmokeArgs([], { spi_code_smoke_report: "/env/smoke.json" })).toEqual(["."]);
});
