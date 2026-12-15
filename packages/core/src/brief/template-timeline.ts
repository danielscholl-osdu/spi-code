// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { githubUrl, TEMPLATE_REPO } from "../config.js";
import type { PrFact, TemplateChange, TemplateFacts } from "../facts.js";
import type { RolloutFork, RolloutModel } from "../model/rollout.js";
import { consequenceOf, type TemplateModel, type TemplateRow } from "../model/template.js";
import { plural, short } from "../util.js";
import { verifyWait } from "./rollout.js";

type Link = { label: string; url: string; kind?: "pr" | "run" | "other" };
type Tone = "current" | "behind" | "verifying" | "failed";
type Item = { title: string; sha?: string; pr?: { number: number; url: string }; tag?: string };
type GroupFork = { service: string; sha: string; link?: Link };
type Group = { tone: Tone; label: string; forks: GroupFork[] };

export interface TimelineNode {
  kind: "commit" | "release" | "latest" | "fold";
  label: string;
  tag?: string;
  items: Item[];
  groups: Group[];
}

export interface TemplateTimeline {
  nodes: TimelineNode[];
  notRead: { service: string; reason: string }[];
}

export interface TodoRow {
  kind: "fork" | "group" | "release";
  name: string;
  version?: string;
  tone: "failed" | "not-read" | "behind" | "verifying" | "release";
  link?: Link;
  status: string;
  since?: string;
  opens?: string;
  members?: { service: string; version?: string; link?: Link }[];
}

export interface TemplateTodo {
  rows: TodoRow[];
  idle?: { title: string; note?: string; link?: Link };
}

/** The most nodes the line draws before runs of commits no fork sits on fold into one. */
export const TIMELINE_NODES = 8;

const FLEET_RELEASE = githubUrl(TEMPLATE_REPO, "/actions/workflows/fleet-release.yml");

/** Where a fork stands, said once for the line and for its Next move row. */
interface Standing {
  fork: RolloutFork;
  row: TemplateRow | undefined;
  tone: Tone | "not-read";
  /** What a failed or not-read fork's group and row say. */
  why?: string;
  /** It has every change that reaches forks, so it sits on latest. */
  onLatest: boolean;
}

function standing(fork: RolloutFork, row: TemplateRow | undefined): Standing {
  const base = { fork, row };
  if (fork.stage === "Not read" || fork.unread)
    return { ...base, tone: "not-read", why: "not read", onLatest: false };
  if (fork.stage === "Stopped") {
    const main = fork.stop?.where === "main";
    return {
      ...base,
      tone: "failed",
      why: main ? "CI failed" : "checks failed",
      onLatest: main && fork.onTarget,
    };
  }
  if (fork.stage === "Current") return { ...base, tone: "current", onLatest: true };
  if (fork.stage === "Verify") {
    return fork.settle?.state === "red"
      ? { ...base, tone: "failed", why: "CI failed", onLatest: true }
      : { ...base, tone: "verifying", onLatest: true };
  }
  if (!fork.pr && row?.delivery.state === "failed")
    return { ...base, tone: "failed", why: "sync failed", onLatest: false };
  return { ...base, tone: "behind", onLatest: false };
}

const prLink = (pr: { number: number; url: string }): Link => ({
  kind: "pr",
  label: `PR #${pr.number}`,
  url: pr.url,
});

function forkLink({ fork }: Standing): Link | undefined {
  if (fork.pr) return prLink(fork.pr);
  return fork.merged ? prLink(fork.merged) : undefined;
}

function itemOf(change: TemplateChange, tag?: string): Item {
  return {
    title: change.title,
    sha: short(change.sha),
    ...(change.pr !== undefined ? { pr: { number: change.pr, url: change.url } } : {}),
    ...(tag ? { tag } : {}),
  };
}

/** The first-parent line from the oldest change the facts hold up to main's head, oldest first. */
function mainLine(
  facts: TemplateFacts,
  head: string,
): { line: TemplateChange[]; tags: Map<string, string> } | undefined {
  const tags = new Map<string, string>();
  const newestFirst: TemplateChange[] = [...(facts.sinceRelease ?? [])];
  for (const release of facts.releases ?? []) {
    const own = release.changes[0];
    if (!own) break;
    // Each range must end where the one after it begins, or the line has a hole.
    const before = newestFirst.at(-1);
    if (before && before.parent !== own.sha) break;
    tags.set(own.sha, release.tag);
    newestFirst.push(...release.changes);
  }
  if (facts.sinceRelease === undefined || newestFirst[0]?.sha !== head) return undefined;
  let line = newestFirst;
  // A fork older than the releases read still gets its place: its own compare reaches further back.
  for (const compare of Object.values(facts.compares)) {
    if (compare.head !== head || compare.changes[0]?.sha !== head) continue;
    const marker = facts.markers?.[compare.marker];
    const reach = marker ? [...compare.changes, marker] : compare.changes;
    if (reach.length > line.length && line.every(({ sha }, at) => reach[at]?.sha === sha))
      line = reach;
  }
  return { line: [...line].reverse(), tags };
}

