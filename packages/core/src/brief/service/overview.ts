// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PrFact } from "../../facts.js";
import { failedChecks, prVerdict } from "../../model/checks.js";
import type { ItemKind, QueueItem } from "../../model/queue.js";
import { failedJobs, SUMMARY_JOB } from "../../model/rerun-rule.js";
import { plainText } from "../../readings/index.js";
import { names, plural, short } from "../../util.js";
import type { Link } from "../index.js";
import { todayLineFailing } from "../lines.js";
import { causeBeside } from "../service-home.js";
import { attemptUrl } from "./runs.js";
import type { ServicePart, ServiceRow, ServiceSection } from "@spi-code/contracts";
import type { ViewInput } from "./index.js";
import type { ForkMember } from "./members.js";

type Part = Pick<ServiceRow, "part" | "icon" | "tabs">;
export const UPSTREAM = Object.freeze<Part>({ part: "Upstream sync", icon: "upstream", tabs: ["upstream"] });
export const FAILED_SYNC = Object.freeze<Part>({ ...UPSTREAM, tabs: ["runs", "upstream"] });
export const CASCADE = Object.freeze<Part>({ part: "Integration", icon: "merge", tabs: ["runs"] });
export const LANE = Object.freeze<Part>({ part: "Environment lane", icon: "server" });
export const TEMPLATE = Object.freeze<Part>({ part: "Template sync", icon: "layers" });
export const MAIN = Object.freeze<Part>({ part: "Main", icon: "branch", tabs: ["runs"] });
const PARTS: Partial<Record<ItemKind, Part>> = Object.freeze({
  halt: FAILED_SYNC, "sync-run": FAILED_SYNC, radar: UPSTREAM,
  gate1: { part: "Sync PR", icon: "syncPr", tabs: ["upstream"] },
  gate2: { part: "Integration PR", icon: "merge" },
  conflict: CASCADE, cascade: CASCADE, "cascade-missed": CASCADE, labels: CASCADE,
  main: MAIN,
  "lane-deploy": LANE, lanes: LANE, maintenance: LANE, access: { part: "Fork image", icon: "server" },
  rollout: TEMPLATE, "template-run": { ...TEMPLATE, tabs: ["runs"] }, "template-pr": TEMPLATE, "template-red": TEMPLATE,
  "release-red": { part: "Release PR", icon: "tag" },
  security: { part: "Critical alert", icon: "shield" },
} satisfies Partial<Record<ItemKind, Part>>);

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const note = (text: string | undefined): ServicePart[] => (text ? [{ text }] : []);

/** The move's first sentence, unless it only says what Status does, and the sentences after it. */
function moveOf(word: string, steps: readonly string[]): { next?: string; after?: string } {
  const [first, ...more] = steps.flatMap((step) => step.split(/(?<=\.)\s+(?=[A-Z])/));
  const next = first && !(word === "to review" && /^Review the .*\bPR\b/.test(first))
    ? first.replace(/; (?:the reason is in the cause above|no reason was read)\.$/, ".") : undefined;
  return { ...(next ? { next } : {}), ...(more.length ? { after: more.join(" ") } : {}) };
}

function prOf({ line }: ViewInput, url: string | undefined): PrFact | undefined {
  return line.prs.find(({ pr }) => pr.url === url)?.pr;
}

type Words = { what: string; notes: ServicePart[]; groups: NonNullable<ServiceRow["groups"]>; rest: string[] };

function upgradeGroup(queue: readonly QueueItem[], ids: readonly string[], kind: "radar"): Words["groups"] {
  const found = queue.filter((item) => ids.includes(item.id) && item.kind === kind && item.cls === "TOOLCHAIN");
  const items = found.flatMap((item) => {
    const commit = item.cause.find(({ label }) => label === "commit");
    const value = item.cause.find(({ label }) => label === "value")?.value;
    if (!commit) return [];
    return [{
      id: item.id, lead: "To upgrade", title: plainText(commit.value.replace(/^[0-9a-f]{7,} · /, "")),
      ...(value ? { detail: value } : {}),
      ...(commit.url ? { link: { label: `commit ${commit.value.split(" ")[0]}`, url: commit.url, kind: "commit" as const } } : {}),
    }];
  });
  return items.length ? [{ id: "needs", label: "Needs action", tone: "warn", count: { n: items.length, atLeast: false }, items }] : [];
}

