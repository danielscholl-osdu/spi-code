// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";

export const winSigningSettingKeys = {
  publisherName: "SPI_CODE_WIN_PUBLISHER",
  endpoint: "SPI_CODE_WIN_SIGNING_ENDPOINT",
  codeSigningAccountName: "SPI_CODE_WIN_SIGNING_ACCOUNT",
  certificateProfileName: "SPI_CODE_WIN_SIGNING_PROFILE",
};

/**
 * @typedef {{publisherName: string, endpoint: string, codeSigningAccountName: string,
 *   certificateProfileName: string}} WinSigningSettings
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
 * Builder options for the release: Trusted Signing on the files electron-builder signs, except
 * Microsoft's sandbox executor, which keeps its own signature. The token comes from the job's
 * federated Azure CLI sign-in.
 * @param {WinSigningSettings} settings
 */
export function winReleaseOptions(settings) {
  return {
    azureSignOptions: { ...settings },
    signExts: ["!wxc-exec.exe"],
    forceCodeSigning: true,
    verifyUpdateCodeSignature: true,
  };
}
