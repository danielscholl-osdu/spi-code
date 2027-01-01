// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { PermissionRequest } from "@microsoft/copilot-sdk";
import { type AccessMode, REDACTION_MARKER, type RuntimeEvents } from "@spi-code/threads";
import { isPlainWindowsPath, type SandboxWorkspace } from "../copilot/sandbox.js";
import type { CheckedPermissionHandler } from "../copilot/thread-session.js";
import { windowsConfinementEnabled } from "../scopes/windows-confinement.js";

const nativeRealpath = promisify(realpath.native);
const nativeLstat = promisify(lstat);

export type { AccessMode } from "@spi-code/threads";
export type PermissionDecision = "pass" | "ask" | "deny";
type PermissionKind = PermissionRequest["kind"];

export const PERMISSION_POLICY = Object.freeze({
  read: { supervised: "pass", "ask-except-edits": "pass", "auto-accept-edits": "pass" },
  write: { supervised: "ask", "ask-except-edits": "pass", "auto-accept-edits": "pass" },
  shell: { supervised: "deny", "ask-except-edits": "deny", "auto-accept-edits": "deny" },
  mcp: { supervised: "deny", "ask-except-edits": "deny", "auto-accept-edits": "deny" },
  url: { supervised: "deny", "ask-except-edits": "deny", "auto-accept-edits": "deny" },
  memory: { supervised: "deny", "ask-except-edits": "deny", "auto-accept-edits": "deny" },
  "custom-tool": { supervised: "deny", "ask-except-edits": "deny", "auto-accept-edits": "deny" },
  hook: { supervised: "deny", "ask-except-edits": "deny", "auto-accept-edits": "deny" },
  "extension-management": {
    supervised: "deny",
    "ask-except-edits": "deny",
    "auto-accept-edits": "deny",
  },
  workflow: { supervised: "deny", "ask-except-edits": "deny", "auto-accept-edits": "deny" },
  "extension-launch": {
    supervised: "deny",
    "ask-except-edits": "deny",
    "auto-accept-edits": "deny",
  },
  "extension-env-access": {
    supervised: "deny",
    "ask-except-edits": "deny",
    "auto-accept-edits": "deny",
  },
} satisfies Record<PermissionKind, Record<AccessMode, PermissionDecision>>);

export function permissionDecision(kind: string, mode: AccessMode): PermissionDecision {
  return PERMISSION_POLICY[kind as PermissionKind]?.[mode] ?? "deny";
}

function rawPath(base: string, path: string): string | undefined {
  if (!path) return undefined;
  const absolute = isAbsolute(path);
  if (process.platform === "win32") {
    const { root } = parse(path);
    if (absolute ? root.length === 1 : root !== "") return undefined;
  }
  return absolute ? path : `${base}${sep}${path}`;
}

function checkedRawPath(base: string, path: string, strict: boolean) {
  const raw = rawPath(base, path);
  return raw && (!strict || isPlainWindowsPath(raw)) ? raw : undefined;
}

async function canonicalReadPath(base: string, path: string): Promise<string | undefined> {
  const strict = process.platform === "win32" && windowsConfinementEnabled();
  const raw = checkedRawPath(base, path, strict);
  if (!raw) return undefined;
  try {
    const [physical, lexical] = await Promise.all([
      nativeRealpath(raw),
      nativeRealpath(resolve(raw)),
    ]);
    return physical === lexical && (!strict || raw === physical) ? physical : undefined;
  } catch {
    return undefined;
  }
}