function prWords(input: ViewInput, pr: PrFact, queued: QueueItem | undefined, entry: ForkMember, effect: string[]): Words {
  const { home, queue, upFork } = input;
  const ids = entry.member?.ids ?? [];
  const groups = upgradeGroup(queue, ids, "radar");
  const value = queue.find((item) => ids.includes(item.id) && item.cls === "TOOLCHAIN")
    ?.cause.find(({ label }) => label === "value")?.value ?? entry.member?.brings;
  const failed = failedChecks(pr).map(({ name }) => name).filter((name) => name !== SUMMARY_JOB);
  const holds = queued?.kind === "gate1" && upFork.syncPr?.number === pr.number ? upFork.syncPr.holds : undefined;
  const carries = queued?.kind === "gate2" ? home.stations.find(({ id }) => id === "integration")?.line : undefined;
  const without = carries?.split(", not ")[1];
  if (without) groups.push({ id: "carries", items: [{ id: "carries", lead: "Not carried", title: `Sync ${without}` }] });
  return {
    what: holds !== undefined ? plural(holds, "commit") : plainText(pr.title),
    notes: [
      ...note(value), ...note(carries?.split(",")[0]),
      ...note(pr.mergeState === "BEHIND" ? "branch is behind main" : undefined),
      ...note([...new Set(failed)].join(", ") || (entry.word === "failing" ? entry.line.detail : undefined)),
    ],
    groups,
    rest: holds === undefined ? effect : effect.filter((text) => !text.startsWith(`${plural(holds, "upstream commit")} wait`)),
  };
}

/** The lane a red main folded in, and the environment ready since. */
function environmentGroup({ model }: ViewInput, { folded }: QueueItem): Words["groups"] {
  if (!folded) return [];
  const { deployable, lastGreen } = model.stack;
  const ready = deployable.state === "yes" && lastGreen && Date.parse(lastGreen.updatedAt) > Date.parse(folded.at);
  return [{
    id: "environment", label: "Environment", items: [
      { id: "lane", lead: "Deploy lane", title: `failed in attempt ${folded.attempt} · ${folded.at}` },
      ...(ready ? [{ id: "ready", lead: "Ready", title: `ready again · ${lastGreen.updatedAt}` }] : []),
    ],
  }];
}

/** The fork's one alert under a row: its rule and its path. */
function alertGroup({ model, line, alerts }: ViewInput, queued: QueueItem): Words["groups"] {
  const row = model.repositories.rows.find(({ repo }) => repo === line.fork.repo);
  const own = (row?.alerts ?? []).filter((group) =>
    queued.id === `security:${group.source}:${group.name.toLowerCase()}` &&
    group.owner !== "upstream" && group.reach === "shipped" && group.severity === "critical");
  const url = own.length === 1 && own[0]?.count === 1 ? own[0].url : undefined;
  const dependency = alerts.dependabot?.find((alert) => alert.url === url);
  const code = alerts.code?.find((alert) => alert.url === url);
  const rule = dependency?.advisory ?? code?.rule;
  const path = dependency?.manifest ?? code?.path;
  const items = [
    ...(rule ? [{ id: "rule", lead: "Rule", title: rule }] : []),
    ...(path ? [{ id: "path", lead: "Path", title: path }] : []),
  ];
  return items.length ? [{ id: "alert", items }] : [];
}

