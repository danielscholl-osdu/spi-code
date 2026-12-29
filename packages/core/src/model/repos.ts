// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { type ServiceDef, TEMPLATE_REPO } from "../config.js";
import type { CoreContext } from "../context.js";
import type {
  CodeAlertFact,
  DependencyAlertFact,
  Facts,
  IssueFact,
  PrFact,
  RadarFacts,
  RepoAlerts,
  RepoFact,
  Severity,
  SyncedPaths,
} from "../facts.js";
import type { SweepReads } from "../sweep/index.js";
import { prVerdict } from "./checks.js";
import { parseFilter } from "./filter.js";
import { forkOwned } from "./radar.js";
import { alertLists, listAt, openAlerts, type OpenReads, openListRead } from "./read-freshness.js";
import { type IssueKind, issueKind, outsider, prKind } from "./work.js";

// Who fixes a file: the program, the template that syncs it, or the upstream project.
export type Owner = "spi" | "template" | "upstream";
// Whether a file reaches the running service, only its tests, or only its tooling;
// settings for a repository-level finding that names no file.
export type Reach = "shipped" | "settings" | "tests" | "tooling";
export type PrState =
  | "draft"
  | "conflicts"
  | "red"
  | "changes requested"
  | "needs review"
  | "behind"
  | "running"
  | "ready";
export type ChangeKind = "feature" | "fix" | "maintenance" | "other";

export const SEVERITY_ORDER: readonly Severity[] = Object.freeze(["critical", "high", "medium", "low"]);
const OWNER_RANK: Readonly<Record<Owner, number>> = Object.freeze({ spi: 0, template: 1, upstream: 2 });
const REACH_RANK: Readonly<Record<Reach, number>> = Object.freeze({ shipped: 0, settings: 0, tooling: 1, tests: 2 });

const MAINTENANCE: ReadonlySet<string> = new Set(["refactor", "chore", "docs", "ci", "build", "test", "perf", "style"]);
const TOOLING_TOPS: ReadonlySet<string> = new Set([".github", "deployments", "devops", "scripts", "tools", "docs"]);
const TEST_SEGMENT = /^testing$|(^|[-_.])tests?([-_.]|$)/i;

export interface ChangePr {
  pr: PrFact;
  // The conventional-commit type, empty when the title carries none.
  type: string;
  kind: ChangeKind;
  breaking: boolean;
  subject: string;
  state: PrState;
  outsider: boolean;
  // Other repositories with the same change open, by short name.
  elsewhere: string[];
}

export interface DependencyPr {
  pr: PrFact;
  package?: string;
  from?: string;
  to?: string;
  // The manifest directory, relative to the repository root.
  dir: string;
  owner: Owner;
  reach: Reach;
  state: PrState;
  // Open alerts on the same package and directory.
  closes: number;
}

/** A group's alerts of one severity: the oldest, absent when one has no date, and the version that closes them all, absent when one has none. */
export interface SeverityPart {
  count: number;
  since?: string;
  fix?: string;
}

export interface AlertGroup {
  id: string;
  source: "dependabot" | "code";
  // The package, or the rule's description.
  name: string;
  // The manifest, or the tree the findings sit in.
  where: string;
  owner: Owner;
  reach: Reach;
  // The worst severity; undefined for code rules that carry none.
  severity?: Severity;
  count: number;
  since?: string;
  counts: Partial<Record<Severity, number>>;
  severities: Partial<Record<Severity, SeverityPart>>;
  // The version that closes every alert in the group; undefined when one has no fix.
  fix?: string;
  unfixed: number;
  pr?: number;
  tool?: string;
  rule?: string;
  url: string;
  // Other repositories where the same package or rule is ours, by short name.
  elsewhere: string[];
}

export interface Tally {
  ours: number;
  upstream: number;
}

