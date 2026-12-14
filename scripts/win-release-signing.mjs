// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { signerEnvironmentKeys } from "./win-sign-hook.mjs";

export const winSigningSettingKeys = {
  publisherName: "SPI_CODE_WIN_PUBLISHER",
  endpoint: "SPI_CODE_WIN_SIGNING_ENDPOINT",
  account: "SPI_CODE_WIN_SIGNING_ACCOUNT",
  profile: "SPI_CODE_WIN_SIGNING_PROFILE",
  clientId: "SPI_CODE_WIN_SIGNING_CLIENT_ID",
  tenantId: "SPI_CODE_WIN_SIGNING_TENANT_ID",
};

/**
 * @typedef {{publisherName: string, endpoint: string, account: string, profile: string,
 *   clientId: string, tenantId: string}} WinSigningSettings
 */

/** @param {NodeJS.ProcessEnv} env @returns {WinSigningSettings} */
export function winSigningSettings(env) {
  /** @type {Record<string, string>} */
  const settings = {};
  for (const [option, key] of Object.entries(winSigningSettingKeys)) {
    const value = env[key]?.trim();
    assert(value, `Windows release packaging requires ${key}`);
    settings[option] = value;
  }
  assert(
    /^https:\/\/[a-z0-9-]+\.codesigning\.azure\.net\/?$/u.test(settings.endpoint ?? ""),
    `${winSigningSettingKeys.endpoint} must be a Trusted Signing endpoint`,
  );
  return /** @type {WinSigningSettings} */ (settings);
}

/**
 * What the signing hook reads, and the job's ID token request it trades for an Azure token.
 * @param {WinSigningSettings} settings
 * @param {NodeJS.ProcessEnv} inherited
 */
export function winSignerEnvironment(settings, inherited) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [name, key] of Object.entries(signerEnvironmentKeys))
    env[key] = settings[/** @type {keyof WinSigningSettings} */ (name)];
  for (const key of ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) {
    const value = inherited[key];
    assert(value?.trim(), `Windows release packaging requires ${key}`);
    env[key] = value;
  }
  return env;
}

/**
 * Builder options for the release: the signing hook on the files electron-builder signs, except
 * Microsoft's sandbox executor, which keeps its own signature.
 * @param {WinSigningSettings} settings
 */
export function winReleaseOptions(settings) {
  return {
    signtoolOptions: {
      sign: fileURLToPath(new URL("./win-sign-hook.mjs", import.meta.url)),
      publisherName: [settings.publisherName],
      signingHashAlgorithms: ["sha256"],
    },
    signExts: ["!wxc-exec.exe"],
    forceCodeSigning: true,
    verifyUpdateCodeSignature: true,
  };
}