function wordsOf(input: ViewInput, entry: ForkMember, queued: QueueItem | undefined): Words {
  const { home, upFork, line: fork, schedule } = input;
  const { line, member } = entry;
  const row = home.overview.find(({ id }) => id === entry.id);
  const cause = causeBeside(line.headline, member?.cause ?? line.cause);
  const effect = member?.effect && !/^Nothing (else )?waits on it\.$/.test(member.effect) ? [member.effect] : [];
  const pr = prOf(input, member?.primary?.url);
  if (entry.id.startsWith("rollout:") && member)
    return { what: `Template ${short(input.target ?? "")}`.trim(), notes: [], groups: [], rest: [] };
  if (!member) return { what: "Template sync", notes: note(line.headline), groups: [], rest: [] };
  if (pr) return prWords(input, pr, queued, entry, effect);
  const outside = Math.max(0, (upFork.behind ?? 0) - (upFork.syncPr?.holds ?? 0));
  const queuedNote = note(outside ? `${outside} queued` : undefined);
  const retry: ServicePart[] = schedule ? [{ text: "retries", at: schedule, as: "in" }] : [];
  const syncPr = upFork.syncPr;
  const queuedGroup: Words["groups"] = syncPr?.holds && !input.shown.has(syncPr.url)
    ? [{
        id: "queued", label: "Queued", items: [{
          id: "queued", title: `holds ${plural(syncPr.holds, "commit")}`,
          link: { label: `PR #${syncPr.number}`, url: syncPr.url, kind: "pr" as const },
        }],
      }]
    : [];
  switch (queued?.kind) {
    case "main": {
      if (!row?.failure) break;
      const { reason, path } = row.failure;
      const jobs = failedJobs(fork.mainRed?.jobs).filter(({ name }) => name !== SUMMARY_JOB);
      return {
        what: sentence(reason ?? path), notes: reason ? note(path.replaceAll(" › ", " · ")) : [],
        groups: [
          ...(jobs.length ? [{
            id: "jobs", label: jobs.length === 1 ? "Failed job" : "Failed jobs", tone: "bad" as const,
            count: { n: jobs.length, atLeast: !fork.mainRed?.jobsComplete },
            items: jobs.map((job) => ({ id: `job:${job.name}`, lead: job.name, title: job.failedStep ?? "failed", detail: `Attempt ${queued.rerun?.attempt ?? 1}` })),
          }] : []),
          ...environmentGroup(input, queued),
        ],
        rest: [],
      };
    }
    case "sync-run":
      return {
        what: plainText(line.headline),
        notes: [{ text: "Sync Upstream" }, ...note(line.proved?.replace(/^at /, "")), ...retry, ...queuedNote],
        groups: queuedGroup, rest: [cause, ...effect],
      };
    case "halt":
      return { what: sentence(line.detail ?? line.headline), notes: [{ text: "Sync Upstream" }, ...queuedNote], groups: queuedGroup, rest: [cause, ...effect] };
    case "conflict":
      return { what: "Merge conflict", notes: note("Cascade Integration"), groups: [], rest: [cause, ...effect] };
    case "cascade-missed": {
      const merge = upFork.syncMerged;
      return { what: "Cascade didn't start", notes: note(merge && `from sync PR #${merge.number}`), groups: [], rest: [cause, ...effect] };
    }
    case "radar": {
      const value = queued.cause.find(({ label }) => label === "value")?.value;
      const upgrade = queued.cls === "TOOLCHAIN";
      return {
        what: upgrade ? line.headline : sentence(line.detail ?? line.headline),
        notes: upgrade ? note(value) : [], groups: upgradeGroup([queued], [queued.id], "radar"), rest: [cause, ...effect],
      };
    }
    case "security":
      return { what: plainText(line.detail ?? line.headline), notes: note(line.detail && !line.headline.includes(line.detail) ? line.headline : undefined), groups: alertGroup(input, queued), rest: [cause, ...effect] };
    default:
  }
  return {
    what: plainText(line.headline),
    notes: note(line.detail && !line.headline.includes(line.detail) ? line.detail : undefined),
    groups: [], rest: [cause, ...effect],
  };
}

