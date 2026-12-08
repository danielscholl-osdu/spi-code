// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { debuglog, promisify, stripVTControlCharacters } from "node:util";

export const macSigningKeys = [
  "CSC_LINK",
  "CSC_KEY_PASSWORD",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
];

export const macReleaseBuilderTimeoutMs = 50 * 60_000;

const execute = promisify(execFile);

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {(env: NodeJS.ProcessEnv, signal: AbortSignal) => unknown} build
 */
export async function withMacSigningKey(env, build) {
  const key = env.APPLE_API_KEY;
  assert(key, "Missing macOS notarization key");
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("macOS release packaging interrupted"));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  let directory;
  try {
    directory = await mkdtemp(join(tmpdir(), "spi-mac-notary-"));
    const path = join(directory, "AuthKey.p8");
    await writeFile(path, key, { mode: 0o600, flag: "wx" }).catch(() => {
      throw new Error("Could not write the private macOS notarization key");
    });
    controller.signal.throwIfAborted();
    await build({ ...env, APPLE_API_KEY: path }, controller.signal);
    controller.signal.throwIfAborted();
  } finally {
    try {
      if (directory) {
        await rm(directory, { recursive: true, force: true }).catch(() => {
          throw new Error("Could not remove the private macOS notarization key");
        });
      }
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  }
}

/**
 * @param {string} output
 * @param {NodeJS.ProcessEnv} env
 * @param {string | undefined} keyPath
 */
function signingDiagnostics(output, env, keyPath) {
  const text = stripVTControlCharacters(output);
  const details = [];
  // The pinned @electron/notarize appends the submission JSON and the log JSON on failure.
  for (const [, , json] of text.matchAll(
    /^([ \t]*)(?:Diagnostics from notarytool log: )?(\{[^\r\n]*\}|\{\r?\n[\s\S]*?^\1\})/gmu,
  )) {
    if (!json) continue;
    try {
      const data = JSON.parse(json);
      const id = data.jobId ?? data.id;
      if (typeof id === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(id)) {
        details.push(`Notary submission ${id}`);
      }
      if (!Array.isArray(data.issues)) continue;
      for (const issue of data.issues) {
        if (typeof issue?.message !== "string") continue;
        const location = typeof issue.path === "string" ? ` (${issue.path})` : "";
        details.push(`Notary issue: ${issue.message}${location}`);
      }
    } catch {
      // A truncated or non-JSON builder message is not a notary log.
    }
  }
  for (const line of text.split(/\r?\n/u)) {
    const diagnostic = line.trim();
    if (
      /^codesign: |^.+?: (?:errSec\w+|CSSMERR_\w+|code object is not signed\b.*|invalid signature\b.*|[\w ]+ is not allowed\b.*|no identity found\b.*|the specified item could not be found in the keychain\b.*|resource fork, Finder information, or similar detritus not allowed\b.*)$/iu.test(
        diagnostic,
      )
    )
      details.push(diagnostic);
  }
  const redactions = [...macSigningKeys.map((key) => env[key]), keyPath]
    .flatMap((value) => value?.split(/\r?\n/u) ?? [])
    .map((value) => value.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return [
    ...new Set(
      details.map((detail) => {
        for (const value of redactions) detail = detail.replaceAll(value, "[redacted]");
        return detail.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 1000);
      }),
    ),
  ].slice(0, 30);
}

/**
 * @param {string[]} args
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 */
export async function runMacReleaseBuilder(args, cwd, env) {
  // Node's child-process tracer writes the child's environment to the parent's stderr.
  assert(!debuglog("child_process").enabled, "Disable Node child-process tracing before signing");
  await withMacSigningKey(env, async (childEnv, signal) => {
    try {
      await execute(process.execPath, args, {
        cwd,
        env: childEnv,
        signal,
        timeout: macReleaseBuilderTimeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (error) {
      signal.throwIfAborted();
      const { stdout = "", stderr = "" } = /** @type {{stdout?: string, stderr?: string}} */ (
        error
      );
      const diagnostics = signingDiagnostics(`${stdout}\n${stderr}`, env, childEnv.APPLE_API_KEY);
      throw new Error(
        ["macOS release packaging failed during signing or artifact creation", ...diagnostics].join(
          "\n",
        ),
      );
    }
  });
}
