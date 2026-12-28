// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { AttentionTier } from "../attention.js";
import type { FocusItem } from "../brief/index.js";
import { countText, groupName, READ_WORDS } from "../brief/repos.js";
import type { ReadRecord } from "../evidence/index.js";
import { groupUrl } from "../inspect/repo.js";
import type { Model } from "../model/index.js";
import { type AlertGroup, groupRank, type RepoRow, SEVERITY_ORDER } from "../model/repos.js";
import { plural } from "../util.js";
import { NOT_READ, plainText, type ReadingCampaign, type ReadingTile } from "./index.js";

export interface SecurityReadingItem extends FocusItem {
  attention: AttentionTier;
  owned: boolean;
  due?: { at: string; before: string } | undefined;
}

export interface SecurityPlaceInput {
  model: Model;
  items: readonly Omit<SecurityReadingItem, "more">[];
  campaigns: readonly ReadingCampaign[];
  reads: readonly ReadRecord[];
}

interface Finding {
  repo: RepoRow;
  alert: AlertGroup;
}

const SCANNERS: readonly AlertGroup["source"][] = Object.freeze(["code", "dependabot"]);
const listWords = (read: keyof typeof READ_WORDS) => (read === "unread" ? NOT_READ : READ_WORDS[read]);

function spiOwned(alert: AlertGroup): boolean {
  return alert.owner !== "upstream";
}

export function serviceSecurityItem(
  service: string,
  repo: RepoRow | undefined,
): SecurityReadingItem {
  const missed = SCANNERS.filter((source) => repo?.reads[source] !== "complete");
  const unread = missed.length === SCANNERS.length;
  const ours = (repo?.alerts ?? []).filter(spiOwned);
  const counts = new Map<string, { source: AlertGroup["source"]; n: number }>();
  for (const { source, tool, count } of ours) {
    const kind = source === "code" ? (tool || "code-scanning") : "dependency";
    counts.set(kind, { source, n: (counts.get(kind)?.n ?? 0) + count });
  }
  const title =
    unread && counts.size === 0
      ? `Security ${NOT_READ}`
      : counts.size === 0
        ? "No SPI-owned security findings in the lists read"
        : [...counts].map(([kind, { source, n }]) =>
            `${missed.includes(source) ? "At least " : ""}${plural(n, `SPI-owned ${kind} finding`)}`).join(" · ");
  const upstream = (repo?.alerts ?? [])
    .filter((alert) => !spiOwned(alert))
    .reduce((sum, alert) => sum + alert.count, 0);
  const high = (repo?.vulnerabilities?.ours ?? 0) + (repo?.codeScanning?.ours ?? 0);
  // A count is exact only from two whole lists, and none is said only of them.
  const atLeast = (n: number, text: string) => !missed.length ? text : n > 0 ? `at least ${text}` : undefined;
  const sub =
    unread && !repo?.alerts.length
      ? "Code scanning and dependency alerts"
      : [
          atLeast(high, `${high} high or critical in SPI-owned shipped code`),
          atLeast(upstream, plural(upstream, "upstream-origin finding")),
          ...missed.map((source) => {
            const read = repo?.reads[source] ?? "unread";
            return read === "complete" ? undefined
              : `${source === "code" ? "Code scanning" : "Dependency alerts"} ${listWords(read)}`;
          }),
        ]
          .filter(Boolean)
          .join(" · ");
  return {
    origin: "system",
    id: `repo:${service}`,
    ids: repo ? ours.map((alert) => alertId({ repo, alert })) : [],
    rung: 2,
    cls: "SECURITY",
    scope: service,
    title,
    sub,
    cause: `${title}.`,
    effect: "",
    next: "",
    verb: "",
    evidence: repo
      ? ours.map((alert) => ({ label: groupName(alert), url: groupUrl(repo, alert) }))
      : [],
    attention: "ambient",
    owned: false,
  };
}

const attentionRank: Readonly<Record<AttentionTier, number>> = Object.freeze({
  interrupt: 0,
  surface: 1,
  ambient: 2,
  background: 3,
});

type Urgency = Pick<SecurityReadingItem, "attention" | "due">;

function urgency(a: Urgency, b: Urgency): number {
  return (
    attentionRank[a.attention] - attentionRank[b.attention] ||
    (a.due ? Date.parse(a.due.at) : Infinity) - (b.due ? Date.parse(b.due.at) : Infinity)
  );
}

function alertId({ repo, alert }: Finding): string {
  return `alert:${repo.repo}:${alert.id}`;
}

function keyOf(alert: AlertGroup): string {
  return alert.source === "code"
    ? `code:${alert.tool}:${alert.rule}`
    : `dep:${alert.name.toLowerCase()}`;
}

interface Member extends Urgency {
  id: string;
  ids: string[];
}