type NamedLink = Link & { short?: string };

/** A package open on several forks links to one of them; this fork's row opens its own alerts, one named by its scanner and number. */
function ownAlerts({ line, alerts }: ViewInput, link: Link | undefined): NamedLink | undefined {
  const { repo } = line.fork;
  const [, owner, page, n] = link?.url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/security\/([a-z-]+)\/(\d+)?/) ?? [];
  if (link && owner === repo && n) {
    const scanner = page === "dependabot" ? "Dependabot" : alerts.code?.find(({ url }) => url === link.url)?.tool || "Code scanning";
    return { ...link, label: `${scanner} #${n}`, short: `Alert #${n}` };
  }
  return owner && owner !== repo ? { label: "Alerts", url: `https://github.com/${repo}/security/${page}`, kind: "other" } : link;
}

/** Links that open no more than the row's own: the pill's attempt, and what its groups already link. */
function repeats({ line }: ViewInput, row: ViewInput["home"]["overview"][number] | undefined, groups: Words["groups"]) {
  const red = row?.failure ? line.mainRed : undefined;
  const own = groups.flatMap(({ items }) => items.flatMap(({ link }) => link ?? []));
  const opened = new Set([...own.map(({ url }) => url), ...(red ? [red.run.url] : []), ...(red && !red.later ? red.jobs.map(({ url }) => url) : [])]);
  return ({ url }: Link) => opened.has(url);
}

/** A commit link whose label does not say which commit, labelled with its sha. */
function commitLabelled(link: Link): Link {
  const sha = link.kind === "commit" && !/\b[0-9a-f]{7,40}\b/.test(link.label)
    ? link.url.match(/\/commit\/([0-9a-f]{7,40})\b/)?.[1] : undefined;
  return sha ? { ...link, label: `commit ${short(sha, 8)}` } : link;
}

export function rowOf(input: ViewInput, entry: ForkMember, flying = false): ServiceRow {
  const { home, queue } = input;
  const { line, member, word, n, atLeast, held } = entry;
  const queued = queue.find((item) => item.id === entry.id);
  const row = home.overview.find(({ id }) => id === entry.id);
  const isRollout = entry.id.startsWith("rollout:");
  const part = !member ? { ...TEMPLATE, part: "Template" } : isRollout ? TEMPLATE
    : (queued && PARTS[queued.kind]) ?? { part: sentence(line.what ?? "Fork"), icon: "pr" as const };
  const { what, notes, groups, rest } = wordsOf(input, entry, queued);
  const pr = prOf(input, member?.primary?.url);
  const again = row?.rerunning && !flying ? input.line.mainRed : undefined;
  const attempt = (n: number | undefined) =>
    again && n ? { kind: "run" as const, label: `Attempt ${n}`, url: attemptUrl(again.run.url, n) } : undefined;
  const retry = attempt(again?.later);
  const link: NamedLink | undefined = (retry && attempt(again?.run.attempt)) ??
    ownAlerts(input, row?.failure ? row.links[0] : member?.primary);
  const red = !flying && pr && !["failing", "failed"].includes(word) && prVerdict(pr) === "red";
  const repeated = repeats(input, row, groups);
  const also = (row?.links ?? []).filter((other) => other.url !== link?.url && other.url !== retry?.url && !repeated(other))
    .map(commitLabelled);
  const behind = queued?.kind === "gate2" && pr?.mergeState === "BEHIND" && word === "to approve";
  const { next, after }: ReturnType<typeof moveOf> = flying || !member ? {}
    : behind ? { next: "Update the branch, then approve it and merge with a merge commit." }
    : moveOf(word, member.steps.length ? member.steps : row?.next ? [row.next] : []);
  const opened: Words["groups"] = [
    ...groups.map((group) => ({
      ...group, items: group.items.map(({ link: own, ...item }) => (own && own.url !== link?.url ? { ...item, link: own } : item)),
    })),
    ...(after ? [{ id: "then", items: [{ id: "then", lead: "Then", title: plainText(after) }] }] : []),
  ];
  const restText = rest.filter((text) => text && text.replace(/\.$/, "") !== what).map(plainText).join(" ");
  const deadline = member?.deadline ?? (member ? undefined : line.deadline);
  const one = { n: 1, atLeast: false };
  return {
    id: entry.id,
    ...part,
    tone: flying ? "work" : line.section === "blocked" || red || word === "failing" || word === "failed" ? "bad" : "warn",
    what,
    ...(notes.length ? { notes } : {}),
    status: [
      { count: { n, atLeast }, word: flying ? "running" : word },
      ...(red ? [{ count: one, word: "failing" }]
        : again ? [{ count: one, word: "running" }] : []),
    ],
    ...(link ? { link: { label: link.label, ...(link.short ? { short: link.short } : {}), url: link.url, kind: link.kind ?? "other" } } : {}),
    ...(link && retry ? { retry } : {}),
    ...(!link && part.icon === "layers" ? { place: "template" as const } : {}),
    ...(member?.since ? { at: member.since } : {}),
    ...(member?.age ? { age: member.age } : {}),
    ...(deadline && !flying ? { deadline } : {}),
    ...(next && next.replace(/\.$/, "") !== what ? { next } : {}),
    ...(opened.length ? { groups: opened } : {}),
    ...(restText ? { rest: restText } : {}),
    ...(also.length ? { also } : {}),
    ...(held ? { held: true as const } : {}),
    ...(queued && !flying ? { item: entry.id } : {}),
  };
}

