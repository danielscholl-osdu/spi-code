// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { IssueFact, Severity } from "../facts.js";
import type { Model } from "../model/index.js";
import type {
  AlertGroup,
  ChangePr,
  DependencyPr,
  Owner,
  PrState,
  RepoRow,
  Tally,
} from "../model/repos.js";
import { fixRange, patchedText } from "../model/repos.js";
import { mayBeNone, type OpenList, type OpenRead } from "../model/read-freshness.js";
import { needsHuman } from "../model/work.js";
import { age, firstAndMore, fitHeadline, plural } from "../util.js";
import type { BriefFact, Tone } from "./index.js";

export const REPO_PREFIX = "repo:";
const SECTION_MAX = 3;

export interface RepoCell {
  text: string;
  tone: Tone;
  // The second figure of a pair, drawn after text; faded when it is upstream's.
  rest?: string;
  fade?: boolean;
}

export interface RepoLine {
  tag: string;
  tone: Tone;
  text: string;
  sub: string;
  // Upstream owns the fix, so the line is for information only.
  upstream?: boolean;
}

export interface RepoSection {
  title: string;
  count: string;
  // The informational share of the count, drawn faded after it.
  rest?: string;
  lines: RepoLine[];
  // Bumps sit a step below the work; alerts drain slowly, so they sit lowest.
  weight?: "minor" | "quiet";
}

export interface RepoEntry {
  id: string;
  name: string;
  repo: string;
  group: RepoRow["group"];
  cells: {
    changes: RepoCell;
    dependabot: RepoCell;
    issues: RepoCell;
    vulnerabilities: RepoCell;
    codeScanning: RepoCell;
  };
  title: string;
  tone: Tone;
  sub: string;
  sections: RepoSection[];
  note?: string;
}

export interface Repositories {
  headline: string;
  facts: BriefFact[];
  template?: BriefFact;
  rows: RepoEntry[];
  // The row the tab opens on.
  first?: string;
}

const OWNER_WORD: Readonly<Record<Owner, string>> = Object.freeze({
  spi: "SPI",
  template: "Template",
  upstream: "Upstream",
});
const SEVERITY_WORD: Readonly<Record<Severity, string>> = Object.freeze({
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
});
const SEVERITY_TONE: Readonly<Record<Severity, Tone>> = Object.freeze({
  critical: "bad",
  high: "bad",
  medium: "warn",
  low: "neutral",
});
const STATE_TONE: Readonly<Record<PrState, Tone>> = Object.freeze({
  draft: "neutral",
  conflicts: "bad",
  red: "bad",
  "changes requested": "warn",
  "needs review": "warn",
  behind: "neutral",
  running: "neutral",
  ready: "ok",
});

// How a count of PRs reads in one state.
const STATE_PHRASE: Readonly<Record<PrState, string>> = Object.freeze({
  draft: "drafts",
  conflicts: "with conflicts",
  red: "with red checks",
  "changes requested": "with changes requested",
  "needs review": "waiting on review",
  behind: "behind main",
  running: "running checks",
  ready: "ready",
});

function list(items: readonly string[], max = 3): string {
  if (items.length <= max) {
    return items.length < 2
      ? (items[0] ?? "")
      : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
  }
  return `${items.slice(0, max).join(", ")} and ${items.length - max} more`;
}