/** One rule or package's ids on Today: its alerts, its campaign and the Briefing items it projects. */
function ruleMember(
  findings: readonly Finding[],
  items: SecurityPlaceInput["items"],
  campaigns: readonly ReadingCampaign[],
): { member: Member; rank: AlertGroup } {
  const sorted = [...findings].sort((a, b) => groupRank(a.alert, b.alert));
  const first = sorted[0];
  if (!first) throw new Error("A security rule needs at least one finding");
  const { alert } = first;
  const count = findings.reduce((sum, finding) => sum + finding.alert.count, 0);
  const campaign = campaigns.find(
    (c) =>
      c.kind === "security" &&
      alert.source === "code" &&
      c.fact === `${alert.tool}: ${alert.rule}`,
  );
  const ids = findings.map(alertId);
  const queueIds = new Set(
    findings.map(({ alert: g }) => `security:${g.source}:${g.name.toLowerCase()}`),
  );
  const projected = items
    .filter(
      (item) =>
        item.cls === "SECURITY" &&
        (queueIds.has(item.id) || ids.includes(item.id) || item.ids.some((id) => ids.includes(id))),
    )
    .sort(urgency);
  const source = projected[0];
  const severity = SEVERITY_ORDER.find((level) =>
    findings.some(({ alert: g }) => g.severity === level),
  );
  return {
    rank: { ...alert, count, ...(severity ? { severity } : {}) },
    member: {
      id: campaign?.id ?? alertId(first),
      ids: [...new Set([...ids, ...projected.flatMap((item) => item.ids)])],
      attention: source?.attention ?? "ambient",
      ...(source?.due ? { due: source.due } : {}),
    },
  };
}

function groupOf(member: Member): string {
  if (member.attention === "interrupt") return "Needs you now";
  if (member.due) return `Before ${member.due.before}`;
  return member.attention === "surface" ? "Needs attention" : "In the background";
}

function qualifierOf(reads: readonly ReadRecord[]): string | undefined {
  const failed = reads.filter((read) => read.failure !== undefined).length;
  const incomplete = reads.filter((read) => read.completeness.kind === "cut").length;
  const parts = [
    failed > 0 ? `${plural(failed, "security read")} failed` : undefined,
    incomplete > 0
      ? `${plural(incomplete, "security read")} ${incomplete === 1 ? "was" : "were"} incomplete`
      : undefined,
  ].filter(Boolean);
  return parts.length > 0 ? `${parts.join(" and ")}, so findings could be missing.` : undefined;
}

export interface SecurityPlace {
  headline: string;
  qualifier?: string;
  tiles: [ReadingTile];
  /** Today's Security row holds these Briefing and alert ids, grouped by urgency as before. */
  itemIds: string[];
}

/** What Today's Security place row reads; the Security page itself draws the pane. */
export function securityPlace(input: SecurityPlaceInput): SecurityPlace {
  const rows = input.model.repositories.rows;
  const lists = rows.flatMap(({ reads }) => SCANNERS.map((source) => reads[source]));
  const unread = lists.filter((read) => read !== "complete").length;
  const missing = (["unread", "retained", "capped", "hidden"] as const).map((state) => {
    const n = lists.filter((read) => read === state).length;
    return n > 0 ? ` · ${plural(n, "list")} ${listWords(state)}` : "";
  }).join("");
  const high = rows.reduce(
    (sum, row) => sum + (row.vulnerabilities?.ours ?? 0) + (row.codeScanning?.ours ?? 0),
    0,
  );
  const ours = rows
    .flatMap((repo) => repo.alerts.map((alert) => ({ repo, alert })))
    .filter(({ alert }) => spiOwned(alert));
  const total = ours.reduce((sum, { alert }) => sum + alert.count, 0);
  const nothing = unread === lists.length && total === 0;
  const atLeast = unread > 0 ? "At least " : "";
  const rules = new Map<string, Finding[]>();
  for (const finding of ours) {
    const key = keyOf(finding.alert);
    rules.set(key, [...(rules.get(key) ?? []), finding]);
  }
  const ranked = [...rules.values()]
    .map((members) => ruleMember(members, input.items, input.campaigns))
    .sort((a, b) => urgency(a.member, b.member) || groupRank(a.rank, b.rank));
  const groups = new Map<string, Member[]>();
  for (const { member } of ranked)
    groups.set(groupOf(member), [...(groups.get(groupOf(member)) ?? []), member]);
  const seen = new Set<string>();
  const members = [...groups.values()].flat().filter(({ id }) => !seen.has(id) && seen.add(id));
  const qualifier = qualifierOf(input.reads);
  return {
    headline: plainText(
      nothing
        ? `Security ${NOT_READ}.`
        : high > 0
          ? `${atLeast}${plural(high, "high or critical finding")} ${high === 1 ? "needs" : "need"} SPI fixes.`
          : total > 0
            ? `${atLeast}${plural(total, "SPI-owned finding")} ${total === 1 ? "remains" : "remain"}${unread > 0 ? "" : " across the lists read"}.`
            : "No SPI-owned findings in the lists read.",
    ),
    ...(qualifier ? { qualifier: plainText(qualifier) } : {}),
    tiles: [
      {
        label: "High",
        value: nothing ? NOT_READ : countText(high, unread > 0 ? "capped" : "complete"),
        counts: plainText(`high or critical in SPI-owned shipped code${missing}`),
      },
    ],
    itemIds: [...new Set(members.flatMap(({ id, ids }) => [id, ...ids]))],
  };
}
