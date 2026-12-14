// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { probeReport } from "./probe-report.js";

describe("SDK probe report", () => {
  it("reads SDK and bundled runtime versions from installed packages", () => {
    const report = probeReport({});
    expect(report.sdk).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(report.mxcSdk).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(report.copilotRuntime).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(report.commit).toMatch(/^[\da-f]{40}$/u);
    expect(report.binaries).toEqual({});
  });

  it("reports not read for unreadable manifests and missing or malformed versions", () => {
    const report = probeReport({}, (name) => {
      if (name === "@microsoft/mxc-sdk") throw new Error("Manifest could not be read");
      return { directory: ".", manifest: { name, version: null, copilotRuntime: {} } };
    });
    expect(report).toMatchObject({
      sdk: "not read",
      mxcSdk: "not read",
      copilotRuntime: "not read",
    });
  });
});
