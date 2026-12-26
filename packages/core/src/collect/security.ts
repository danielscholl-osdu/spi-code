// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CoreContext } from "../context.js";
import type { ReadRecord } from "../evidence/index.js";
import type { AlertSource, AlertSources, CodeAlertFact, DependencyAlertFact, RepoAlerts, Severity } from "../facts.js";
import type { Gh } from "../forge.js";
import { errorText, pool } from "../util.js";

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
  const text = raw?.replace(INVISIBLE, "").replaceAll("`", "").replace(/\s+/g, " ").trim();
  if (!text) return {};
  const chars = [...text];
  if (chars.length <= max) return text === raw ? { text, verbatim: true } : { text, cut: true };
  const kept = chars.slice(0, max).join("");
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

// GitHub answers 404 or 403 when a list is off or hidden from this token.
function hidden(err: unknown): boolean {
  return /HTTP 40[34]\b/.test(errorText(err));
}

async function list<T>(
  gh: Gh,
  path: string,
  jq: string,
  parse: (r: Raw) => T | undefined,
): Promise<T[] | undefined> {
  try {
    const raw = await gh.pages<Raw>(`${path}?state=open&per_page=100`, jq);
    return raw.flatMap((r) => parse(r) ?? []);
  } catch (err) {
    if (hidden(err)) return undefined;
    throw err;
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

function sourceOf<T>(
  record: ReadRecord, result: PromiseSettledResult<T[] | undefined>,
  kept: AlertSource<T> | undefined, legacy: { rows?: T[] | undefined; at: string | undefined },
): AlertSource<T> {
  if (result.status === "fulfilled")
    return result.value ? { read: record, rows: result.value } : { read: record, hidden: true };
  const rows = kept ? kept.rows : legacy.rows;
  const at = kept ? (kept.read.retainedFrom ?? (kept.read.failure === undefined ? kept.read.observedAt : undefined)) : legacy.at;
  return {
    read: { ...record, failure: errorText(result.reason) || "Unknown error", ...(rows && at ? { retainedFrom: at } : {}) },
    ...(rows ? { rows } : {}),
  };
}

/** The repositories' alerts, kept whole where either list failed, and each list's own read apart. */
export async function readSecurity(
  gh: Gh,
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
    const lists = [
      list(gh, `repos/${repo}/dependabot/alerts`, DEPENDABOT_JQ, parseDependencyAlert),
      list(gh, `repos/${repo}/code-scanning/alerts`, CODE_JQ, parseCodeAlert),
    ] as const;
    const both = Promise.all(lists);
    const [, dependency, scanning] = await Promise.allSettled([both, ...lists]);
    const own = apart?.kept?.[repo];
    const old = prev?.data[repo];
    const at = readAt(prev, repo);
    sources[repo] = {
      dependabot: sourceOf({ ...record, object: "dependabot alerts" }, dependency, own?.dependabot, { rows: old?.dependabot, at }),
      code: sourceOf({ ...record, object: "code scanning alerts" }, scanning, own?.code, { rows: old?.code, at }),
    };
    try {
      const [dependabot, code] = await both;
      out[repo] = { ...(dependabot ? { dependabot } : {}), ...(code ? { code } : {}) };
      return record;
    } catch (err) {
      const last = prev?.data[repo];
      if (last) out[repo] = last;
      const retainedFrom = last ? readAt(prev, repo) : undefined;
      return {
        ...record,
        failure: errorText(err),
        ...(retainedFrom ? { retainedFrom } : {}),
      };
    }
  });
  apart?.keep(sources);
  const failed = reads.find((r) => r.failure !== undefined);
  if (failed && reads.every((r) => r.failure !== undefined)) throw new Error(failed.failure);
  return { data: out, reads };
}
