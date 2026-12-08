// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { assetNames, signingName, stageAssets } from "./release-assets.mjs";

vi.mock("node:child_process", { spy: true });

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  { name: "notarized Developer ID without CSC_LINK", signed: true },
  { name: "unreadable ZIP", extract: 1 },
  { name: "invalid signature", verify: 1 },
  {
    name: "ad-hoc signature despite CSC_LINK",
    identity: "Signature=adhoc",
    certificate: "fixture",
  },
  { name: "Developer ID without notarization", gatekeeper: "source=Developer ID" },
  { name: "Gatekeeper refusal", assess: 1 },
])("marks the staged macOS ZIP according to $name", async (row) => {
  const root = await mkdtemp(join(tmpdir(), "spi-release-assets-"));
  try {
    vi.stubEnv("CSC_LINK", row.certificate);
    vi.mocked(spawnSync).mockImplementation((command, args) => {
      const result = (status: number, stderr = "") => ({
        pid: 1,
        status,
        signal: null,
        output: [null, "", stderr],
        stdout: "",
        stderr,
      });
      if (command === "/usr/bin/ditto") {
        expect(args?.[2]).toBe(join(root, "release", "SPI-Code-0.1.0-arm64.zip"));
        return result(row.extract ?? 0);
      }
      if (command === "/usr/bin/codesign" && args?.[0] === "--verify")
        return result(row.verify ?? 0);
      if (command === "/usr/bin/codesign" && args?.[0] === "--display")
        return result(0, row.identity ?? "Authority=Developer ID Application: Fixture");
      expect(command).toBe("/usr/sbin/spctl");
      expect(args?.slice(0, -1)).toEqual(["--assess", "--type", "execute", "--verbose=2"]);
      return result(row.assess ?? 0, row.gatekeeper ?? "source=Notarized Developer ID");
    });
    const artifacts = join(root, "artifacts");
    await mkdir(artifacts);
    await Promise.all(
      assetNames("mac", "0.1.0").map((name) => writeFile(join(artifacts, name), name)),
    );
    await stageAssets("mac", "0.1.0", root);
    expect(await readFile(join(root, "release", signingName), "utf8")).toBe(
      row.signed ? "signed\n" : "unsigned\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
