// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { existsSync, readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { createSigner, signingModuleVersion } from "./win-sign-hook.mjs";

const env = {
  PATH: "/",
  SPI_CODE_SIGNER_ENDPOINT: "https://eus.codesigning.azure.net",
  SPI_CODE_SIGNER_ACCOUNT: "fixture-account",
  SPI_CODE_SIGNER_PROFILE: "fixture-profile",
  SPI_CODE_SIGNER_CLIENT_ID: "fixture-client",
  SPI_CODE_SIGNER_TENANT_ID: "fixture-tenant",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/?v=1",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-bearer",
};

function token(value: unknown = "fixture-jwt", ok = true) {
  return vi.fn(async () => ({ ok, status: ok ? 200 : 403, json: async () => ({ value }) }));
}

it("installs the module once, then signs each file with a fresh federated token", async () => {
  const tokenFiles: string[] = [];
  const run = vi.fn(async (_file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    const file = options.env.AZURE_FEDERATED_TOKEN_FILE;
    if (!file) return;
    tokenFiles.push(file);
    expect(readFileSync(file, "utf8")).toBe("fixture-jwt");
    expect(args.at(-1)).toContain("Invoke-TrustedSigning @p");
  });
  const request = token();
  const sign = createSigner({ env, run, request: request as unknown as typeof fetch });
  await sign({ path: "C:\\out\\SPI Code.exe" });
  await sign({ path: "C:\\out\\installer.exe" });

  expect(run).toHaveBeenCalledTimes(3);
  const [install, first, second] = run.mock.calls;
  expect(install?.[0]).toBe("pwsh");
  expect(install?.[1]).toEqual([
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    expect.stringContaining(
      `Install-Module -Name TrustedSigning -RequiredVersion ${signingModuleVersion}`,
    ),
  ]);
  expect(first?.[2].env).toMatchObject({
    AZURE_CLIENT_ID: "fixture-client",
    AZURE_TENANT_ID: "fixture-tenant",
    SPI_CODE_SIGNER_FILE: "C:\\out\\SPI Code.exe",
  });
  expect(second?.[2].env.SPI_CODE_SIGNER_FILE).toBe("C:\\out\\installer.exe");
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledWith(
    "https://token.example/?v=1&audience=api%3A%2F%2FAzureADTokenExchange",
    { headers: { authorization: "bearer fixture-bearer" } },
  );
  expect(tokenFiles).toHaveLength(2);
  expect(tokenFiles[0]).not.toBe(tokenFiles[1]);
  for (const file of tokenFiles) expect(existsSync(file)).toBe(false);
});

it("leaves only the workload identity credential on", async () => {
  const run = vi.fn(async () => undefined);
  const sign = createSigner({ env, run, request: token() as unknown as typeof fetch });
  await sign({ path: "app.exe" });
  const script = String((run.mock.calls[1] as unknown as [string, string[]])[1].at(-1));
  expect(script).toContain("-like 'Exclude*Credential'");
  expect(script).toContain("-ne 'ExcludeWorkloadIdentityCredential'");
});

it("reports the signer's output and removes the token when signing fails", async () => {
  let tokenFile = "";
  const run = vi.fn(async (_file: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
    if (!options.env.AZURE_FEDERATED_TOKEN_FILE) return;
    tokenFile = options.env.AZURE_FEDERATED_TOKEN_FILE;
    throw Object.assign(new Error("exit 1"), { stdout: "", stderr: "403 Forbidden" });
  });
  const sign = createSigner({ env, run, request: token() as unknown as typeof fetch });
  await expect(sign({ path: "app.exe" })).rejects.toThrow(/Windows signing failed\n403 Forbidden/u);
  expect(tokenFile).not.toBe("");
  expect(existsSync(tokenFile)).toBe(false);
});

it.each([
  ["a refused token request", token("x", false), "HTTP 403"],
  ["an empty token", token(""), "no ID token"],
])("stops on %s", async (_name, request, message) => {
  const run = vi.fn(async () => undefined);
  const sign = createSigner({ env, run, request: request as unknown as typeof fetch });
  await expect(sign({ path: "app.exe" })).rejects.toThrow(message);
  expect(run).toHaveBeenCalledTimes(1);
});

it.each([
  "SPI_CODE_SIGNER_ENDPOINT",
  "SPI_CODE_SIGNER_CLIENT_ID",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
])("refuses to sign without %s", async (key) => {
  const partial: NodeJS.ProcessEnv = { ...env };
  delete partial[key];
  const sign = createSigner({
    env: partial,
    run: vi.fn(async () => undefined),
    request: token() as unknown as typeof fetch,
  });
  await expect(sign({ path: "app.exe" })).rejects.toThrow(
    key.startsWith("ACTIONS") ? "ID token" : key,
  );
});
