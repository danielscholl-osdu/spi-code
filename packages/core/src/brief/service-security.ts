// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CodeAlertFact, DependencyAlertFact, PastPrFact, Severity } from "../facts.js";
import { newerVersion, ownerOf, type Paths, reachOf, SEVERITY_ORDER } from "../model/repos.js";

type Group = "spi" | "upstream" | "tests";
interface RowAlert {
  number: number;
  url: string;
  createdAt: string;
  severity?: Severity;
  path?: string;
  rule: string;
  ruleSeverity?: string;
  summary?: string;
  tool: string;
  closedPr?: { number: number; url: string };
}
export interface AlertRow {
  id: string;
  source: "dependabot" | "code";
  title: string;
  group: Group;
  tooling?: boolean;
  alerts: RowAlert[];
  severity?: Severity;
  /** Null when an alert has no fixed version; absent on a rule. */
  fix?: string | null;
  /** The advisory's summary, when every alert is under the one GHSA. */
  detail?: string;
}

const GROUP_ORDER = Object.freeze({ spi: 0, upstream: 1, tests: 2 });

export const NO_FILE = "no file associated with this alert";
const VERSION = /^v?\d+(\.[0-9a-z]+)+([-+][0-9a-z.]+)*$/;

const slug = (name: string) => name.toLowerCase().replace(/[:@]/g, "-").replace(/^-+/, "");

/** A Dependabot PR closed unmerged whose head branch names this package in this manifest directory. */
export function closedFix(
  alert: Pick<DependencyAlertFact, "package" | "manifest">,
  past: readonly PastPrFact[],
): PastPrFact | undefined {
  const at = alert.manifest.lastIndexOf("/");
  const dir = at < 0 ? "" : `${alert.manifest.slice(0, at)}/`;
  const want = `${slug(alert.package)}-`;
  let found: PastPrFact | undefined;
  for (const pr of past) {
    if (pr.mergedAt || !pr.closedAt) continue;
    const rest = /^dependabot\/[^/]+\/(.+)$/.exec(pr.head)?.[1];
    if (!rest?.startsWith(dir)) continue;
    const name = rest.slice(dir.length).toLowerCase();
    if (!name.startsWith(want) || !VERSION.test(name.slice(want.length))) continue;
    if (!found || Date.parse(pr.closedAt) > Date.parse(found.closedAt ?? "")) found = pr;
  }
  return found;
}

/** Settings (no file) and tooling paths join the tests group as tooling, whatever the dependency's scope. */
export function groupOf(path: string | undefined, paths: Paths, scope?: string): Pick<AlertRow, "group" | "tooling"> {
  if (!path || reachOf(path) === "tooling") return { group: "tests", tooling: true };
  if (reachOf(path, scope) === "tests") return { group: "tests" };
  return { group: ownerOf(path, paths) === "upstream" ? "upstream" : "spi" };
}

const rank = (severity: Severity | undefined) =>
  severity ? SEVERITY_ORDER.indexOf(severity) : SEVERITY_ORDER.length;

/** One row per package or rule in each group, holding every alert number with its severity. */
export function alertRows(
  alerts: { dependabot?: DependencyAlertFact[]; code?: CodeAlertFact[] },
  paths: Paths,
  past: readonly PastPrFact[],
): AlertRow[] {
  const rows = new Map<string, AlertRow & { fixes: (string | null)[]; advisories: Set<string> }>();
  const add = (
    key: string,
    base: Omit<AlertRow, "id" | "alerts" | "severity" | "fix" | "detail">,
    alert: RowAlert,
    fix: string | null | undefined,
    advisory?: string,
  ) => {
    const id = `${base.group}:${key}`;
    const row = rows.get(id) ?? { id, ...base, alerts: [], fixes: [], advisories: new Set<string>() };
    if (base.tooling) row.tooling = true;
    row.alerts.push(alert);
    if (fix !== undefined) row.fixes.push(fix);
    if (advisory) row.advisories.add(advisory);
    if (alert.severity && rank(alert.severity) < rank(row.severity)) row.severity = alert.severity;
    rows.set(id, row);
  };
  for (const a of alerts.dependabot ?? []) {
    const pr = closedFix(a, past);
    add(
      `dep:${a.package.toLowerCase()}`,
      { source: "dependabot", title: a.package, ...groupOf(a.manifest, paths, a.scope) },
      {
        number: a.number,
        severity: a.severity,
        url: a.url,
        createdAt: a.createdAt,
        path: a.manifest,
        rule: a.advisory,
        summary: a.summary,
        tool: "Dependabot",
        ...(pr ? { closedPr: { number: pr.number, url: pr.url } } : {}),
      },
      a.fixed ?? null,
      a.advisory || `#${a.number}`,
    );
  }
  for (const a of alerts.code ?? []) {
    const path = a.path && a.path.toLowerCase() !== NO_FILE ? a.path : undefined;
    add(
      `code:${a.tool}:${a.rule}`,
      { source: "code", title: a.description, ...groupOf(path, paths) },
      {
        number: a.number,
        ...(a.severity ? { severity: a.severity } : {}),
        ...(a.ruleSeverity ? { ruleSeverity: a.ruleSeverity } : {}),
        url: a.url,
        createdAt: a.createdAt,
        ...(path ? { path } : {}),
        rule: a.rule,
        tool: a.tool || "Code scanning",
      },
      undefined,
    );
  }
  return [...rows.values()]
    .map(({ fixes, advisories, ...row }) => {
      const detail = advisories.size === 1 ? row.alerts[0]?.summary : undefined;
      const fix = fixes.includes(null)
        ? null
        : fixes.reduce<string | undefined>((best, v) => (v && (!best || newerVersion(v, best)) ? v : best), undefined);
      return {
        ...row,
        alerts: row.alerts.sort((a, b) => rank(a.severity) - rank(b.severity) || b.number - a.number),
        ...(row.source === "dependabot" ? { fix: fix ?? null } : {}),
        ...(detail ? { detail } : {}),
      };
    })
    .sort(
      (a, b) =>
        GROUP_ORDER[a.group] - GROUP_ORDER[b.group] ||
        rank(a.severity) - rank(b.severity) ||
        b.alerts.length - a.alerts.length ||
        a.title.localeCompare(b.title),
    );
}
