// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertPackagedUpdateConfig,
  electronBuilderConfig,
  packagingEnvironment,
} from "./package.mjs";
import { winSignerEnvironment, winSigningSettings } from "./win-release-signing.mjs";

const settingsEnv = {
  SPI_CODE_WIN_PUBLISHER: "Fixture Publisher",
  SPI_CODE_WIN_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net",
  SPI_CODE_WIN_SIGNING_ACCOUNT: "fixture-account",
  SPI_CODE_WIN_SIGNING_PROFILE: "fixture-profile",
  SPI_CODE_WIN_SIGNING_CLIENT_ID: "fixture-client",
  SPI_CODE_WIN_SIGNING_TENANT_ID: "fixture-tenant",
};
const settings = {
  publisherName: "Fixture Publisher",
  endpoint: "https://eus.codesigning.azure.net",
  account: "fixture-account",
  profile: "fixture-profile",
  clientId: "fixture-client",
  tenantId: "fixture-tenant",
};

describe("Windows release environment", () => {
  it("keeps Azure values and signing settings out of the packaging environment", () => {
    expect(
      packagingEnvironment({
        ...settingsEnv,
        AZURE_CLIENT_ID: "fixture-client",
        azure_tenant_id: "fixture-tenant",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/?v=1",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-bearer",
        SPI_CODE_SIGNER_CLIENT_ID: "fixture-client",
        PATH: "/",
      }),
    ).toEqual({ PATH: "/", CSC_IDENTITY_AUTO_DISCOVERY: "false" });
  });

  it("hands the signing hook its settings and the job's ID token request", () => {
    const request = {
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/?v=1",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-bearer",
    };
    expect(winSignerEnvironment(settings, { ...request, PATH: "/" })).toEqual({
      SPI_CODE_SIGNER_ENDPOINT: "https://eus.codesigning.azure.net",
      SPI_CODE_SIGNER_ACCOUNT: "fixture-account",
      SPI_CODE_SIGNER_PROFILE: "fixture-profile",
      SPI_CODE_SIGNER_CLIENT_ID: "fixture-client",
      SPI_CODE_SIGNER_TENANT_ID: "fixture-tenant",
      ...request,
    });
    expect(() => winSignerEnvironment(settings, {})).toThrow("ACTIONS_ID_TOKEN_REQUEST_URL");
  });

  it("reads the six signing settings", () => {
    expect(winSigningSettings(settingsEnv)).toEqual(settings);
  });

  it.each(Object.keys(settingsEnv))("refuses to sign when %s is missing", (key) => {
    const env: NodeJS.ProcessEnv = { ...settingsEnv };
    delete env[key];
    expect(() => winSigningSettings(env)).toThrow(key);
  });

  it("refuses an endpoint that is not Trusted Signing", () => {
    expect(() =>
      winSigningSettings({
        ...settingsEnv,
        SPI_CODE_WIN_SIGNING_ENDPOINT: "https://example.com",
      }),
    ).toThrow("SPI_CODE_WIN_SIGNING_ENDPOINT");
  });
});

describe("Windows release builder config", () => {
  it("signs through the hook, checks the update publisher and keeps Microsoft's executor", async () => {
    const desktop = JSON.parse(
      await readFile(new URL("../apps/desktop/package.json", import.meta.url), "utf8"),
    );
    const config = JSON.parse(
      JSON.stringify(electronBuilderConfig(desktop, true, "/win", false, settings)),
    );
    const { validateConfiguration } = await import("app-builder-lib/out/util/config/config.js");
    const { DebugLogger } = await import("builder-util");
    await validateConfiguration(config, new DebugLogger(false));
    expect(config.win).toMatchObject({
      signtoolOptions: {
        sign: expect.stringMatching(/win-sign-hook\.mjs$/u),
        publisherName: ["Fixture Publisher"],
        signingHashAlgorithms: ["sha256"],
      },
      signExts: ["!wxc-exec.exe"],
      forceCodeSigning: true,
      verifyUpdateCodeSignature: true,
    });
  });

  it("leaves the unsigned smoke build without signing options", () => {
    const config = electronBuilderConfig({ build: {} }, true, "/win");
    expect(config).toHaveProperty("win");
    expect("win" in config && config.win).not.toHaveProperty("signtoolOptions");
  });
});

describe("packaged update publisher", () => {
  const fixtures: string[] = [];
  afterEach(async () => {
    await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true })));
  });

  async function resources(content: string) {
    const directory = await mkdtemp(join(tmpdir(), "spi-win-update-"));
    fixtures.push(directory);
    await writeFile(join(directory, "app-update.yml"), content);
    return directory;
  }
  const base = "owner: danielscholl-osdu\nrepo: spi-code\nprovider: github\n";

  it.each([
    `publisherName:\n  - Fixture Publisher\n${base}`,
    `${base}publisherName:\n  - 'Fixture Publisher'\nupdaterCacheDirName: spi-code-updater\n`,
    `publisherName:\r\n  - "Fixture Publisher"\r\n${base.replaceAll("\n", "\r\n")}`,
  ])("accepts the configured publisher", async (content) => {
    await expect(
      assertPackagedUpdateConfig(await resources(content), "Fixture Publisher"),
    ).resolves.toBeUndefined();
  });

  it.each([
    base,
    `publisherName:\n  - Someone Else\n${base}`,
    `publisherName:\n  - Fixture Publisher\n  - Someone Else\n${base}`,
  ])("refuses an updater that does not check for exactly the publisher", async (content) => {
    await expect(
      assertPackagedUpdateConfig(await resources(content), "Fixture Publisher"),
    ).rejects.toThrow("update publisher");
  });
});
