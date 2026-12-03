// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

// What the Copilot runtime adds to the policy SPI asks for, and SPI cannot turn off. The runtime
// lets the container enumerate the whole drive, and MXC 1.1.0 gives it Win32k, which PowerShell
// needs to start; clipboard and input injection stay denied. Each is allowed only with this value.
const windowsPolicyDeviations = {
  "drive-enumeration": {
    key: "processContainer",
    value: { filesystem: { enumeratePaths: ["C:\\"] } },
  },
  "windows-ui": { key: "ui", value: { allowWindows: true } },
} as const;

export type WindowsPolicyDeviation = keyof typeof windowsPolicyDeviations;

export interface WindowsPolicyRequest {
  readonly readonlyPaths: readonly string[];
  readonly readwritePaths: readonly string[];
  readonly deniedPaths: readonly string[];
}

const sorted = (paths: readonly string[]) => [...paths].sort();

// The runtime names its own files in the session folder with Windows separators on any host.
const sessionPath = (sessionDir: string, ...names: string[]) => [sessionDir, ...names].join("\\");

// The runtime compiles the session's request with its own transcript and files folder.
function expectedWindowsCompile(sessionDir: string, request: WindowsPolicyRequest) {
  return {
    version: "1.0.0",
    network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
    filesystem: {
      readonlyPaths: sorted([sessionPath(sessionDir, "events.jsonl"), ...request.readonlyPaths]),
      readwritePaths: sorted([sessionPath(sessionDir, "files"), ...request.readwritePaths]),
      deniedPaths: sorted(request.deniedPaths),
      clearPolicyOnExit: true,
    },
    captureDenials: {
      mode: "block",
      outputPath: sessionPath(sessionDir, "sandbox-denials", "denials.json"),
    },
  };
}

const pathLists = ["readonlyPaths", "readwritePaths", "deniedPaths"] as const;

export function checkWindowsCompile(
  compiled: unknown,
  sessionDir: string,
  request: WindowsPolicyRequest,
): { deviations: WindowsPolicyDeviation[] } | { cause: string } {
  const refuse = (detail: string) => ({
    cause: `The compiled sandbox policy is not the one SPI asked for: ${detail}.`,
  });
  if (!compiled || typeof compiled !== "object" || Array.isArray(compiled))
    return refuse("it is not an object");
  const { filesystem, ...rest } = compiled as Record<string, unknown>;
  const expected = expectedWindowsCompile(sessionDir, request);
  const deviations: WindowsPolicyDeviation[] = [];
  for (const [name, { key, value }] of Object.entries(windowsPolicyDeviations) as [
    WindowsPolicyDeviation,
    (typeof windowsPolicyDeviations)[WindowsPolicyDeviation],
  ][]) {
    if (!(key in rest)) continue;
    if (!isDeepStrictEqual(rest[key], value)) return refuse(`${key} differs`);
    deviations.push(name);
    delete rest[key];
  }
  const { filesystem: wanted, ...others } = expected;
  if (!isDeepStrictEqual(rest, others)) return refuse("a key outside the file grants differs");
  if (!filesystem || typeof filesystem !== "object" || Array.isArray(filesystem))
    return refuse("filesystem is missing");
  const grants = filesystem as Record<string, unknown>;
  for (const list of pathLists) {
    const paths = grants[list];
    if (!Array.isArray(paths) || paths.some((path) => typeof path !== "string"))
      return refuse(`${list} is not a list of paths`);
  }
  if (
    !isDeepStrictEqual(
      {
        ...grants,
        ...Object.fromEntries(pathLists.map((list) => [list, sorted(grants[list] as string[])])),
      },
      wanted,
    )
  )
    return refuse("the file grants differ");
  return { deviations };
}

// Whether a parsed compile holds the path as a string anywhere, after JSON decoding.
function namesPath(value: unknown, path: string): boolean {
  if (typeof value === "string") return value === path;
  if (value && typeof value === "object")
    return Object.values(value).some((item) => namesPath(item, path));
  return false;
}

// The runtime writes one compile per distinct policy into the session's policies folder. A
// candidate that cannot be read or parsed could be this proof's, so it refuses.
export async function readWindowsCompile(
  sessionDir: string,
  grantPath: string,
): Promise<{ compiled: unknown } | { cause: string }> {
  const folder = join(sessionDir, "policies");
  const names = await readdir(folder).catch(() => []);
  const matches: unknown[] = [];
  for (const name of names.filter((name) => name.toLowerCase().endsWith(".json"))) {
    let compiled: unknown;
    try {
      compiled = JSON.parse(await readFile(join(folder, name), "utf8"));
    } catch {
      return { cause: "A compiled sandbox policy could not be read." };
    }
    if (namesPath(compiled, grantPath)) matches.push(compiled);
  }
  if (matches.length !== 1)
    return {
      cause:
        matches.length === 0
          ? "Copilot wrote no compiled sandbox policy for the check."
          : "Copilot wrote more than one compiled sandbox policy for the check.",
    };
  return { compiled: matches[0] };
}
