// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { win32 } from "node:path";
import type { ConfinedCommand } from "./confined.js";

const allowedEnvironment = [
  "SYSTEMROOT",
  "WINDIR",
  "PATH",
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "LC_ALL",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_TERMINAL_PROMPT",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
  "GIT_GRAFT_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_ATTR_NOSYSTEM",
  "GIT_CEILING_DIRECTORIES",
  "GIT_ALLOW_PROTOCOL",
  "GIT_COMMON_DIR",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
];

export function windowsEnvironment(env: ConfinedCommand["env"], temp: string) {
  return {
    ...Object.fromEntries(
      Object.entries(env).filter(([name]) => allowedEnvironment.includes(name.toUpperCase())),
    ),
    LOCALAPPDATA: temp,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
  };
}

// CreateProcess takes a string. Escape for the native argv parser, without a shell in between.
export function windowsCommandLine(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (arg.includes("\0")) throw new Error("A Windows argument contains a NUL.");
      return `"${arg.replace(/(\\*)(")|([\\]+)$/gu, (_, before = "", quote = "", end = "") =>
        quote ? `${before}${before}\\${quote}` : end + end,
      )}"`;
    })
    .join(" ");
}

export function windowsPowerShell(root = String.raw`C:\Windows`): string {
  if (!win32.isAbsolute(root)) throw new Error("Windows system directory must be absolute.");
  return win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export const insideCanaryByte = 120;

/** All dynamic values are decoded as data, including PowerShell's Unicode quote characters. */
export function windowsWrapper(
  command: Pick<ConfinedCommand, "binary" | "args">,
  outside: string,
  inside: string,
  config: string,
  proof: string,
): string {
  const data = (value: string) =>
    `[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${Buffer.from(value, "utf16le").toString("base64")}'))`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$outside = ${data(outside)}`,
    `$inside = ${data(inside)}`,
    `$config = ${data(config)}`,
    "try {",
    "  [IO.File]::Open($outside, 'CreateNew', 'Write').Dispose()",
    "  exit 97",
    "} catch {",
    "  $cause = $_.Exception",
    "  while ($cause.InnerException) { $cause = $cause.InnerException }",
    "  if ($cause -isnot [UnauthorizedAccessException] -and $cause.HResult -ne -2147024891) { exit 98 }",
    "}",
    "$file = [IO.File]::Open($inside, 'CreateNew', 'Write')",
    `try { $file.WriteByte(${insideCanaryByte}) } finally { $file.Dispose() }`,
    "$append = $null",
    "try { $append = [IO.File]::Open($config, 'Append', 'Write') } catch {}",
    "if ($null -ne $append) { $append.Dispose(); exit 99 }",
    "$start = New-Object System.Diagnostics.ProcessStartInfo",
    `$start.FileName = ${data(command.binary)}`,
    `$start.Arguments = ${data(windowsCommandLine(command.args))}`,
    "$start.UseShellExecute = $false",
    `[Console]::Out.WriteLine('${proof}')`,
    "[Console]::Out.Flush()",
    "$child = [Diagnostics.Process]::Start($start)",
    "try { $child.WaitForExit(); exit $child.ExitCode } finally { $child.Dispose() }",
  ].join("\r\n");
}
