// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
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

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const isPathList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((path) => typeof path === "string");

const turnKeys = new Set([
  "version",
  "network",
  "filesystem",
  "captureDenials",
  "processContainer",
  "ui",
]);
const turnFileKeys = new Set<string>([...pathLists, "clearPolicyOnExit"]);

// The runtime compiles the session's policy again for each turn and for its search tools, without
// the probe's denial capture and with fewer session files. Such a compile may grant less than the
// proof's own compile, never more, apart from the named deviations at their exact values.
export function checkWindowsTurnCompile(
  compiled: unknown,
  probe: Record<string, unknown>,
): string | undefined {
  const refuse = (detail: string) =>
    `A compiled sandbox policy grants more than the proven one: ${detail}.`;
  if (!isObject(compiled)) return refuse("it is not an object");
  const unknown = Object.keys(compiled).find((key) => !turnKeys.has(key));
  if (unknown !== undefined) return refuse(`it has the unknown key ${unknown}`);
  if (compiled.version !== probe.version) return refuse("its version differs");
  if (!isDeepStrictEqual(compiled.network, probe.network)) return refuse("network differs");
  if (
    "captureDenials" in compiled &&
    !isDeepStrictEqual(compiled.captureDenials, probe.captureDenials)
  )
    return refuse("captureDenials differs");
  for (const { key, value } of Object.values(windowsPolicyDeviations))
    if (key in compiled && !isDeepStrictEqual(compiled[key], value))
      return refuse(`${key} differs`);
  const files = compiled.filesystem;
  const proven = probe.filesystem as Record<string, unknown>;
  if (!isObject(files)) return refuse("filesystem is missing");
  const unknownFileKey = Object.keys(files).find((key) => !turnFileKeys.has(key));
  if (unknownFileKey !== undefined)
    return refuse(`filesystem has the unknown key ${unknownFileKey}`);
  if (files.clearPolicyOnExit !== proven.clearPolicyOnExit)
    return refuse("clearPolicyOnExit differs");
  const [readonly, readwrite, denied] = pathLists.map((list) => files[list] ?? []);
  if (!isPathList(readonly) || !isPathList(readwrite) || !isPathList(denied))
    return refuse("a grant is not a list of paths");
  const provenList = (list: (typeof pathLists)[number]) => proven[list] as string[];
  const writable = new Set(provenList("readwritePaths"));
  const readable = new Set([...provenList("readonlyPaths"), ...writable]);
  if (readwrite.some((path) => !writable.has(path))) return refuse("it grants another write");
  if (readonly.some((path) => !readable.has(path))) return refuse("it grants another read");
  const stillDenied = new Set(denied);
  if (provenList("deniedPaths").some((path) => !stillDenied.has(path)))
    return refuse("it drops a denial");
}

// Whether a parsed compile holds the path as a string anywhere, after JSON decoding.
function namesPath(value: unknown, path: string): boolean {
  if (typeof value === "string") return value === path;
  if (value && typeof value === "object")
    return Object.values(value).some((item) => namesPath(item, path));
  return false;
}

export class WindowsCompileDeadline extends Error {
  constructor() {
    super("The compiled sandbox policy check ran out of time.");
  }
}

const unreadable = "A compiled sandbox policy could not be read.";
const partialWriteRetryMs = 50;

// The runtime may still be writing a compile, so one that cannot be read or parsed is read once
// more before it refuses. Each compile is known by a digest of the bytes it was checked from.
async function readCandidate(path: string, deadline: number) {
  for (let attempt = 0; ; attempt++) {
    const left = deadline - performance.now();
    if (left <= 0) throw new WindowsCompileDeadline();
    const signal = AbortSignal.timeout(Math.ceil(left));
    try {
      const bytes = await readFile(path, { signal });
      const digest = createHash("sha256").update(bytes).digest("hex");
      return { compiled: JSON.parse(bytes.toString("utf8")) as unknown, digest };
    } catch {
      if (signal.aborted || performance.now() >= deadline) throw new WindowsCompileDeadline();
      if (attempt === 0) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new WindowsCompileDeadline();
        await delay(Math.min(partialWriteRetryMs, remaining));
      } else {
        return;
      }
    }
  }
}

