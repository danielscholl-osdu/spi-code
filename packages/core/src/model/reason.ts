// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { clip, plural } from "../util.js";
import { plainText, redactReason } from "./log-text.js";

export interface Annotation {
  level: string;
  title?: string | null;
  message: string;
}

const GENERIC = /^Process completed with exit code \d+\.?$/;
const MAX = 220;

/** The reason a job may keep: credentials go before the cut, which could split one. */
const savedReason = (text: string): string => clip(redactReason(text), MAX);

// A job's own failure annotation is the reason, unless it is only the runner's
// exit-code line; the environment wait notice is the next best. `oneLine` keeps
// only the first line of a message.
export function reasonFromAnnotations(
  annotations: readonly Annotation[],
  oneLine = false,
): string | undefined {
  const said = annotations.map(({ level, message }) => ({
    level,
    message: plainText(message).trim(),
  }));
  const failure = said.find(
    ({ level, message }) => level === "failure" && message.length > 0 && !GENERIC.test(message),
  );
  const found =
    failure ?? said.find(({ message }) => /^waiting for the environment:/i.test(message));
  if (!found) return undefined;
  return savedReason(oneLine ? (found.message.split("\n")[0] ?? "") : found.message);
}

function cleanLines(text: string): string[] {
  return plainText(text)
    .split("\n")
    .map((l) => l.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z\s?/, ""));
}

function joinWrapped(lines: readonly string[], start: number, first: string): string {
  const parts = [first.trim()];
  for (let i = start + 1; i < Math.min(lines.length, start + 12); i++) {
    const l = (lines[i] ?? "").trim();
    if (l.length === 0 || l.startsWith("##[") || /^(ERROR|INFO|WARN|DEBUG)\b/.test(l)) break;
    parts.push(l);
  }
  return parts.join(" ");
}

// Retried errors repeat their message; a later segment that the first one
// already ends with adds nothing.
function dedupeSegments(text: string): string {
  const kept: string[] = [];
  for (const seg of text.split(/;\s*/)) {
    const key = seg.trim();
    if (key.length === 0 || kept.some((k) => k === key || k.endsWith(key))) continue;
    kept.push(key);
  }
  return kept.join("; ");
}