/** Whether a change touches a path the forks sync; undefined while its files are not read. */
function reaches(facts: TemplateFacts, sha: string): boolean | undefined {
  const files = facts.files?.[sha];
  const synced = facts.synced;
  if (!files || !synced) return undefined;
  return files.some((path) => consequenceOf(path, synced) !== null);
}

function groupsOf(held: readonly Standing[]): Group[] {
  const order: readonly Tone[] = ["current", "behind", "verifying", "failed"];
  const keyed = new Map<string, { tone: Tone; why?: string; forks: Standing[] }>();
  for (const one of held) {
    if (one.tone === "not-read") continue;
    const key = `${order.indexOf(one.tone)}\0${one.why ?? ""}`;
    const group = keyed.get(key) ?? { tone: one.tone, ...(one.why ? { why: one.why } : {}), forks: [] };
    group.forks.push(one);
    keyed.set(key, group);
  }
  const groups = [...keyed.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, group]) => group);
  return groups.map(({ tone, why, forks }) => ({
    tone,
    label:
      tone === "failed"
        ? `${forks.length} ${why}`
        : tone === "verifying"
          ? `${forks.length} verifying`
          : tone === "behind" && groups.length > 1
            ? `${forks.length} behind`
            : plural(forks.length, "fork"),
    forks: forks.map((one) => {
      const link = tone === "current" ? undefined : forkLink(one);
      return {
        service: one.fork.service,
        sha: short(one.fork.position?.marker),
        ...(link ? { link } : {}),
      };
    }),
  }));
}

function timelineOf(
  rollout: RolloutModel,
  facts: TemplateFacts | undefined,
  standings: readonly Standing[],
): TemplateTimeline | undefined {
  const head = rollout.head?.sha;
  if (!facts || !head) return undefined;
  const main = mainLine(facts, head);
  if (!main) return undefined;
  const { line, tags } = main;
  const at = new Map(line.map(({ sha }, index) => [sha, index]));
  const last = line.length - 1;
  // Latest starts at the newest change that reaches forks and holds everything after it. With every
  // fork past it the rollout's target is main's head, so the line finds the change itself.
  let reaching = last;
  while (reaching >= 0 && reaches(facts, (line[reaching] as TemplateChange).sha) !== true) reaching--;
  const latestAt = Math.min(at.get(rollout.target.sha) ?? last, reaching < 0 ? last : reaching);

  const notRead = standings
    .filter(({ tone }) => tone === "not-read")
    .map(({ fork }) => ({ service: fork.service, reason: "not read" }));
  const placed: { one: Standing; index: number }[] = [];
  for (const one of standings) {
    if (one.tone === "not-read") continue;
    const marker = one.fork.position?.marker;
    const index = one.onLatest ? latestAt : marker !== undefined ? at.get(marker) : undefined;
    if (index === undefined) notRead.push({ service: one.fork.service, reason: "its commit is not on main's line" });
    else placed.push({ one, index: Math.min(index, latestAt) });
  }

  // The line starts at the older of the oldest fork and the newest release that latest does not hold.
  const release = [...tags.keys()]
    .map((sha) => at.get(sha))
    .filter((index): index is number => index !== undefined && index < latestAt)
    .sort((a, b) => b - a)[0];
  const oldest = Math.min(latestAt, ...placed.map(({ index }) => index));
  const start = Math.min(oldest, release ?? latestAt);

  const drawn: { index: number; node: TimelineNode }[] = [];
  for (let index = start; index < latestAt; index++) {
    const change = line[index] as TemplateChange;
    const tag = tags.get(change.sha);
    const holds = placed.some((entry) => entry.index === index);
    if (index !== start && !tag && !holds && reaches(facts, change.sha) === false) continue;
    const notes = tag ? facts.releases?.find((entry) => entry.tag === tag)?.changes : undefined;
    drawn.push({
      index,
      node: tag
        ? {
            kind: "release",
            label: tag,
            items: (notes ?? [change]).map((entry, first) => itemOf(entry, first === 0 ? tag : undefined)),
            groups: [],
          }
        : { kind: "commit", label: short(change.sha), items: [itemOf(change)], groups: [] },
    });
  }
  const span = line.slice(latestAt).reverse();
  const carried = span.find(({ sha }) => tags.has(sha));
  const latestTag = carried ? tags.get(carried.sha) : undefined;
  const latestNotes = latestTag
    ? facts.releases?.find((entry) => entry.tag === latestTag)?.changes
    : undefined;
  // A latest that carries a release lists what the release took, under anything that landed after it.
  const after = carried ? span.slice(0, span.indexOf(carried)) : span;
  drawn.push({
    index: latestAt,
    node: {
      kind: "latest",
      label: latestTag ? `latest · ${latestTag}` : "latest",
      ...(latestTag ? { tag: latestTag } : {}),
      items: latestNotes
        ? [...after.map((entry) => itemOf(entry)), ...latestNotes.map((entry, first) => itemOf(entry, first === 0 ? latestTag : undefined))]
        : span.map((entry) => itemOf(entry)),
      groups: [],
    },
  });

  // A fork hangs on the newest drawn node whose changes it has all of.
  for (const entry of drawn) {
    const next = drawn[drawn.indexOf(entry) + 1]?.index ?? Number.POSITIVE_INFINITY;
    entry.node.groups = groupsOf(
      placed.filter(({ index }) => index >= entry.index && index < next).map(({ one }) => one),
    );
  }

  const nodes = drawn.map(({ node }) => node);
  if (nodes.length <= TIMELINE_NODES) return { nodes, notRead };
  const folded: TimelineNode[] = [];
  let run: TimelineNode[] = [];
  const flush = () => {
    if (run.length > 1)
      folded.push({
        kind: "fold",
        label: `${run.length} commits`,
        items: run.flatMap(({ items }) => items).reverse(),
        groups: [],
      });
    else folded.push(...run);
    run = [];
  };
  for (const [index, node] of nodes.entries()) {
    if (index > 0 && node.kind === "commit" && node.groups.length === 0) run.push(node);
    else {
      flush();
      folded.push(node);
    }
  }
  flush();
  return { nodes: folded, notRead };
}

