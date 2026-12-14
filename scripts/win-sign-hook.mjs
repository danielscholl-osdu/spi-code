// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export const signingModuleVersion = "0.5.8";
export const signerEnvironmentKeys = {
  endpoint: "SPI_CODE_SIGNER_ENDPOINT",
  account: "SPI_CODE_SIGNER_ACCOUNT",
  profile: "SPI_CODE_SIGNER_PROFILE",
  clientId: "SPI_CODE_SIGNER_CLIENT_ID",
  tenantId: "SPI_CODE_SIGNER_TENANT_ID",
};

const install = `$ErrorActionPreference = 'Stop'; Install-Module -Name TrustedSigning -RequiredVersion ${signingModuleVersion} -Force -Repository PSGallery -Scope CurrentUser`;
// Only the workload identity credential stays on: the others can wait on a prompt forever.
const invoke = [
  "$ErrorActionPreference = 'Stop'",
  `Import-Module TrustedSigning -RequiredVersion ${signingModuleVersion}`,
  "$p = @{ Endpoint = $env:SPI_CODE_SIGNER_ENDPOINT; CodeSigningAccountName = $env:SPI_CODE_SIGNER_ACCOUNT; CertificateProfileName = $env:SPI_CODE_SIGNER_PROFILE; Files = $env:SPI_CODE_SIGNER_FILE; FileDigest = 'SHA256'; TimestampRfc3161 = 'http://timestamp.acs.microsoft.com'; TimestampDigest = 'SHA256' }",
  "foreach ($name in (Get-Command Invoke-TrustedSigning).Parameters.Keys) { if ($name -like 'Exclude*Credential' -and $name -ne 'ExcludeWorkloadIdentityCredential') { $p[$name] = $true } }",
  "Invoke-TrustedSigning @p",
].join("; ");

/**
 * @typedef {(file: string, args: string[], options: {env: NodeJS.ProcessEnv, timeout: number,
 *   maxBuffer: number}) => Promise<unknown>} Run
 */

/**
 * @param {{env?: NodeJS.ProcessEnv, run?: Run, request?: typeof fetch}} [dependencies]
 * @returns {(configuration: {path: string}) => Promise<void>}
 */
export function createSigner({
  env = process.env,
  run = /** @type {Run} */ (promisify(execFile)),
  request = fetch,
} = {}) {
  /** @type {Promise<unknown> | undefined} */
  let installed;

  /** @param {string} script @param {NodeJS.ProcessEnv} childEnv @param {number} timeout */
  async function powershell(script, childEnv, timeout) {
    try {
      await run("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
        env: childEnv,
        timeout,
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch (error) {
      const { stdout = "", stderr = "" } = /** @type {{stdout?: string, stderr?: string}} */ (
        error
      );
      const detail = `${stdout}\n${stderr}`.trim().slice(-4000);
      throw new Error(`Windows signing failed\n${detail || String(error)}`);
    }
  }

  async function federatedToken() {
    const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    assert(url && bearer, "Windows signing needs the job's ID token (id-token: write)");
    const response = await request(
      `${url}&audience=${encodeURIComponent("api://AzureADTokenExchange")}`,
      { headers: { authorization: `bearer ${bearer}` } },
    );
    assert(response.ok, `GitHub refused the ID token request (HTTP ${response.status})`);
    const { value } = /** @type {{value?: unknown}} */ (await response.json());
    assert(typeof value === "string" && value, "GitHub returned no ID token");
    return value;
  }

  return async function sign({ path }) {
    /** @type {Record<string, string>} */
    const settings = {};
    for (const [name, key] of Object.entries(signerEnvironmentKeys)) {
      const value = env[key];
      assert(value, `Windows signing requires ${key}`);
      settings[name] = value;
    }
    installed ??= powershell(install, env, 600_000);
    await installed;
    const directory = await mkdtemp(join(tmpdir(), "spi-win-sign-"));
    try {
      const tokenFile = join(directory, "token");
      await writeFile(tokenFile, await federatedToken(), { mode: 0o600, flag: "wx" });
      await powershell(
        invoke,
        {
          ...env,
          AZURE_CLIENT_ID: settings.clientId,
          AZURE_TENANT_ID: settings.tenantId,
          AZURE_FEDERATED_TOKEN_FILE: tokenFile,
          SPI_CODE_SIGNER_FILE: path,
        },
        300_000,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
}

export const sign = createSigner();