const LABELS = Object.freeze({ blocked: "Blocked", waiting: "To do" });

/** The band over the rows kept from an older read, when a section has any; its time only when they share one. */
export function heldBand({ evidence }: ViewInput, entries: readonly ForkMember[]): Pick<ServiceSection, "held"> {
  const kept = [...new Set(entries.flatMap((entry) => entry.held ?? []))].map((source) => evidence.held[source]);
  const words = [...new Set(kept.map(({ word }) => word))];
  const [at, ...others] = new Set(kept.map((source) => source.at));
  return words.length ? { held: { text: `${sentence(names(words))} not read`, ...(at && !others.length ? { at } : {}) } } : {};
}

/** Overview's Blocked and To do. */
export function serviceSections(input: ViewInput, members: readonly ForkMember[]): ServiceSection[] {
  const { fork, model } = input;
  const time = (at: string | undefined) => (at && Number.isFinite(Date.parse(at)) ? Date.parse(at) : Infinity);
  const failing = ({ line, member }: ForkMember) => !!member && todayLineFailing(model, { ...line, members: [member] });
  const rank = (entry: ForkMember): number[] => [
    entry.held ? 1 : 0,
    entry.id === `main:${fork}` ? 0 : 1,
    time((entry.member?.deadline ?? (entry.member ? undefined : entry.line.deadline))?.at),
    failing(entry) ? 0 : 1,
    time(entry.member?.since),
  ];
  const sorted = [...members].map((entry) => ({ entry, key: rank(entry) })).sort((a, b) => {
    const at = a.key.findIndex((value, i) => value !== b.key[i]);
    return at < 0 ? a.entry.id.localeCompare(b.entry.id) : (a.key[at] ?? 0) < (b.key[at] ?? 0) ? -1 : 1;
  }).map(({ entry }) => entry);
  return (["blocked", "waiting"] as const).flatMap((id): ServiceSection[] => {
    const entries = sorted.filter(({ line }) => line.section === id);
    if (entries.length === 0) return [];
    return [{
      id, label: LABELS[id], rows: entries.map((entry) => rowOf(input, entry)), ...heldBand(input, entries),
    }];
  });
}