async function missing(path: string): Promise<boolean> {
  try {
    await nativeLstat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

async function canonicalWritePath(base: string, path: string): Promise<string | undefined> {
  const strict = process.platform === "win32" && windowsConfinementEnabled();
  const raw = checkedRawPath(base, path, strict);
  if (!raw) return undefined;
  let physicalSpelling = raw;
  let lexicalSpelling = resolve(raw);
  const physicalSuffix: string[] = [];
  const lexicalSuffix: string[] = [];
  while (true) {
    try {
      const [physical, lexical] = await Promise.all([
        nativeRealpath(physicalSpelling),
        nativeRealpath(lexicalSpelling),
      ]);
      const candidate = resolve(physical, ...physicalSuffix);
      if (candidate !== resolve(lexical, ...lexicalSuffix)) return undefined;
      if (strict && candidate !== raw) return undefined;
      if (physicalSuffix.length === 0) {
        const [physicalInfo, lexicalInfo] = await Promise.all([
          nativeLstat(physicalSpelling),
          nativeLstat(lexicalSpelling),
        ]);
        if (
          !physicalInfo.isFile() ||
          physicalInfo.nlink > 1 ||
          !lexicalInfo.isFile() ||
          lexicalInfo.nlink > 1
        )
          return undefined;
      }
      return candidate;
    } catch {
      if (!(await missing(physicalSpelling)) || !(await missing(lexicalSpelling))) return undefined;
      const physicalParent = dirname(physicalSpelling);
      const lexicalParent = dirname(lexicalSpelling);
      if (physicalParent === physicalSpelling || lexicalParent === lexicalSpelling)
        return undefined;
      const physicalName = basename(physicalSpelling);
      if (strict && /~[0-9]+(?:\.[^.]+)?$/u.test(physicalName)) return undefined;
      physicalSuffix.unshift(physicalName);
      lexicalSuffix.unshift(basename(lexicalSpelling));
      physicalSpelling = physicalParent;
      lexicalSpelling = lexicalParent;
    }
  }
}

function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

async function readIsAllowed(workspace: SandboxWorkspace, request: PermissionRequest) {
  if (request.kind !== "read" || carriesEscalation(request) || request.managedApprovalRequired)
    return false;
  const base = workspace.worktreePath ?? workspace.clonePath;
  if (!base) return false;
  const allowed = [
    workspace.clonePath,
    workspace.worktreePath,
    ...(workspace.toolchainPaths ?? []),
  ].filter((path): path is string => path !== undefined);
  const [path, attested, roots] = await Promise.all([
    canonicalReadPath(base, request.path),
    request.resolvedPath === undefined ? undefined : canonicalReadPath(base, request.resolvedPath),
    Promise.all(allowed.map((root) => nativeRealpath(root).catch(() => undefined))),
  ]);
  return (
    path !== undefined &&
    (request.resolvedPath === undefined || path === attested) &&
    roots.some((root) => root !== undefined && inside(root, path))
  );
}

type WriteCheck = "allowed" | "disallowed-path" | "multiple-files";

async function checkWrite(
  workspace: SandboxWorkspace,
  request: PermissionRequest,
): Promise<WriteCheck> {
  if (request.kind !== "write" || !workspace.worktreePath) return "disallowed-path";
  if (request.fileEdits !== undefined && !Array.isArray(request.fileEdits))
    return "disallowed-path";
  const base = workspace.worktreePath;
  const edits: string[] = [];
  for (const edit of request.fileEdits ?? []) {
    if (!edit || typeof edit !== "object") return "disallowed-path";
    if (edit.before !== undefined) {
      if (!edit.before || typeof edit.before.path !== "string") return "disallowed-path";
      edits.push(edit.before.path);
    }
    if (edit.after !== undefined) {
      if (!edit.after || typeof edit.after.path !== "string") return "disallowed-path";
      edits.push(edit.after.path);
    }
  }
  const paths = [
    request.fileName,
    ...(request.resolvedPath === undefined ? [] : [request.resolvedPath]),
    ...edits,
  ];
  const [root, forbidden, canonical] = await Promise.all([
    nativeRealpath(base).catch(() => undefined),
    Promise.all(
      [
        join(base, ".git"),
        ...(workspace.clonePath === undefined ? [] : [join(workspace.clonePath, ".git")]),
      ].map((path) => nativeRealpath(path).catch(() => undefined)),
    ),
    Promise.all(paths.map((path) => canonicalWritePath(base, path))),
  ]);
  const allowedPath = (path: string | undefined): path is string =>
    root !== undefined &&
    path !== undefined &&
    inside(root, path) &&
    !forbidden.some((dir) => dir !== undefined && inside(dir, path));
  const [fileName, ...attested] = canonical;
  if (!allowedPath(fileName) || attested.some((path) => !allowedPath(path)))
    return "disallowed-path";
  return attested.every((path) => path === fileName) ? "allowed" : "multiple-files";
}

function carriesEscalation(request: PermissionRequest): boolean {
  return (
    ("requestSandboxBypass" in request && request.requestSandboxBypass === true) ||
    ("requestSandboxPermissive" in request && request.requestSandboxPermissive === true) ||
    ("sandboxPathGrant" in request && request.sandboxPathGrant !== undefined)
  );
}

function carriesRedactionMarker(request: PermissionRequest): boolean {
  return request.kind === "write" && JSON.stringify(request).includes(REDACTION_MARKER);
}

function addedDiff(contents: string): string {
  const trailingNewline = contents.endsWith("\n");
  const lines = contents.split(/\r?\n/);
  if (trailingNewline) lines.pop();
  return `${lines.map((line) => `+${line}`).join("\n")}${trailingNewline ? "\n" : ""}`;
}

function writeDiff(request: Extract<PermissionRequest, { kind: "write" }>): string | undefined {
  if (request.diff) return request.diff;
  if (request.newFileContents) return addedDiff(request.newFileContents);
  return undefined;
}

function presentation(request: PermissionRequest) {
  switch (request.kind) {
    case "write": {
      const diff = writeDiff(request);
      return {
        detail: request.fileName,
        path: request.fileName,
        ...(diff === undefined ? {} : { diff }),
      };
    }
    case "read":
      return { detail: request.path, path: request.path };
    case "shell":
      return { detail: request.fullCommandText };
    case "custom-tool":
      return { detail: request.toolName };
    default:
      return { detail: request.kind };
  }
}

function deniedReason(
  request: PermissionRequest,
  gateDenied: boolean,
  writeCheck: WriteCheck,
  worktreePath: string | undefined,
): string {
  if (carriesEscalation(request)) return "Sandbox bypasses and path grants are not allowed.";
  if (request.kind === "write" && !worktreePath)
    return "This thread is Asking and cannot edit files.";
  if (carriesRedactionMarker(request))
    return "This edit contains redacted text and cannot be written back.";
  if (gateDenied || writeCheck === "disallowed-path")
    return request.kind === "write"
      ? "This thread is not allowed to edit this path."
      : "The sandbox denied this request.";
  if (writeCheck === "multiple-files")
    return "This edit names more than one file and cannot be approved as one change.";
  if (request.kind === "write" && writeDiff(request) === undefined)
    return "This edit has no diff to show for approval.";
  if (request.kind === "shell")
    return "Shell access is unavailable. Use an offered tool or a host action.";
  if (request.kind === "read") return "The requested path is not an approved read path.";
  if (request.kind === "custom-tool") return "This SPI tool is not offered in this turn.";
  return `Permission kind ${request.kind} is not allowed.`;
}

export function askingPermission(
  workspace: SandboxWorkspace,
  current: () => RuntimeEvents | undefined,
  {
    gateDenied = false,
    offeredTools,
    mode = () => "supervised",
  }: {
    gateDenied?: boolean;
    offeredTools?: ReadonlySet<string>;
    mode?: () => AccessMode;
  } = {},
): CheckedPermissionHandler {
  return async (request, _invocation, check) => {
    const events = current();
    if (!events) return { kind: "reject" };
    const table = permissionDecision(request.kind, mode());
    let decision: PermissionDecision = gateDenied || carriesEscalation(request) ? "deny" : table;
    let writeCheck: WriteCheck = "allowed";
    if (request.kind === "write" && decision !== "deny") {
      writeCheck = await checkWrite(workspace, request);
      if (
        writeCheck !== "allowed" ||
        carriesRedactionMarker(request) ||
        writeDiff(request) === undefined
      )
        decision = "deny";
      else
        decision = request.managedApprovalRequired
          ? "ask"
          : permissionDecision(request.kind, mode());
    }
    if (request.kind === "read" && decision !== "deny")
      decision = (await readIsAllowed(workspace, request)) ? "pass" : "deny";
    if (
      decision === "deny" &&
      request.kind === "custom-tool" &&
      !gateDenied &&
      !carriesEscalation(request) &&
      offeredTools?.has(request.toolName)
    )
      decision = "pass";
    if (events !== current() || check?.signal.aborted) return { kind: "reject" };
    const shown = presentation(request);
    const approved = await events.requestApproval(
      {
        approvalId: randomUUID(),
        kind: request.kind,
        ...shown,
        ...(decision === "deny"
          ? { reason: deniedReason(request, gateDenied, writeCheck, workspace.worktreePath) }
          : {}),
      },
      decision === "ask" ? undefined : decision === "pass",
      ...(check
        ? [
            decision === "pass" && request.kind === "write"
              ? { ...check, stands: () => permissionDecision("write", mode()) === "pass" }
              : check,
          ]
        : []),
    );
    return approved ? { kind: "approve-once" } : { kind: "reject" };
  };
}
