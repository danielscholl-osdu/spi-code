// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { notarize } from "@electron/notarize";
import { buildBlockMap } from "app-builder-lib/out/targets/blockmap/blockmap.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import notarizeDmg from "./notarize-dmg.mjs";

vi.mock("node:child_process", { spy: true });
vi.mock("@electron/notarize", () => ({ notarize: vi.fn() }));

beforeEach(() => {
  vi.stubEnv("APPLE_ID", undefined);
  vi.stubEnv("APPLE_APP_SPECIFIC_PASSWORD", undefined);
  vi.stubEnv("APPLE_API_KEY", "/fixture/AuthKey.p8");
  vi.stubEnv("APPLE_API_KEY_ID", "fixture-id");
  vi.stubEnv("APPLE_API_ISSUER", "fixture-issuer");
  vi.mocked(execFileSync).mockReturnValue(Buffer.alloc(0));
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it("sign-checks and notarizes the disk image before refreshing its blockmap and update info", async () => {
  const temp = await mkdtemp(join(tmpdir(), "spi-dmg-hook-"));
  try {
    const file = join(temp, "SPI-Code-0.1.0-arm64.dmg");
    const map = `${file}.blockmap`;
    await writeFile(file, "fixture-image");
    const event = { file, updateInfo: await buildBlockMap(file, "gzip", map) };
    const oldMap = await readFile(map);
    const stapled = "fixture-image with ticket";
    vi.mocked(notarize).mockImplementation(async () => {
      await writeFile(file, stapled);
    });
    await notarizeDmg({ file: map });
    expect(notarize).not.toHaveBeenCalled();
    await notarizeDmg(event);
    expect(execFileSync).toHaveBeenCalledWith("/usr/bin/codesign", ["--verify", "--strict", file], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(notarize).toHaveBeenCalledExactlyOnceWith({
      tool: "notarytool",
      appPath: file,
      appleApiKey: "/fixture/AuthKey.p8",
      appleApiKeyId: "fixture-id",
      appleApiIssuer: "fixture-issuer",
    });
    expect(event.updateInfo).toMatchObject({
      sha512: createHash("sha512").update(stapled).digest("base64"),
      size: Buffer.byteLength(stapled),
    });
    expect(await readFile(map)).not.toEqual(oldMap);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("stops before notarizing a disk image whose signature check fails", async () => {
  const failure = new Error("fixture codesign failure");
  vi.mocked(execFileSync).mockImplementationOnce(() => {
    throw failure;
  });
  await expect(notarizeDmg({ file: "fixture.dmg" })).rejects.toBe(failure);
  expect(notarize).not.toHaveBeenCalled();
});

it("rejects a disk image whose notarization or staple failed", async () => {
  const failure = new Error("fixture notary failure");
  vi.mocked(notarize).mockRejectedValueOnce(failure);
  const event = { file: "fixture.dmg", updateInfo: {} };
  await expect(notarizeDmg(event)).rejects.toBe(failure);
  expect(event.updateInfo).toEqual({});
});

it("refuses the DMG when the API key is missing", async () => {
  for (const key of [
    "APPLE_API_KEY",
    "APPLE_API_KEY_ID",
    "APPLE_API_ISSUER",
    "APPLE_KEYCHAIN_PROFILE",
  ])
    vi.stubEnv(key, undefined);
  await expect(notarizeDmg({ file: "fixture.dmg" })).rejects.toThrow(
    "DMG notarization requires an App Store Connect API key",
  );
  expect(execFileSync).not.toHaveBeenCalled();
  expect(notarize).not.toHaveBeenCalled();
});