export interface RepoRow {
  repo: string;
  name: string;
  group: "program" | "fork";
  url: string;
  changes: ChangePr[];
  dependabot: DependencyPr[];
  pipeline: number;
  issues: Record<IssueKind, IssueFact[]>;
  alerts: AlertGroup[];
  // Critical and high alerts in shipped code, by kind; undefined while a list is unread or hidden from this token.
  vulnerabilities?: Tally;
  codeScanning?: Tally;
  unreadPrs: number;
  unreadIssues: number;
  // How each open list was read: only one read whole may say it holds none.
  reads: OpenReads;
  // When each scanner's alerts were read.
  alertsAt: Partial<Record<AlertGroup["source"], string>>;
}

export interface ReposModel {
  rows: RepoRow[];
}

export interface Paths {
  owned: string[];
  synced?: SyncedPaths;
  program: boolean;
}

function under(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

// A template workflow lands in a fork's .github/workflows under the same name.
function templateFile(path: string, synced: SyncedPaths): boolean {
  if (synced.dirs.some((d) => under(path, d)) || synced.files.includes(path)) return true;
  const wf = /^\.github\/workflows\/([^/]+)$/.exec(path)?.[1];
  return !!wf && synced.files.includes(`.github/template-workflows/${wf}`);
}

export function ownerOf(path: string, p: Paths): Owner {
  if (p.program) return "spi";
  if (p.owned.some((o) => under(path, o))) return "spi";
  if (p.synced && templateFile(path, p.synced)) return "template";
  return "upstream";
}

export function reachOf(path: string, scope?: string): Reach {
  if (scope === "development") return "tests";
  const dirs = path.split("/").slice(0, -1);
  if (dirs.some((d) => TEST_SEGMENT.test(d))) return "tests";
  if (TOOLING_TOPS.has(dirs[0] ?? "")) return "tooling";
  return "shipped";
}

function treeOf(path: string | undefined, p: Paths): string {
  if (!path) return "";
  const owned = p.owned.find((o) => under(path, o));
  if (owned && !p.program) return owned;
  const parts = path.split("/");
  const top = parts[0] ?? path;
  if (parts.length > 2 && (top === "testing" || top === "provider")) return `${top}/${parts[1]}`;
  return parts.length > 1 ? top : path;
}

export function prState(pr: PrFact): PrState {
  if (pr.draft) return "draft";
  if (pr.mergeState === "DIRTY") return "conflicts";
  const verdict = prVerdict(pr);
  if (verdict === "red") return "red";
  if (pr.reviewDecision === "CHANGES_REQUESTED") return "changes requested";
  if (pr.reviewDecision === "REVIEW_REQUIRED") return "needs review";
  if (pr.mergeState === "BEHIND") return "behind";
  if (verdict === "pending") return "running";
  return "ready";
}

export function conventional(title: string): { type: string; breaking: boolean; subject: string } {
  const m = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/.exec(title.trim());
  if (!m) return { type: "", breaking: false, subject: title.trim() };
  return { type: (m[1] as string).toLowerCase(), breaking: !!m[3], subject: m[4] as string };
}

function changeKind(type: string): ChangeKind {
  if (type === "feat") return "feature";
  if (type === "fix") return "fix";
  return MAINTENANCE.has(type) ? "maintenance" : "other";
}

// "Bump x from 1 to 2 in /dir", with or without a conventional prefix or a group suffix.
export function parseBump(
  title: string,
): { package: string; from: string; to: string; dir: string } | undefined {
  const { subject } = conventional(title);
  const m = /^bump (\S+) from (\S+) to (\S+?)(?: in (\/\S*))?(?: in the .*)?$/i.exec(subject);
  if (!m) return undefined;
  const strip = (v: string) => v.replace(/^`|`$/g, "");
  return {
    package: m[1] as string,
    from: strip(m[2] as string),
    to: strip(m[3] as string),
    dir: (m[4] ?? "/").replace(/^\/+|\/+$/g, ""),
  };
}

function dirOf(path: string): string {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
}

const PRE_RELEASE = /^(alpha|beta|milestone|rc|cr|pre|preview|dev|snapshot|canary|nightly|next)$/;
// A lone letter is one only before a number: 5.0.0b1, not OpenSSL's 1.0.2a.
const PRE_LETTER = /^[abcm]$/;

// Numeric-aware: 2.21.10 is newer than 2.21.7, and a pre-release is older than its release.
export function newerVersion(a: string, b: string): boolean {
  const parts = (v: string) => v.toLowerCase().replace(/^v(?=\d)/, "").match(/\d+|[a-z]+/g) ?? [];
  const pa = parts(a);
  const pb = parts(b);
  const pre = (p: string[], i: number) =>
    PRE_RELEASE.test(p[i] ?? "") || (PRE_LETTER.test(p[i] ?? "") && /^\d/.test(p[i + 1] ?? ""));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pre(pa, i) !== pre(pb, i)) return pre(pb, i);
    const x = pa[i] ?? "0";
    const y = pb[i] ?? "0";
    const nx = Number(x);
    const ny = Number(y);
    if (x === y || nx === ny) continue;
    return Number.isNaN(nx) || Number.isNaN(ny) ? x > y : nx > ny;
  }
  return false;
}

