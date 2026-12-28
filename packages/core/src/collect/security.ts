// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CoreContext } from "../context.js";
import type { ReadRecord } from "../evidence/index.js";
import type { AlertSource, AlertSources, CodeAlertFact, DependencyAlertFact, RepoAlerts, Severity } from "../facts.js";
import { type Exec, failureLine } from "../exec/index.js";
import { failureOf } from "../forge.js";
import { redactReason } from "../model/log-text.js";
import { errorText, parseJson, pool } from "../util.js";

const DEPENDABOT_JQ = `.[] | {number, severity: .security_advisory.severity, package: .dependency.package.name, ecosystem: .dependency.package.ecosystem, manifest: .dependency.manifest_path, scope: .dependency.scope, fixed: .security_vulnerability.first_patched_version.identifier, advisory: .security_advisory.ghsa_id, cve: .security_advisory.cve_id, summary: .security_advisory.summary, url: .html_url, createdAt: .created_at}`;

export const CODE_JQ = `.[] | {number, severity: .rule.security_severity_level, ruleSeverity: .rule.severity, rule: .rule.id, description: .rule.description, fullDescription: .rule.full_description, tags: .rule.tags, tool: .tool.name, path: .most_recent_instance.location.path, url: .html_url, createdAt: .created_at}`;

const SEVERITIES: ReadonlySet<string> = new Set(["critical", "high", "medium", "low"]);
/** The longest rule help kept, in characters, its ellipsis included. */
export const HELP_MAX = 300;
const TAGS_MAX = 20;
const TAG_MAX = 100;

type Raw = Record<string, unknown>;

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function severity(v: unknown): Severity | undefined {
  const s = str(v)?.toLowerCase();
  if (s === "moderate") return "medium";
  return s && SEVERITIES.has(s) ? (s as Severity) : undefined;
}

const INVISIBLE = /(?![\t\n\v\f\r])[\p{Cc}\p{Cf}]/gu;

/** Scanner text on one line within max characters, cut only between words: verbatim when unchanged, cut when not. */
function oneLine(v: unknown, max: number): { text?: string; cut?: true; verbatim?: true } {
  const raw = str(v);
  const visible = raw?.replace(INVISIBLE, "").replaceAll("`", "") ?? "";
  const text = visible.replace(/\s+/g, " ").trim();
  if (!text) return {};
  if ([...text].length <= max) return text === raw ? { text, verbatim: true } : { text, cut: true };
  const safe = redactReason(visible);
  const kept = [...safe].slice(0, max).join("");
  if (kept === safe) return { text: safe, cut: true };
  const space = kept.lastIndexOf(" ");
  return space > 0 ? { text: `${kept.slice(0, space)}…`, cut: true } : { cut: true };
}

function tagsOf(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const tags = v.filter((tag): tag is string => typeof tag === "string" && tag.length > 0 && tag.length <= TAG_MAX);
  return tags.length > 0 ? tags.slice(0, TAGS_MAX) : undefined;
}

export function parseDependencyAlert(r: Raw): DependencyAlertFact | undefined {
  const sev = severity(r.severity);
  const pkg = str(r.package);
  const manifest = str(r.manifest);
  const url = str(r.url);
  if (typeof r.number !== "number" || !sev || !pkg || !manifest || !url) return undefined;
  const scope = str(r.scope);
  const fixed = str(r.fixed);
  const cve = str(r.cve);
  return {
    number: r.number,
    severity: sev,
    package: pkg,
    ecosystem: str(r.ecosystem) ?? "",
    manifest,
    ...(scope === "runtime" || scope === "development" ? { scope } : {}),
    ...(fixed ? { fixed } : {}),
    advisory: str(r.advisory) ?? "",
    ...(cve ? { cve } : {}),
    summary: str(r.summary) ?? pkg,
    url,
    createdAt: str(r.createdAt) ?? "",
  };
}

