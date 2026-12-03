// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { win32 } from "node:path";

const drive = /^[A-Za-z]:[\\/]/u;

/** @param {NodeJS.ProcessEnv} env @param {string} name */
function lookup(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/** @param {string | undefined} value @param {string} fallback */
function absolute(value, fallback) {
  return value && drive.test(value) ? value : fallback;
}

/** @param {NodeJS.ProcessEnv} env */
export function windowsSystemRoot(env) {
  return absolute(lookup(env, "SystemRoot"), String.raw`C:\Windows`);
}

/**
 * Windows PowerShell 5.1 by its System32 path, never whichever powershell.exe PATH finds first.
 * @param {NodeJS.ProcessEnv} env
 */
export function windowsPowerShellPath(env) {
  return win32.join(
    windowsSystemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

/**
 * Only Windows PowerShell's own module folders. PowerShell 7 puts its folders on PSModulePath,
 * and 5.1 started under it loads 7's modules.
 * @param {NodeJS.ProcessEnv} env
 */
export function windowsPowerShellModulePath(env) {
  const programFiles = absolute(lookup(env, "ProgramFiles"), String.raw`C:\Program Files`);
  return [
    win32.join(windowsSystemRoot(env), "System32", "WindowsPowerShell", "v1.0", "Modules"),
    win32.join(programFiles, "WindowsPowerShell", "Modules"),
  ].join(";");
}

/** @param {NodeJS.ProcessEnv} env */
export function windowsPowerShellEnvironment(env) {
  /** @type {NodeJS.ProcessEnv} */
  const result = {};
  for (const [key, value] of Object.entries(env))
    if (key.toLowerCase() !== "psmodulepath") result[key] = value;
  result.PSModulePath = windowsPowerShellModulePath(env);
  return result;
}