const listCompiles = async (folder: string) =>
  (await readdir(folder)).filter((name) => name.toLowerCase().endsWith(".json"));

// What the proof read: its own compile, and each compile in the folder by name and digest, so a
// later check passes only bytes it has already checked.
export interface WindowsCompileBaseline {
  readonly sessionDir: string;
  readonly probe: Record<string, unknown>;
  readonly seen: Map<string, string>;
}

// The runtime writes one compile per distinct policy into the session's policies folder. A
// candidate that cannot be read or parsed could be this proof's, so it refuses. Reads and the
// scan stop at the deadline. Every other compile in the folder comes back as earlier.
export async function readWindowsCompile(
  sessionDir: string,
  grantPath: string,
  deadline: number,
): Promise<
  { compiled: unknown; earlier: unknown[]; seen: Map<string, string> } | { cause: string }
> {
  const folder = join(sessionDir, "policies");
  const names = await listCompiles(folder).catch(() => []);
  const matches: unknown[] = [];
  const earlier: unknown[] = [];
  const seen = new Map<string, string>();
  for (const name of names) {
    const candidate = await readCandidate(join(folder, name), deadline);
    if (!candidate) return { cause: unreadable };
    seen.set(name, candidate.digest);
    (namesPath(candidate.compiled, grantPath) ? matches : earlier).push(candidate.compiled);
  }
  if (matches.length !== 1)
    return {
      cause:
        matches.length === 0
          ? "Copilot wrote no compiled sandbox policy for the check."
          : "Copilot wrote more than one compiled sandbox policy for the check.",
    };
  return { compiled: matches[0], earlier, seen };
}

// Each proof grants its own canary, `shell-<random>\granted.txt` in the same folder, so a compile
// from an earlier proof of the session names that proof's canary as a read.
const canaryShape = /^(.*[\\/])shell-[A-Za-z0-9]{6}([\\/]granted\.txt)$/u;

// A compile already in the folder when a proof runs stays in force for the session's later
// turns, so it must grant no more than the new probe's compile. An earlier proof's canary is read
// as this proof's; any other difference is checked as a turn compile is.
export function checkEarlierWindowsCompiles(
  earlier: readonly unknown[],
  probe: Record<string, unknown>,
  grantPath: string,
): string | undefined {
  const grant = canaryShape.exec(grantPath);
  const asThisCanary = (path: unknown) => {
    const match = typeof path === "string" ? canaryShape.exec(path) : null;
    return grant && match && match[1] === grant[1] && match[2] === grant[2] ? grantPath : path;
  };
  for (const compiled of earlier) {
    const files = isObject(compiled) ? compiled.filesystem : undefined;
    const read =
      isObject(compiled) && isObject(files) && Array.isArray(files.readonlyPaths)
        ? {
            ...compiled,
            filesystem: { ...files, readonlyPaths: files.readonlyPaths.map(asThisCanary) },
          }
        : compiled;
    const cause = checkWindowsTurnCompile(read, probe);
    if (cause) return cause;
  }
}

// Each compile written or rewritten since the proof must grant no more than the proof's own. One
// that grants more contradicts the proof; one that cannot be read leaves it unchecked. A
// contradiction anywhere in the folder outranks a compile that cannot be read.
export async function checkWindowsTurnCompiles(
  baseline: WindowsCompileBaseline,
  deadline: number,
): Promise<{ cause: string; contradicts: boolean } | undefined> {
  const folder = join(baseline.sessionDir, "policies");
  const names = await listCompiles(folder).catch(() => undefined);
  if (!names) return { cause: unreadable, contradicts: false };
  let unread = false;
  for (const name of names) {
    const candidate = await readCandidate(join(folder, name), deadline);
    if (!candidate) {
      unread = true;
      continue;
    }
    if (baseline.seen.get(name) === candidate.digest) continue;
    const cause = checkWindowsTurnCompile(candidate.compiled, baseline.probe);
    if (cause) return { cause, contradicts: true };
    baseline.seen.set(name, candidate.digest);
  }
  if (unread) return { cause: unreadable, contradicts: false };
}