const CHECKS: readonly (readonly [(gate: string) => boolean, string])[] = Object.freeze([
  [(gate) => gate.startsWith("fails ") || gate === "checks red" || gate === "environment failure", "checks failing"],
  [(gate) => gate.startsWith("checks running"), "checks running"],
  [(gate) => gate === "checks not read", "checks not read"],
]);
const REVIEW: Readonly<Record<string, string>> = Object.freeze({
  "changes requested": "changes requested",
  "needs review": "review required",
  "review not read": "review not read",
});

/** What an open template PR waits on, in the fewest words: its checks, its review, then what else holds it. */
function prStatus(fork: RolloutFork): string {
  if (!fork.carries) return fork.note?.startsWith("PR carries") ? fork.note : "PR carries an older template";
  const gates = fork.gates;
  const checks = CHECKS.find(([matches]) => gates.some(matches))?.[1] ?? "checks passed";
  const review = gates.map((gate) => REVIEW[gate]).find(Boolean) ?? "approved";
  const extra = ["draft", "conflicts", "behind main", "merge blocked"].filter((gate) => gates.includes(gate));
  return [checks, review, ...extra].join(" · ");
}

const VERIFY_WORDS = Object.freeze({
  running: "CI running",
  filtered: "no CI run",
  awaiting: "CI not started",
  held: "can't read CI",
  failed: "CI failed on main",
} as const);

const runLink = (url: string | undefined, label: string): Link | undefined =>
  url ? { kind: "run", label, url } : undefined;

function forkRow(one: Standing, rollout: RolloutModel): TodoRow {
  const { fork, row, tone } = one;
  const version = fork.position ? short(fork.position.marker) : undefined;
  const base = { kind: "fork" as const, name: fork.service, ...(version ? { version } : {}) };
  const withLink = (link: Link | undefined) => (link ? { link } : {});
  if (tone === "not-read") return { ...base, tone: "not-read", status: "not read" };
  if (tone === "failed") {
    if (one.why === "sync failed") {
      const run = row?.delivery.run;
      return {
        ...base,
        tone: "failed",
        status: "sync failed",
        ...withLink(runLink(run?.url, "Sync Template run")),
        ...(run ? { since: run.updatedAt } : {}),
      };
    }
    const main = one.why === "CI failed";
    const run = fork.stop?.url ?? fork.red?.run.url ?? (fork.settle?.state === "red" ? fork.settle.run.url : undefined);
    const since = fork.stop?.at ?? (fork.settle?.state === "red" ? fork.settle.run.updatedAt : undefined);
    return {
      ...base,
      tone: "failed",
      status: main ? "CI failed on main" : "checks failed",
      ...withLink(main ? (runLink(run, "CI run") ?? forkLink(one)) : (forkLink(one) ?? runLink(run, "CI run"))),
      ...(since ? { since } : {}),
    };
  }
  if (tone === "verifying") {
    const wait = verifyWait(fork);
    return {
      ...base,
      tone: "verifying",
      status: wait ? VERIFY_WORDS[wait.state] : "CI not started",
      ...withLink(runLink(wait?.run ?? fork.mainRun?.url, "CI run") ?? forkLink(one)),
      ...(fork.merged ? { since: fork.merged.at } : {}),
    };
  }
  if (fork.pr) {
    return {
      ...base,
      tone: "behind",
      status: prStatus(fork),
      link: prLink(fork.pr),
      ...(row?.pr ? { since: row.pr.createdAt } : {}),
    };
  }
  const syncing = fork.validation.tone === "run";
  const opens = !syncing && rollout.schedule.templateOpeners.includes(fork.service) ? rollout.schedule.template : undefined;
  return {
    ...base,
    tone: "behind",
    status: syncing ? "syncing" : "no PR",
    ...withLink(syncing ? runLink(fork.validation.url, "Sync Template run") : undefined),
    ...(opens ? { opens } : {}),
  };
}