function cap(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// A Maven coordinate reads by its artifact.
export function shortPackage(name: string): string {
  return name.includes(":") ? (name.split(":").pop() ?? name) : name;
}

function severe(g: AlertGroup): boolean {
  return g.severity === "critical" || g.severity === "high";
}

function ours(g: AlertGroup): boolean {
  return g.owner !== "upstream";
}

function severeCount(g: AlertGroup): number {
  return (g.counts.critical ?? 0) + (g.counts.high ?? 0);
}

// Dependabot alerts are vulnerabilities in a library; code scanning flags the source itself.
export const KIND_LABEL: Readonly<Record<AlertGroup["source"], string>> = Object.freeze({
  dependabot: "Vulnerabilities",
  code: "Code scanning",
});

function counted(g: AlertGroup, n = g.count): string {
  return g.source === "dependabot"
    ? plural(n, "vulnerability", "vulnerabilities")
    : plural(n, "alert");
}

// "Critical vulnerability in async-http-client", "High code-scanning alert: Log Injection".
export function alertTitle(g: AlertGroup): string {
  const sev = g.severity ? SEVERITY_WORD[g.severity] : "Open";
  return g.source === "dependabot"
    ? `${sev} vulnerability in ${groupName(g)}`
    : `${sev} code-scanning alert: ${g.name}`;
}

export function groupName(g: AlertGroup): string {
  return g.source === "dependabot" ? shortPackage(g.name) : g.name;
}

function whereText(g: AlertGroup): string {
  return g.where || "repository settings";
}

export function fixText(g: AlertGroup): string {
  if (g.source === "code") return `found by ${g.tool || "code scanning"}`;
  const fix = g.fix ? `fixed in ${g.fix}` : "no fix published";
  return g.pr ? `${fix} · Dependabot bump #${g.pr} open` : fix;
}

export function alertLine(g: AlertGroup): RepoLine {
  const sub = [
    OWNER_WORD[g.owner],
    g.reach === "settings" ? undefined : g.reach,
    whereText(g),
    fixText(g),
    g.elsewhere.length > 0 ? `also ours on ${list(g.elsewhere)}` : undefined,
  ].filter(Boolean);
  return {
    tag: g.severity ? SEVERITY_WORD[g.severity] : "Note",
    tone: g.severity ? SEVERITY_TONE[g.severity] : "neutral",
    text: `${groupName(g)} · ${counted(g)}`,
    sub: sub.join(" · "),
    ...(g.owner === "upstream" ? { upstream: true } : {}),
  };
}

export function changeLine(c: ChangePr, now: Date): RepoLine {
  const sub = [
    c.state,
    age(c.pr.createdAt, now) ? `opened ${age(c.pr.createdAt, now)} ago` : undefined,
    c.pr.author ? `by ${c.pr.author}` : undefined,
    c.outsider ? "outside contributor" : undefined,
    c.elsewhere.length > 0 ? `also open on ${list(c.elsewhere)}` : undefined,
  ].filter(Boolean);
  return {
    tag: `${c.type || "untyped"}${c.breaking ? "!" : ""}`,
    tone: STATE_TONE[c.state],
    text: `${c.subject} · #${c.pr.number}`,
    sub: sub.join(" · "),
  };
}

export function dependencyLine(d: DependencyPr): RepoLine {
  const text = d.package
    ? `${shortPackage(d.package)} ${d.from} to ${d.to} · #${d.pr.number}`
    : `${d.pr.title} · #${d.pr.number}`;
  const sub = [
    d.state,
    `${OWNER_WORD[d.owner]} ${d.reach}`,
    d.dir ? `/${d.dir}` : "root",
    d.closes > 0 ? `closes ${plural(d.closes, "vulnerability", "vulnerabilities")}` : undefined,
    d.owner === "upstream" ? "diverges from upstream" : undefined,
  ].filter(Boolean);
  return { tag: "deps", tone: STATE_TONE[d.state], text, sub: sub.join(" · ") };
}

function allIssues(r: RepoRow): IssueFact[] {
  return Object.values(r.issues).flat();
}

function humanIssues(r: RepoRow): IssueFact[] {
  return allIssues(r).filter(needsHuman);
}

/** A list's count as far as its read goes: ? where it cannot say none, + where it holds more than was read. */
export function countText(n: number, read: OpenRead, more = read === "capped"): string {
  if (n === 0 && read !== "complete") return "?";
  return more ? `${n}+` : String(n);
}

/** Two counts from one list; one ? where it can say none of either. */
function splitCell(n: number, rest: number, read: OpenRead, tone: Tone): RepoCell {
  if (n + rest === 0 && read !== "complete") return { text: "?", tone: "neutral" };
  return {
    text: countText(n, read), tone: n > 0 ? tone : "neutral",
    rest: ` · ${countText(rest, read)}`, fade: true,
  };
}

/** Human-required and other issues, as far as the list's read goes; its cell and its section say the same two. */
function issueCounts(r: RepoRow): { human: string; other: string } {
  const human = humanIssues(r).length;
  const text = (n: number) => countText(n, r.reads.issues, r.unreadIssues > 0);
  return { human: text(human), other: text(allIssues(r).length - human) };
}

function issueCell(r: RepoRow): RepoCell {
  if (allIssues(r).length === 0 && !mayBeNone(r.reads, "issues")) return { text: "?", tone: "neutral" };
  const { human, other } = issueCounts(r);
  return { text: human, tone: humanIssues(r).length > 0 ? "bad" : "neutral", rest: ` · ${other}`, fade: true };
}

function issueSection(r: RepoRow, lines: RepoLine[]): RepoSection | undefined {
  const { human, other } = issueCounts(r);
  const s = section("Issues", lines, lines.length, human === "0" ? other : `${human} human-required`);
  return s && human !== "0" ? { ...s, rest: ` · ${other} other` } : s;
}

function issueLine(r: RepoRow, i: IssueFact, now: Date): RepoLine {
  const human = needsHuman(i);
  return {
    tag: human
      ? "human-required"
      : r.issues.bug.includes(i)
        ? "bug"
        : r.issues.enhancement.includes(i)
          ? "enhancement"
          : "issue",
    tone: human ? "bad" : "neutral",
    text: `${i.title} · #${i.number}`,
    sub: [
      age(i.createdAt, now) ? `opened ${age(i.createdAt, now)} ago` : undefined,
      plural(i.comments, "comment"),
      r.issues.automation.includes(i) ? "from the sync engine" : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

function prCell(n: number, r: RepoRow): RepoCell {
  return { text: countText(n, r.reads.pulls, r.unreadPrs > 0), tone: "neutral" };
}

function pairCell(t: Tally | undefined, read: OpenRead, critical: boolean): RepoCell {
  if (!t) return { text: "?", tone: "neutral" };
  return splitCell(t.ours, t.upstream, read, critical ? "bad" : "warn");
}

function criticalOurs(r: RepoRow, source?: AlertGroup["source"]): AlertGroup[] {
  return r.alerts.filter(
    (g) =>
      (!source || g.source === source) &&
      ours(g) &&
      g.reach === "shipped" &&
      g.severity === "critical",
  );
}

function severeOurs(r: RepoRow): number {
  return (r.vulnerabilities?.ours ?? 0) + (r.codeScanning?.ours ?? 0);
}

function bumpNote(r: RepoRow): string | undefined {
  if (r.dependabot.length === 0) return undefined;
  const top = [...r.dependabot].sort((a, b) => b.closes - a.closes)[0];
  const closes =
    top && top.closes > 0
      ? `; #${top.pr.number} closes ${plural(top.closes, "vulnerability", "vulnerabilities")}`
      : "";
  return `${plural(r.dependabot.length, "Dependabot bump")} open${closes}.`;
}

function lead(r: RepoRow, now: Date): { title: string; sub: string; tone: Tone } {
  const bumps = bumpNote(r);
  const human = humanIssues(r);
  if (human.length > 0) {
    const oldest = human.reduce((a, i) => (i.createdAt < a.createdAt ? i : a));
    const since = age(oldest.createdAt, now);
    return {
      title: `${plural(human.length, "issue")} ${human.length === 1 ? "needs" : "need"} a person`,
      sub: `#${oldest.number} ${oldest.title}${since ? `, open ${since}` : ""}.`,
      tone: "bad",
    };
  }
  const stuck = r.changes.filter((c) => c.state === "conflicts" || c.state === "red");
  if (stuck.length > 0) {
    return {
      title: `${plural(stuck.length, "pull request")} ${stuck.length === 1 ? "has" : "have"} ${stuck[0]?.state === "red" ? "red checks" : "conflicts"}`,
      sub: [`${stuck.map((c) => `#${c.pr.number} ${c.subject}`).join("; ")}.`, bumps]
        .filter(Boolean)
        .join(" "),
      tone: "warn",
    };
  }
  const waiting = r.changes.filter((c) => c.state === "needs review" || c.state === "ready");
  if (waiting.length > 0) {
    const oldest = waiting.reduce((a, c) => (c.pr.createdAt < a.pr.createdAt ? c : a));
    const since = age(oldest.pr.createdAt, now);
    return {
      title: `${plural(waiting.length, "pull request")} waiting on review`,
      sub: [
        `Oldest is #${oldest.pr.number} ${oldest.subject}${since ? `, open ${since}` : ""}.`,
        bumps,
      ]
        .filter(Boolean)
        .join(" "),
      tone: "neutral",
    };
  }
  if (r.dependabot.length > 0) {
    const top = [...r.dependabot].sort((a, b) => b.closes - a.closes)[0] as DependencyPr;
    const what = top.package
      ? `bumps ${shortPackage(top.package)} ${top.from} to ${top.to}`
      : top.pr.title;
    const closes =
      top.closes > 0 ? ` and closes ${plural(top.closes, "vulnerability", "vulnerabilities")}` : "";
    return {
      title: `${plural(r.dependabot.length, "Dependabot bump")} open`,
      sub: `#${top.pr.number} ${what}${closes}; ${top.state}.`,
      tone: "neutral",
    };
  }
  const top =
    r.alerts.find((g) => ours(g) && g.reach === "shipped" && severe(g)) ??
    r.alerts.find((g) => ours(g) && g.reach === "settings" && severe(g));
  if (top) {
    const owner = top.owner === "template" ? "template-owned" : "SPI-owned";
    const at =
      top.reach === "settings"
        ? `${owner} repository settings`
        : `${owner} shipped code at ${whereText(top)}`;
    return {
      title: alertTitle(top),
      sub: [
        `${cap(counted(top))} in ${at}, ${top.source === "code" ? fixText(top) : top.fix ? `fixed in ${top.fix}` : "no fix published"}.`,
        top.elsewhere.length > 0 ? `Also ours on ${list(top.elsewhere)}.` : undefined,
        ...missedLines(r, SCANNERS),
      ]
        .filter(Boolean)
        .join(" "),
      tone: SEVERITY_TONE[top.severity as Severity],
    };
  }
  const inherited = r.alerts.find(
    (g) => g.owner === "upstream" && g.reach === "shipped" && severe(g),
  );
  if (inherited) {
    return {
      title: `${alertTitle(inherited)}, from upstream`,
      sub: [
        `${cap(counted(inherited))} at ${whereText(inherited)}${inherited.fix ? `, fixed in ${inherited.fix}` : ""}. The fix arrives with Sync Upstream.`,
        ...missedLines(r, SCANNERS),
      ].join(" "),
      tone: "neutral",
    };
  }
  const missed = LISTS.filter((l) => !mayBeNone(r.reads, l));
  if (missed.length > 0) {
    const reads = missed.map((l) => READ_WORDS[r.reads[l] as Missed]);
    return {
      title: `${cap(list(missed.map((l) => LIST_NAMES[l]), LISTS.length))} ${reads.every((w) => w === reads[0]) ? reads[0] : "not read"}`,
      sub: [...missedLines(r), noneText(r)]
        .filter(Boolean)
        .join(" "),
      tone: "neutral",
    };
  }
  return { title: "Nothing open that is ours to fix", sub: noneText(r) ?? "", tone: "ok" };
}

type Missed = Exclude<OpenRead, "complete">;
const LISTS: readonly OpenList[] = Object.freeze(["dependabot", "code", "pulls", "issues"]);
const LIST_NAMES: Readonly<Record<OpenList, string>> = Object.freeze({
  dependabot: "vulnerabilities",
  code: "code scanning",
  pulls: "pull requests",
  issues: "issues",
});
export const READ_WORDS: Readonly<Record<Missed, string>> = Object.freeze({
  hidden: "not readable",
  unread: "not read",
  retained: "not read this sweep",
  capped: "not read whole",
});

const SCANNERS: readonly OpenList[] = Object.freeze(["dependabot", "code"]);

/** One sentence for each of these lists that was not read whole. */
function missedLines(r: RepoRow, lists = LISTS): string[] {
  return lists.flatMap((l) => r.reads[l] === "complete" ? []
    : [`${cap(LIST_NAMES[l])} ${l === "code" ? "was" : "were"} ${READ_WORDS[r.reads[l]]}.`]);
}

/** What the lists read whole prove absent, and nothing of the others. */
function noneText(r: RepoRow): string | undefined {
  const alerts = noAlerts((source) => mayBeNone(r.reads, source));
  const pulls = mayBeNone(r.reads, "pulls") ? "no pull request waiting" : undefined;
  if (alerts && pulls) return `${alerts}, and ${pulls}.`;
  const only = alerts ?? pulls;
  return only && `${cap(only)}.`;
}

function noAlerts(read: (source: AlertGroup["source"]) => boolean): string | undefined {
  const kinds = [
    ...(read("dependabot") ? ["vulnerability"] : []),
    ...(read("code") ? ["code-scanning alert"] : []),
  ];
  return kinds.length > 0 ? `No critical or high ${kinds.join(" or ")} in SPI-owned shipped code` : undefined;
}

function section(
  title: string,
  lines: RepoLine[],
  total: number,
  count = String(total),
): RepoSection | undefined {
  if (total === 0) return undefined;
  return { title, count, lines: lines.slice(0, SECTION_MAX) };
}

// Ours first, then what ships from upstream; test findings stay in the inspector.
function alertSection(r: RepoRow, source: AlertGroup["source"]): RepoSection | undefined {
  const mine = r.alerts.filter((g) => g.source === source && ours(g) && g.reach !== "tests");
  const inherited = r.alerts.filter(
    (g) => g.source === source && g.owner === "upstream" && g.reach === "shipped",
  );
  const shown = [...mine, ...inherited];
  const count = (n: number) => countText(n, r.reads[source]);
  const s = section(KIND_LABEL[source], shown.map(alertLine), shown.length, `${count(mine.length)} ours`);
  return s ? { ...s, rest: ` · ${count(inherited.length)} upstream`, weight: "quiet" } : undefined;
}

const REACH_RANK: Readonly<Record<DependencyPr["reach"], number>> = Object.freeze({ shipped: 0, settings: 0, tooling: 1, tests: 2 });

function minor(s: RepoSection | undefined): RepoSection | undefined {
  return s ? { ...s, weight: "minor" } : undefined;
}

function entryOf(r: RepoRow, now: Date): RepoEntry {
  const vulns = alertSection(r, "dependabot");
  const code = alertSection(r, "code");
  const shown = (vulns?.lines.length ?? 0) + (code?.lines.length ?? 0);
  const hidden = r.alerts.length - shown;
  const testGroups = r.alerts.filter((g) => g.reach === "tests").length;
  const human = humanIssues(r);
  const issues = [
    ...human,
    ...[...r.issues.bug, ...r.issues.enhancement, ...r.issues.other].filter((i) => !needsHuman(i)),
  ];
  const automation = r.issues.automation.filter((i) => !needsHuman(i)).length;
  const sections = [
    issueSection(r, issues.map((i) => issueLine(r, i, now))),
    section(
      "Pull Requests",
      r.changes.map((c) => changeLine(c, now)),
      r.changes.length,
    ),
    minor(
      section(
        "Dependabot Bumps",
        [...r.dependabot]
          .sort((a, b) => b.closes - a.closes || REACH_RANK[a.reach] - REACH_RANK[b.reach])
          .map(dependencyLine),
        r.dependabot.length,
      ),
    ),
    vulns,
    code,
  ].filter((s): s is RepoSection => s !== undefined);
  const notes = [
    hidden > 0
      ? `${plural(hidden, "more alert group")}${testGroups > 0 ? `, ${testGroups} in tests` : ""}`
      : undefined,
    automation > 0 ? `${plural(automation, "sync engine issue")}, already on Today` : undefined,
    r.pipeline > 0 ? `${plural(r.pipeline, "pipeline PR")}, on Flow` : undefined,
  ].filter(Boolean);
  const head = lead(r, now);
  return {
    id: `${REPO_PREFIX}${r.name}`,
    name: r.name,
    repo: r.repo,
    group: r.group,
    cells: {
      changes: prCell(r.changes.length, r),
      dependabot: prCell(r.dependabot.length, r),
      issues: issueCell(r),
      vulnerabilities: pairCell(r.vulnerabilities, r.reads.dependabot, criticalOurs(r, "dependabot").length > 0),
      codeScanning: pairCell(r.codeScanning, r.reads.code, criticalOurs(r, "code").length > 0),
    },
    title: head.title,
    tone: head.tone,
    sub: head.sub,
    sections,
    ...(notes.length > 0
      ? { note: `Not shown here: ${notes.join("; ")}. The inspector lists every item.` }
      : {}),
  };
}

function byType(changes: readonly ChangePr[]): string {
  const counts = new Map<string, number>();
  for (const c of changes)
    counts.set(c.type || "untyped", (counts.get(c.type || "untyped") ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([t, n]) => `${n} ${t}`)
    .join(" · ");
}

// Critical and high alerts of one kind in SPI-owned shipped code, with what ships from upstream.
function alertFact(rows: readonly RepoRow[], source: AlertGroup["source"]): BriefFact {
  const tally = (r: RepoRow) => (source === "dependabot" ? r.vulnerabilities : r.codeScanning);
  const read = rows.filter((r) => tally(r));
  const label = `${KIND_LABEL[source]} · ours`;
  if (read.length === 0) return { label, figure: "?", sub: "not read yet", tone: "neutral" };
  const groups = rows.flatMap((r) =>
    r.alerts.filter((g) => g.source === source && ours(g) && g.reach === "shipped" && severe(g)),
  );
  const count = groups.reduce((n, g) => n + severeCount(g), 0);
  const upstream = read.reduce((n, r) => n + (tally(r)?.upstream ?? 0), 0);
  const names = new Set(groups.map((g) => g.name.toLowerCase())).size;
  const what = source === "dependabot" ? plural(names, "package") : plural(names, "rule");
  const unread = rows.filter((r) => !mayBeNone(r.reads, source)).length;
  const none = count === 0 && unread === 0;
  return {
    label,
    figure: count > 0 || none ? String(count) : "?",
    sub: [
      count > 0
        ? `critical or high in shipped code · ${what}`
        : none
          ? "no critical or high in shipped code"
          : undefined,
      upstream > 0 || unread === 0 ? `${upstream} more from upstream` : undefined,
      unread > 0 ? `${unread} unread` : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
    tone: groups.some((g) => g.severity === "critical") ? "bad" : count > 0 ? "warn" : none ? "ok" : "neutral",
  };
}

function factsOf(rows: readonly RepoRow[]): BriefFact[] {
  const changes = rows.flatMap((r) => r.changes);
  const blocked = changes.filter((c) => c.state === "conflicts" || c.state === "red").length;
  const deps = rows.flatMap((r) => r.dependabot);
  const depStates = new Map<PrState, number>();
  for (const d of deps) depStates.set(d.state, (depStates.get(d.state) ?? 0) + 1);
  const closing = deps.filter((d) => d.closes > 0).length;
  const issues = rows.flatMap((r) => [...r.issues.bug, ...r.issues.enhancement, ...r.issues.other]);
  const bugs = rows.reduce((n, r) => n + r.issues.bug.length, 0);
  const enh = rows.reduce((n, r) => n + r.issues.enhancement.length, 0);
  const automation = rows.reduce((n, r) => n + r.issues.automation.length, 0);
  const human = rows.reduce((n, r) => n + humanIssues(r).length, 0);
  const rest = (n: number, l: OpenList) => {
    const unread = rows.filter((r) => !mayBeNone(r.reads, l)).length;
    return unread > 0 ? `${unread} unread` : n > 0 ? `${n} other` : "none open";
  };
  const figure = (n: number, l: OpenList) =>
    n > 0 || rows.every((r) => mayBeNone(r.reads, l)) ? String(n) : "?";
  return [
    {
      label: "Issues",
      figure: figure(issues.length + automation, "issues"),
      sub:
        [
          human > 0 ? `${human} human-required` : undefined,
          bugs > 0 ? plural(bugs, "bug") : undefined,
          enh > 0 ? plural(enh, "enhancement") : undefined,
          automation > 0 ? `${automation} from the sync engine` : undefined,
        ]
          .filter(Boolean)
          .join(" · ") || rest(issues.length + automation, "issues"),
      tone: human > 0 ? "bad" : "neutral",
    },
    {
      label: "Pull Requests",
      figure: figure(changes.length, "pulls"),
      sub:
        [byType(changes), blocked > 0 ? `${blocked} with conflicts or red checks` : undefined]
          .filter(Boolean)
          .join(" · ") || rest(changes.length, "pulls"),
      tone: blocked > 0 ? "warn" : "neutral",
    },
    {
      label: "Dependabot Bumps",
      figure: figure(deps.length, "pulls"),
      sub:
        [
          ...[...depStates.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 2)
            .map(([s, n]) => `${n} ${STATE_PHRASE[s]}`),
          closing > 0 ? `${closing} close vulnerabilities` : undefined,
        ]
          .filter(Boolean)
          .join(" · ") || rest(deps.length, "pulls"),
      tone: "neutral",
    },
    alertFact(rows, "dependabot"),
    alertFact(rows, "code"),
  ];
}

function headlineOf(rows: readonly RepoRow[]): string {
  const read = rows.filter((r) => r.vulnerabilities || r.codeScanning);
  if (read.length === 0) return "Security alerts have not been read yet.";
  const critical = new Map<string, { g: AlertGroup; repos: string[]; fixes: (string | undefined)[] }>();
  for (const r of rows) {
    for (const g of criticalOurs(r)) {
      const key = `${g.source}:${g.name.toLowerCase()}`;
      const at = critical.get(key) ?? { g, repos: [], fixes: [] };
      at.repos.push(r.name);
      at.fixes.push(g.fix);
      critical.set(key, at);
    }
  }
  const first = [...critical.values()][0];
  if (first) {
    const fixes = fixRange(first.fixes);
    const fix =
      first.g.source === "code" ? "" : fixes ? `; ${patchedText(fixes)}` : "; no fix is published";
    const more = critical.size > 1 ? ` ${critical.size - 1} more critical in SPI code.` : "";
    const title = alertTitle(first.g);
    const on = firstAndMore(first.repos);
    const kind = first.g.source === "dependabot" ? "vulnerability" : "code-scanning alert";
    return fitHeadline([
      `${title}, in SPI code on ${list(first.repos)}${fix}.${more}`,
      `${title}, in SPI code on ${on}${fix}.${more}`,
      `${title} on ${on}${fix}.`,
      `${title} on ${on}.`,
      `Critical ${kind} in SPI code on ${on}.`,
    ]);
  }
  const vulns = rows.reduce((n, r) => n + (r.vulnerabilities?.ours ?? 0), 0);
  const code = rows.reduce((n, r) => n + (r.codeScanning?.ours ?? 0), 0);
  if (vulns + code === 0) {
    const sources = ["dependabot", "code"] as const;
    const whole = (source: AlertGroup["source"]) => rows.every((r) => mayBeNone(r.reads, source));
    const none = noAlerts(whole);
    const missed = sources.filter((source) => !whole(source)).map((source) => {
      const repos = rows.filter((r) => !mayBeNone(r.reads, source)).map((r) => r.name);
      return `${KIND_LABEL[source]} not read on ${firstAndMore(repos)}.`;
    });
    return fitHeadline([
      [...missed, ...(none ? [`${none}.`] : [])].join(" "),
      missed.join(" "),
      "Security alerts were not read everywhere.",
    ]);
  }
  return `In SPI-owned shipped code: ${[
    vulns > 0 ? `${plural(vulns, "high vulnerability", "high vulnerabilities")}` : undefined,
    code > 0 ? `${plural(code, "high code-scanning alert")}` : undefined,
  ]
    .filter(Boolean)
    .join(" and ")}.`;
}

// Rows that hold something ours open first; otherwise the first row.
function firstOf(entries: readonly RepoEntry[], rows: readonly RepoRow[]): string | undefined {
  const pick =
    rows.find((r) => criticalOurs(r).length > 0) ??
    rows.find((r) => (r.vulnerabilities?.ours ?? 0) > 0) ??
    rows.find((r) => severeOurs(r) > 0) ??
    rows.find((r) => r.changes.some((c) => c.state === "conflicts" || c.state === "red")) ??
    rows[0];
  return entries.find((e) => e.name === pick?.name)?.id;
}

export function repositoriesOf(model: Model, now: Date): Repositories {
  const rows = model.repositories.rows;
  const entries = rows.map((r) => entryOf(r, now));
  const first = firstOf(entries, rows);
  return {
    headline: headlineOf(rows),
    facts: factsOf(rows),
    rows: entries,
    ...(first ? { first } : {}),
  };
}