const NOISE = Object.freeze([
  /^BUILD FAILURE$/,
  /^-> \[Help \d+\]$/,
  /^To see the full stack trace/,
  /^Re-run Maven/,
  /^For more information about the errors/,
  /^\[Help \d+\]/,
  /^After correcting the problems/,
  /^\S+ \.+ FAILURE \[/,
  /^Failed to execute goal .*enforce/,
  /^Rule \d+: .* failed with message:$/,
]);

// The log is the fallback when annotations carry nothing but the exit code: a
// Maven enforcer line, a "Deployment failed:" paragraph, or the first real error.
// `oneLine` keeps to the line that names the failure: every log line has its own
// timestamp, so a wrapped message and the next command's output look the same.
export function reasonFromLog(text: string, oneLine = false): string | undefined {
  const reason = firstError(cleanLines(text), oneLine);
  return reason === undefined ? undefined : savedReason(reason);
}

function firstError(lines: readonly string[], oneLine: boolean): string | undefined {
  const message = (start: number, first: string) =>
    oneLine ? first : dedupeSegments(joinWrapped(lines, start, first));
  for (const l of lines) {
    const jdk =
      /Detected JDK .* is version (\S+) which is not in the allowed range (\S+?)\.?$/.exec(l);
    if (jdk) return `RequireJavaVersion: JDK ${jdk[1]} is outside the allowed range ${jdk[2]}`;
  }
  for (let i = 0; i < lines.length; i++) {
    const m = /(Deployment failed|Unable to resolve OSDU service images): (.*)$/.exec(
      lines[i] ?? "",
    );
    if (m) return message(i, `${m[1]}: ${m[2]}`);
  }
  for (const l of lines) {
    const m = /^\[ERROR\]\s+(.*)$/.exec(l);
    if (!m) continue;
    const msg = (m[1] ?? "").trim();
    if (msg.length === 0 || NOISE.some((re) => re.test(msg))) continue;
    return msg;
  }
  for (let i = 0; i < lines.length; i++) {
    const m = /^(?:Error|ERROR|error): (.*)$/.exec((lines[i] ?? "").trim());
    if (m) return message(i, m[1] ?? "");
  }
  for (const l of lines) {
    const m = /^##\[error\](.*)$/.exec(l);
    if (m && !GENERIC.test((m[1] ?? "").trim())) return m[1] ?? "";
  }
  return undefined;
}

const CLAUSE = 90;

function list(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

// "Tests run: 24, Failures: 0, Errors: 24, ... -- in a.b.CTests" → "24 errors in CTests".
function surefire(reason: string): string | undefined {
  const m =
    /Tests run: \d+, Failures: (\d+), Errors: (\d+)(?:, Skipped: \d+)?.*?(?:-{1,2} in (\S+))?$/.exec(
      reason,
    );
  if (!m) return undefined;
  const counts = [
    [Number(m[1]), "failure"],
    [Number(m[2]), "error"],
  ] as const;
  const named = counts.filter(([n]) => n > 0).map(([n, w]) => plural(n, w));
  if (named.length === 0) return undefined;
  const cls = m[3]?.split(".").pop();
  return `${named.join(", ")}${cls ? ` in ${cls}` : ""}`;
}

function halted(reason: string): string | undefined {
  const m = /^UNKNOWN_TOP_LEVEL: unclassified top-level entr(?:y|ies): (.+)$/.exec(reason);
  if (!m) return undefined;
  const entries = (m[1] ?? "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
  return entries.length === 1
    ? `sync halted on ${entries[0]}, an unclassified top-level entry`
    : `sync halted on ${list(entries)}, unclassified top-level entries`;
}

function suites(reason: string): string | undefined {
  const m = /^failed suites?: (.+)$/i.exec(reason);
  if (!m) return undefined;
  const names = (m[1] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return `the ${list(names)} suite${names.length === 1 ? "" : "s"}`;
}

const GHCR_IMAGE = /ghcr\.io\S*?azure(?:\/|%2F)(osdu-spi-[a-z0-9_-]+)/i;
const PULL_CODES: ReadonlyArray<[RegExp, string]> = Object.freeze([
  [/\b401\b/, "401"],
  [/\b403\b/, "403"],
  [/manifest unknown/i, "manifest unknown"],
  [/unauthorized/i, "unauthorized"],
  [/denied/i, "denied"],
]);

// An image under ghcr.io/azure/osdu-spi-* refused with an auth or pull code.
export function pullFailure(reason: string): { image: string; code: string } | undefined {
  const image = GHCR_IMAGE.exec(reason)?.[1];
  const code = PULL_CODES.find(([re]) => re.test(reason))?.[1];
  return image && code ? { image: `ghcr.io/azure/${image.toLowerCase()}`, code } : undefined;
}

function rewrite(reason: string): string {
  const pull = pullFailure(reason);
  if (pull) return `cannot pull ${pull.image}: ${pull.code}`;
  if (/GitLab API unreachable/i.test(reason))
    return "GitLab API unreachable while resolving images";
  const aad = /AADSTS(\d+): ([^.]+)/.exec(reason);
  if (aad) return `Azure sign-in failed: AADSTS${aad[1]} ${aad[2]?.trim()}`;
  const drift = /deployed ref \((v[\d.]+)\) drifted from declared stackVersion \((v[\d.]+)\)/.exec(
    reason,
  );
  if (drift) return `deployed ${drift[1]} drifted from declared ${drift[2]}`;
  const notDeployable = /environment is not deployable after \d+ minutes: (.*)$/.exec(reason);
  if (notDeployable) return `not deployable: ${notDeployable[1]}`;
  const waiting = /^waiting for the environment: (.*)$/i.exec(reason);
  if (waiting) return `waiting: ${waiting[1]}`;
  return surefire(reason) ?? halted(reason) ?? suites(reason) ?? reason;
}

// One clause for a queue row: cut at the last sentence or clause boundary that
// fits, else at the last whole word.
export function clause(text: string, max = CLAUSE): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const head = flat.slice(0, max + 1);
  let cut = -1;
  for (const m of head.matchAll(/[.;:,](?= )| [·—-](?= )/g)) {
    if (m.index !== undefined && m.index <= max && m.index >= max / 3) cut = m.index;
  }
  if (cut > 0) return flat.slice(0, cut).trimEnd();
  const space = flat.lastIndexOf(" ", max - 1);
  return `${flat.slice(0, space > 0 ? space : max - 1).trimEnd()}…`;
}

// A failure reason as one row clause; the raw text stays with the inspector.
export function summarizeReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  return clause(rewrite(reason.trim()));
}