/** The fixes of one package in several places: the lowest and highest first patched, equal only where every text is the same; none where one has no fix. */
export function fixRange(fixes: readonly (string | undefined)[]): { lowest: string; highest: string } | undefined {
  const versions = fixes.filter((v): v is string => !!v);
  if (versions.length < fixes.length) return undefined;
  // Two spellings can compare equal, so the text settles which end each is.
  const above = (a: string, b: string) => newerVersion(a, b) || (!newerVersion(b, a) && a > b);
  versions.sort((a, b) => (above(a, b) ? 1 : above(b, a) ? -1 : 0));
  const [lowest, highest] = [versions[0], versions.at(-1)];
  return lowest && highest ? { lowest, highest } : undefined;
}

/** What patches them, in the Security page's words: never one version said to close them all. */
export const patchedText = ({ lowest, highest }: { lowest: string; highest: string }): string =>
  `first patched ${lowest === highest ? lowest : `${lowest} to ${highest}`}`;

function worst(counts: Partial<Record<Severity, number>>): Severity | undefined {
  return SEVERITY_ORDER.find((s) => (counts[s] ?? 0) > 0);
}

function severeCount(counts: Partial<Record<Severity, number>>): number {
  return (counts.critical ?? 0) + (counts.high ?? 0);
}

const DATE = z.iso.datetime({ offset: true });
/** When an alert opened, where GitHub gave a date. */
export const openedAt = ({ createdAt }: Pick<DependencyAlertFact, "createdAt">) =>
  DATE.safeParse(createdAt).success ? createdAt : undefined;

type Dated = Pick<DependencyAlertFact, "createdAt" | "fixed"> & { severity?: Severity };
function severitiesOf(alerts: readonly Dated[]): AlertGroup["severities"] {
  return Object.fromEntries(SEVERITY_ORDER.flatMap((severity) => {
    const own = alerts.filter((alert) => alert.severity === severity);
    if (!own.length) return [];
    const opened = own.flatMap((alert) => openedAt(alert) ?? []).sort((a, b) => Date.parse(a) - Date.parse(b));
    const fixes = own.flatMap(({ fixed }) => fixed || []).sort((a, b) => (newerVersion(a, b) ? -1 : 1));
    const part: SeverityPart = {
      count: own.length,
      ...(opened[0] && opened.length === own.length ? { since: opened[0] } : {}),
      ...(fixes[0] && fixes.length === own.length ? { fix: fixes[0] } : {}),
    };
    return [[severity, part]];
  }));
}