export function parseCodeAlert(r: Raw): CodeAlertFact | undefined {
  const rule = str(r.rule);
  const url = str(r.url);
  if (typeof r.number !== "number" || !rule || !url) return undefined;
  const sev = severity(r.severity);
  const ruleSeverity = str(r.ruleSeverity);
  const path = str(r.path);
  const help = oneLine(r.fullDescription, HELP_MAX);
  const fullDescription = help.text;
  const tags = tagsOf(r.tags);
  return {
    number: r.number,
    ...(sev ? { severity: sev } : {}),
    ...(ruleSeverity ? { ruleSeverity } : {}),
    rule,
    description: str(r.description) ?? rule,
    ...(fullDescription ? { fullDescription } : {}),
    ...(help.cut ? { cut: true as const } : {}),
    ...(help.verbatim ? { verbatim: true as const } : {}),
    ...(tags ? { tags } : {}),
    tool: str(r.tool) ?? "",
    ...(path ? { path } : {}),
    url,
    createdAt: str(r.createdAt) ?? "",
  };
}

/** GitHub's whole message for a list that is off, or that this token is not shown. */
const NOT_SHOWN: ReadonlySet<string> = new Set([
  "not found",
  "no analysis found",
  "dependabot alerts are disabled for this repository",
  "dependabot alerts are not available for archived repositories",
  "advanced security must be enabled for this repository to use code scanning",
  "code security must be enabled for this repository to use code scanning",
  "code scanning is not enabled for this repository",
  "code scanning is not enabled for this repository. please enable code scanning in the repository settings",
  "resource not accessible by integration",
  "resource not accessible by personal access token",
  "you are not authorized to read code scanning alerts",
  "you are not authorized to perform this operation",
]);

function hidden(said: string): boolean {
  const message = /^gh: (.+?)\.? \(HTTP 40[34]\)$/.exec(said)?.[1];
  return message !== undefined && NOT_SHOWN.has(message.toLowerCase());
}

/** One list as gh answered it: a failure holds the rows of the pages before it. */
type Listed<T> = { hidden: true } | { rows: T[]; raw: number; failure?: string };

async function list<T>(exec: Exec, path: string, jq: string, parse: (r: Raw) => T | undefined): Promise<Listed<T>> {
  try {
    const url = `${path}?state=open&per_page=100`;
    // Accepting the failure keeps gh's message whole: the port cuts a refused one at 200 characters.
    const res = await exec.runText("gh", ["api", "--paginate", url, "--jq", jq], {
      timeoutMs: 90_000, acceptNonZeroExit: true,
    });
    if (!res.ok) return { rows: [], raw: 0, failure: `gh api ${url}: ${res.error}` };
    const lines = res.data.split("\n").filter((line) => line.trim());
    if (!res.exitCode) {
      const raw = lines.map((line) => parseJson(line) as Raw);
      return { rows: raw.flatMap((r) => parse(r) ?? []), raw: raw.length };
    }
    const said = (res.stderr ?? "").split("\n").map((line) => line.trim()).find(Boolean) ?? `exit ${res.exitCode}`;
    const rows = lines.flatMap((line) => parse(rowOf(line)) ?? []);
    if (rows.length === 0 && hidden(said)) return { hidden: true };
    return { rows, raw: rows.length, failure: `gh api ${url}: ${failureLine(res.stderr ?? "", res.exitCode)}` };
  } catch (err) {
    return { rows: [], raw: 0, failure: errorText(err) || "Unknown error" };
  }
}

/** A line gh printed before it failed; the last one is the error's own body, in any shape. */
function rowOf(line: string): Raw {
  try {
    return Object(JSON.parse(line)) as Raw;
  } catch {
    return {};
  }
}

export interface SecurityRead {
  data: Record<string, RepoAlerts>;
  reads: readonly ReadRecord[];
  // The area's own observation time, used when a repository has data but no read record.
  at?: string;
}