function releaseRow(pr: PrFact, next: string | undefined): TodoRow {
  const named = /release\s+v?(\d+\.\d+\.\d+\S*)/i.exec(pr.title)?.[1] ?? next?.replace(/^v/, "");
  return {
    kind: "release",
    name: "osdu-spi",
    version: named ? `release ${named}` : "release",
    tone: "release",
    link: prLink(pr),
    status: pr.draft ? "draft" : "open",
    since: pr.createdAt,
  };
}

const URGENCY: readonly TodoRow["tone"][] = Object.freeze(["failed", "not-read", "behind", "verifying", "release"]);

function todoOf(
  rollout: RolloutModel,
  template: TemplateModel,
  standings: readonly Standing[],
  nodeOf: (service: string) => string | undefined,
): TemplateTodo {
  const rows: TodoRow[] = [];
  // Forks behind from one node of the line with the same words are one row that opens.
  const behind = new Map<string, { node: string | undefined; rows: TodoRow[] }>();
  for (const one of standings) {
    if (one.tone === "current") continue;
    const row = forkRow(one, rollout);
    if (row.tone !== "behind") {
      rows.push(row);
      continue;
    }
    const node = nodeOf(one.fork.service);
    const key = [node ?? row.version, row.status, row.opens ?? "", row.link?.kind ?? ""].join("\0");
    const group = behind.get(key) ?? { node, rows: [] };
    group.rows.push(row);
    behind.set(key, group);
  }
  for (const { node, rows: members } of behind.values()) {
    const [first] = members;
    if (!first) continue;
    if (members.length === 1) {
      rows.push(first);
      continue;
    }
    const since = members.flatMap((member) => (member.since ? [member.since] : [])).sort()[0];
    const version = node ?? first.version;
    rows.push({
      kind: "group",
      name: `${members.length} forks`,
      ...(version ? { version } : {}),
      tone: "behind",
      status: first.status,
      ...(since ? { since } : {}),
      ...(first.opens ? { opens: first.opens } : {}),
      members: members.map((member) => ({
        service: member.name,
        ...(member.version ? { version: member.version } : {}),
        ...(member.link ? { link: member.link } : {}),
      })),
    });
  }
  if (template.releasePr) rows.push(releaseRow(template.releasePr, template.next));
  rows.sort((a, b) => URGENCY.indexOf(a.tone) - URGENCY.indexOf(b.tone));
  if (rows.length > 0 || rollout.next !== "release") return { rows };
  const onLatest = standings.filter(({ onLatest }) => onLatest).length;
  return {
    rows,
    idle: {
      title: "Release the forks",
      note: `${onLatest} of ${rollout.total} on latest · ${rollout.released}${rollout.releasedAtLeast ? "+" : ""} of ${rollout.total} released`,
      link: { kind: "run", label: "Fleet Release", url: FLEET_RELEASE },
    },
  };
}

/** The Template tab's timeline and Next move rows, from the rollout core already proved. */
export function templateTimeline(input: {
  rollout: RolloutModel;
  template: TemplateModel;
  facts: TemplateFacts | undefined;
}): { timeline?: TemplateTimeline; todo: TemplateTodo } {
  const { rollout, template, facts } = input;
  const rows = new Map(template.rows.map((row) => [row.service, row]));
  const standings = rollout.forks.map((fork) => standing(fork, rows.get(fork.service)));
  const timeline = timelineOf(rollout, facts, standings);
  const nodeOf = (service: string) =>
    timeline?.nodes.find(({ groups }) =>
      groups.some(({ forks }) => forks.some((fork) => fork.service === service)),
    )?.label;
  return { ...(timeline ? { timeline } : {}), todo: todoOf(rollout, template, standings, nodeOf) };
}