function dependencyGroups(alerts: readonly DependencyAlertFact[], p: Paths): AlertGroup[] {
  const groups = new Map<string, AlertGroup>();
  const members = new Map<string, Dated[]>();
  for (const a of alerts) {
    const id = `dep:${a.manifest}:${a.package.toLowerCase()}`;
    let g = groups.get(id);
    if (!g) {
      g = {
        id,
        source: "dependabot",
        name: a.package,
        where: a.manifest,
        owner: ownerOf(a.manifest, p),
        reach: reachOf(a.manifest, a.scope),
        count: 0,
        counts: {},
        severities: {},
        unfixed: 0,
        url: a.url,
        elsewhere: [],
      };
      groups.set(id, g);
    } else {
      const reach = reachOf(a.manifest, a.scope);
      if (REACH_RANK[reach] < REACH_RANK[g.reach]) g.reach = reach;
    }
    const opened = openedAt(a);
    if (opened && (!g.since || Date.parse(opened) < Date.parse(g.since))) g.since = opened;
    g.count++;
    g.counts[a.severity] = (g.counts[a.severity] ?? 0) + 1;
    members.set(id, [...(members.get(id) ?? []), a]);
    if (!a.fixed) g.unfixed++;
    else if (!g.fix || newerVersion(a.fixed, g.fix)) g.fix = a.fixed;
  }
  return [...groups.values()].map((g) => {
    const out = { ...g, severity: worst(g.counts), severities: severitiesOf(members.get(g.id) ?? []) };
    if (g.unfixed > 0) delete out.fix;
    return out;
  });
}

function codeGroups(alerts: readonly CodeAlertFact[], p: Paths): AlertGroup[] {
  const groups = new Map<string, Map<string, AlertGroup>>();
  const members = new Map<AlertGroup, Dated[]>();
  for (const a of alerts) {
    // A repository-level finding names no file; GitHub fills the path with a sentence.
    const path = a.path && !/\s/.test(a.path) ? a.path : undefined;
    const tree = treeOf(path, p);
    const baseId = `code:${a.tool}:${a.rule}:${tree}`;
    const owner = ownerOf(path ?? "", p);
    const reach = path ? reachOf(path) : "settings";
    const variants = groups.get(baseId) ?? new Map<string, AlertGroup>();
    const variant = `${owner}:${reach}`;
    let g = variants.get(variant);
    if (!g) {
      g = {
        id: baseId,
        source: "code",
        name: a.description,
        where: tree,
        owner,
        reach,
        count: 0,
        counts: {},
        severities: {},
        unfixed: 0,
        tool: a.tool,
        rule: a.rule,
        url: a.url,
        elsewhere: [],
      };
      variants.set(variant, g);
      groups.set(baseId, variants);
    }
    const opened = openedAt(a);
    if (opened && (!g.since || Date.parse(opened) < Date.parse(g.since))) g.since = opened;
    g.count++;
    if (a.severity) g.counts[a.severity] = (g.counts[a.severity] ?? 0) + 1;
    members.set(g, [...(members.get(g) ?? []), a]);
  }
  return [...groups.entries()].flatMap(([baseId, variants]) => {
    const ordered = [...variants.values()].sort(groupRank);
    return ordered.map((g, index) => ({
      ...g,
      id: index === 0 ? baseId : `${baseId}:${g.owner}:${g.reach}`,
      severity: worst(g.counts),
      severities: severitiesOf(members.get(g) ?? []),
    }));
  });
}

function severityRank(s: Severity | undefined): number {
  return s ? SEVERITY_ORDER.indexOf(s) : SEVERITY_ORDER.length;
}

export function groupRank(a: AlertGroup, b: AlertGroup): number {
  return (
    OWNER_RANK[a.owner === "template" ? "spi" : a.owner] -
      OWNER_RANK[b.owner === "template" ? "spi" : b.owner] ||
    REACH_RANK[a.reach] - REACH_RANK[b.reach] ||
    severityRank(a.severity) - severityRank(b.severity) ||
    b.count - a.count ||
    a.name.localeCompare(b.name)
  );
}