/** When the rows a repository's record stands on were read. */
function readAt(prev: SecurityRead | undefined, repo: string): string | undefined {
  const previous = prev?.reads.find((r) => r.source === repo && r.object === "security");
  return previous
    ? (previous.retainedFrom ?? (previous.failure === undefined ? previous.observedAt : undefined))
    : prev?.at;
}

function sourceOf<T extends { number: number }>(
  record: ReadRecord, listed: Listed<T>,
  kept: AlertSource<T> | undefined, legacy: { rows?: T[] | undefined; at: string | undefined },
): AlertSource<T> {
  if ("hidden" in listed) return { read: record, hidden: true };
  const { rows, raw, failure } = listed;
  if (failure === undefined) {
    if (rows.length === raw) return { read: record, rows };
    return { read: { ...record, completeness: { kind: "cut", reason: "malformed alerts", read: rows.length, total: raw } }, rows };
  }
  const old = kept ? kept.rows : legacy.rows;
  // A failed read that kept nothing older supplied its rows itself, from the pages before it failed.
  const at = kept ? (kept.read.retainedFrom ?? kept.read.observedAt) : legacy.at;
  const read = new Set(rows.map(({ number }) => number));
  const older = (old ?? []).filter(({ number }) => !read.has(number));
  const held = [...rows, ...older];
  const stands = older.length > 0 || (old && held.length === 0);
  return {
    read: { ...record, failure: failureOf([{ failure }, kept?.read]) ?? failure, ...(stands && at ? { retainedFrom: at } : {}) },
    ...(old || held.length ? { rows: held } : {}),
  };
}

const listFailure = (listed: Listed<unknown>) => ({ failure: "failure" in listed ? listed.failure : undefined });
const rowsOf = <T>(listed: Listed<T>) => ("hidden" in listed ? undefined : listed.rows);

/** The repositories' alerts, kept whole where either list failed, and each list's own read apart. */
export async function readSecurity(
  exec: Exec,
  prev: SecurityRead | undefined,
  ctx: CoreContext,
  apart?: { kept: Record<string, AlertSources> | undefined; keep: (sources: Record<string, AlertSources>) => void },
): Promise<SecurityRead> {
  const out: Record<string, RepoAlerts> = {};
  const sources: Record<string, AlertSources> = {};
  const reads = await pool(ctx.fleet.repos, 4, async (repo): Promise<ReadRecord> => {
    const record: ReadRecord = {
      source: repo,
      object: "security",
      observedAt: ctx.clock.now().toISOString(),
      completeness: { kind: "complete" },
    };
    const [dependency, scanning] = await Promise.all([
      list(exec, `repos/${repo}/dependabot/alerts`, DEPENDABOT_JQ, parseDependencyAlert),
      list(exec, `repos/${repo}/code-scanning/alerts`, CODE_JQ, parseCodeAlert),
    ]);
    const own = apart?.kept?.[repo];
    const last = prev?.data[repo];
    const at = readAt(prev, repo);
    sources[repo] = {
      dependabot: sourceOf({ ...record, object: "dependabot alerts" }, dependency, own?.dependabot, { rows: last?.dependabot, at }),
      code: sourceOf({ ...record, object: "code scanning alerts" }, scanning, own?.code, { rows: last?.code, at }),
    };
    const failure = failureOf([listFailure(dependency), listFailure(scanning)]);
    if (failure === undefined) {
      const [dependabot, code] = [rowsOf(dependency), rowsOf(scanning)];
      out[repo] = { ...(dependabot ? { dependabot } : {}), ...(code ? { code } : {}) };
      return record;
    }
    if (last) out[repo] = last;
    return { ...record, failure, ...(last && at ? { retainedFrom: at } : {}) };
  });
  apart?.keep(sources);
  if (reads.length && reads.every((r) => r.failure !== undefined)) throw new Error(failureOf(reads));
  return { data: out, reads };
}
