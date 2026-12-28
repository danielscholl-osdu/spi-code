// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { hostLaunch } from "./host-launch.js";

it("does not let inherited stub flags alter a packaged normal launch", () => {
  const env = { SPI_CODE_STUB_MODEL: "1", spi_code_stub_model: "1", PATH: "/bin" };
  expect(hostLaunch(true, false, false, env)).toEqual({ args: [], env: { PATH: "/bin" } });
  expect(env.SPI_CODE_STUB_MODEL).toBe("1");
});

it.each([true, false])("passes explicit stub mode for smoke (packaged=%s)", (packaged) => {
  expect(hostLaunch(packaged, true, false, {})).toEqual({
    args: ["--stub-model", "--smoke"],
    env: {},
  });
});

it("allows the development stub but never substitutes it for a live proof", () => {
  expect(hostLaunch(false, false, false, { SPI_CODE_STUB_MODEL: "1" }).args).toEqual([
    "--stub-model",
  ]);
  expect(hostLaunch(false, false, true, { SPI_CODE_STUB_MODEL: "1" }).args).toEqual([]);
});

it("keeps Node's tracing, which prints each child's environment, out of the host", () => {
  const traced = { NODE_DEBUG: "child_process", NODE_DEBUG_NATIVE: "*", node_debug: "*" };
  expect(hostLaunch(true, false, false, { ...traced, PATH: "/bin" }).env).toEqual({ PATH: "/bin" });

  const token = "made-up-access-token";
  // Electron's entry point installs the pinned binary on first use.
  const electron: string = createRequire(import.meta.url)("electron");
  const started = (env: NodeJS.ProcessEnv) =>
    spawnSync(
      electron,
      [
        "-e",
        `require("node:child_process").spawnSync(process.execPath, ["-e", ""], {
          env: { ...process.env, GH_TOKEN: "${token}" }, stdio: "ignore",
        })`,
      ],
      { env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8" },
    );
  const inherited = { ...process.env, NODE_DEBUG: "child_process" };
  expect(started(inherited).stderr).toContain(token);
  const launched = started(hostLaunch(true, false, false, inherited).env);
  expect(launched).toMatchObject({ status: 0 });
  expect(launched.stderr).not.toContain(token);
}, 60_000);