function tally(groups: readonly AlertGroup[], keep: (g: AlertGroup) => boolean): Tally {
  const out: Tally = { ours: 0, upstream: 0 };
  for (const g of groups) {
    if (!keep(g)) continue;
    out[g.owner === "upstream" ? "upstream" : "ours"] += severeCount(g.counts);
  }
  return out;
}

// The words a fork's name takes in a title, so one change across forks reads as one.
function nameTokens(fork: ServiceDef | undefined): string[] {
  if (!fork) return [];
  const tail = fork.upstream.split("/").pop();
  return [...new Set([fork.id, fork.prefix, tail].filter((t): t is string => !!t))].sort(
    (a, b) => b.length - a.length,
  );
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function titleShape(title: string, fork: ServiceDef | undefined): string {
  let out = title.toLowerCase().trim();
  for (const t of nameTokens(fork)) {
    out = out.replace(new RegExp(`\\b${escapeRe(t.toLowerCase())}\\b( service)?`, "g"), "<svc>");
  }
  return out;
}

interface RowInput {
  repo: string;
  name: string;
  group: RepoRow["group"];
  fork?: ServiceDef;
  fact?: RepoFact;
  alerts: RepoAlerts;
  reads: OpenReads;
  alertsAt: RepoRow["alertsAt"];
  paths: Paths;
}

function buildRow(input: RowInput): RepoRow {
  const { fact, alerts, paths } = input;
  const issues: RepoRow["issues"] = { bug: [], enhancement: [], other: [], automation: [] };
  for (const issue of fact?.issues ?? []) issues[issueKind(issue)].push(issue);
  const deps = alerts.dependabot;
  const groups = [
    ...(deps ? dependencyGroups(deps, paths) : []),
    ...(alerts.code ? codeGroups(alerts.code, paths) : []),
  ];
  const changes: ChangePr[] = [];
  const dependabot: DependencyPr[] = [];
  let pipeline = 0;
  for (const pr of fact?.prs ?? []) {
    const kind = prKind(pr);
    if (kind === "pipeline") {
      pipeline++;
      continue;
    }
    if (kind === "bots") {
      const bump = parseBump(pr.title);
      const dir = bump?.dir ?? "";
      const probe = `${dir ? `${dir}/` : ""}manifest`;
      const matched = bump
        ? groups.filter(
            (g) =>
              g.source === "dependabot" &&
              dirOf(g.where) === dir &&
              g.name.toLowerCase() === bump.package.toLowerCase(),
          )
        : [];
      for (const g of matched) g.pr = pr.number;
      dependabot.push({
        pr,
        ...(bump ? { package: bump.package, from: bump.from, to: bump.to } : {}),
        dir,
        owner: ownerOf(probe, paths),
        reach: reachOf(probe),
        state: prState(pr),
        closes: matched.reduce((n, g) => n + g.count, 0),
      });
      continue;
    }
    const cc = conventional(pr.title);
    changes.push({
      pr,
      type: cc.type,
      kind: changeKind(cc.type),
      breaking: cc.breaking,
      subject: cc.subject,
      state: prState(pr),
      outsider: outsider(pr),
      elsewhere: [],
    });
  }
  groups.sort(groupRank);
  return {
    repo: input.repo,
    name: input.name,
    group: input.group,
    url: fact?.url ?? `https://github.com/${input.repo}`,
    changes,
    dependabot,
    pipeline,
    issues,
    alerts: groups,
    ...(deps
      ? {
          vulnerabilities: tally(groups, (g) => g.source === "dependabot" && g.reach === "shipped"),
        }
      : {}),
    ...(alerts.code
      ? { codeScanning: tally(groups, (g) => g.source === "code" && g.reach === "shipped") }
      : {}),
    unreadPrs: Math.max(0, (fact?.openPrs ?? 0) - (fact?.prs.length ?? 0)),
    unreadIssues: Math.max(0, (fact?.openIssues ?? 0) - (fact?.issues.length ?? 0)),
    reads: input.reads,
    alertsAt: input.alertsAt,
  };
}

function link(rows: readonly RepoRow[], forks: ReadonlyMap<string, ServiceDef>): void {
  const shapes = new Map<string, string[]>();
  for (const r of rows) {
    for (const c of r.changes) {
      const shape = titleShape(c.pr.title, forks.get(r.repo));
      shapes.set(shape, [...(shapes.get(shape) ?? []), r.name]);
    }
  }
  for (const r of rows) {
    for (const c of r.changes) {
      const shape = titleShape(c.pr.title, forks.get(r.repo));
      c.elsewhere = (shapes.get(shape) ?? []).filter((n) => n !== r.name);
    }
  }
  const ours = new Map<string, Set<string>>();
  const keyOf = (g: AlertGroup) =>
    g.source === "dependabot" ? `dep:${g.name.toLowerCase()}` : `code:${g.tool}:${g.name}`;
  for (const r of rows) {
    for (const g of r.alerts) {
      if (g.owner === "upstream") continue;
      const set = ours.get(keyOf(g)) ?? new Set<string>();
      set.add(r.name);
      ours.set(keyOf(g), set);
    }
  }
  for (const r of rows) {
    for (const g of r.alerts) {
      if (g.owner === "upstream") continue;
      g.elsewhere = [...(ours.get(keyOf(g)) ?? [])].filter((n) => n !== r.name);
    }
  }
}

export function forkPaths(f: ServiceDef, filters?: RadarFacts["filters"], synced?: SyncedPaths): Paths {
  const text = filters?.[f.id]?.text;
  const owned = text
    ? forkOwned(parseFilter(text))
    : [`provider/${f.prefix ?? f.id}-azure`, `testing/${f.prefix ?? f.id}-test-azure`];
  return { owned, ...(synced ? { synced } : {}), program: false };
}

// Every open PR, issue and alert per repository, sorted by who can fix it.
export function buildRepos(input: {
  repos: Record<string, RepoFact>;
  facts: Pick<Facts, "github" | "security" | "securitySources" | "sweep">;
  now: Date;
  filters?: RadarFacts["filters"];
  synced?: SyncedPaths;
  reads?: SweepReads | undefined;
}, context: CoreContext): ReposModel {
  const FORKS = context.fleet.forks;
  const lists = (repo: string): Pick<RowInput, "alerts" | "reads" | "alertsAt"> => {
    const alerts = alertLists(repo, input.facts, input.now, input.reads);
    const [dependabot, code] = [listAt(alerts.dependabot), listAt(alerts.code)];
    const open = (list: "pulls" | "issues") => openListRead(repo, list, input.facts, input.now).kind;
    return {
      alerts: openAlerts(alerts),
      alertsAt: { ...(dependabot ? { dependabot } : {}), ...(code ? { code } : {}) },
      reads: { dependabot: alerts.dependabot.read, code: alerts.code.read, pulls: open("pulls"), issues: open("issues") },
    };
  };
  const program = (repo: string, name: string): RepoRow =>
    buildRow({
      repo,
      name,
      group: "program",
      fact: input.repos[repo],
      ...lists(repo),
      paths: { owned: [], program: true },
    });
  const forkMap = new Map(FORKS.map((f) => [f.repo, f] as const));
  const rows = [
    program(TEMPLATE_REPO, TEMPLATE_REPO.split("/")[1] as string),
    program(context.stackRepo, context.stackRepo.split("/")[1] as string),
    ...FORKS.map((f) =>
      buildRow({
        repo: f.repo,
        name: f.id,
        group: "fork",
        fork: f,
        fact: input.repos[f.repo],
        ...lists(f.repo),
        paths: forkPaths(f, input.filters, input.synced),
      }),
    ),
  ];
  link(rows, forkMap);
  return { rows };
}
