// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { TEMPLATE_REPO } from "../config.js";
import type { CoreContext } from "../context.js";
import type { Facts, IssueFact, PrFact } from "../facts.js";
import { workflowEvidence } from "../inspect/item-evidence.js";
import { groupUrl } from "../inspect/repo.js";
import type { Model } from "../model/index.js";
import { classifyPr, prFailures } from "../model/attribution.js";
import { plainText } from "../model/log-text.js";
import { withoutNoise } from "../model/noise.js";
import {
  type ReleasePr,
  templatePrGate,
  templatePrGateRead,
} from "../model/queue.js";
import { type ListRead, openListRead, readNow } from "../model/read-freshness.js";
import type { RepoRow } from "../model/repos.js";
import { stationSubstateOf } from "../model/substate.js";
import { needsHuman } from "../model/work.js";
import { releaseQueue } from "../readings/releases.js";
import { classify } from "../security/classify.js";
import type { SweepReads } from "../sweep/index.js";
import { stamp } from "../util.js";
import type { FocusItem, Tone } from "./index.js";
import { alertParts, canWaitCauses, type CauseObject, type ProgramObjects, type ProgramRead } from "./can-wait-causes.js";
import { type TodayFlight, type TodayLine, type TodayMember, todayInFlight, todaySources } from "./lines.js";
import { pullsComplete, pullsPutOff, syncCompanions } from "./repo-today.js";
import { doorsOf } from "./service-home.js";
import type { Since } from "./since.js";

export interface SummaryCount {
  kind: string;
  label: string;
  count: number;
  tone: Tone;
  names: string[];
  urls: string[];
}
export interface TodayPile {
  id: string;
  label: string;
  place: "releases" | "engineering" | "security";
  counts: SummaryCount[];
  notRead: string[];
}
export interface TodayMoving {
  id: string;
  label: string;
  place: "line" | "engineering" | "upstream" | "environment";
  time: string;
  at?: string;
  count: number;
  names: string[];
  noun?: string;
  station?: "upstream" | "sync" | "integration" | "main" | "template" | "environment";
  detail?: string;
  what?: string;
  fork?: string;
  link?: TodayMember["primary"];
  age?: string;
  notRead?: string[];
}
export interface TodayHistory {
  basis: Since["basis"];
  from: string;
  asOf?: string;
  rows: {
    workflow: "sync" | "template";
    label: string;
    place: "line" | "engineering";
    at?: string;
    counts: SummaryCount[];
    notRead: string[];
  }[];
}

type ObjectRef = { name: string; url: string; count?: number };
function count(kind: string, label: string, objects: ObjectRef[], tone: Tone = "neutral"): SummaryCount {
  return { kind, label, count: objects.reduce((n, o) => n + (o.count ?? 1), 0), tone,
    names: objects.map((o) => o.name), urls: objects.map((o) => o.url).filter(Boolean) };
}

type Input = {
  model: Model;
  facts: Facts;
  items: readonly FocusItem[];
  lines: readonly TodayLine[];
  since: Since | undefined;
  now: Date;
  context: CoreContext;
  reads?: SweepReads;
  fleet?: {
    stations: readonly {
      id: "upstream" | "sync" | "integration" | "main";
      inProgress: readonly string[];
    }[];
  };
  /** The same projection's in-flight members, when the caller already has them. */
  flights?: readonly TodayFlight[];
};

type Repository = { repo: string; name: string; group: CauseObject["group"] };

function sourceObject(repository: Repository, object: PrFact | IssueFact, kind: "PR" | "Issue") {
  const { repo, name: fork, group } = repository;
  return {
    id: object.url, repo, fork, group, title: object.title, url: object.url, since: object.createdAt,
    label: `${kind} #${object.number}`, name: `${fork} #${object.number}`,
  };
}

function dependencyObject(repository: Repository, pr: PrFact, pkg?: string) {
  const ecosystem = /^dependabot\/([^/]+)\//i.exec(pr.head)?.[1]?.toLowerCase();
  return { ...sourceObject(repository, pr, "PR"),
    ...(ecosystem && pkg ? { package: { ecosystem, name: pkg } } : {}) };
}

type PrDoor = "release" | "dependabot" | "other";
type PrObject = ReturnType<typeof dependencyObject> & Pick<CauseObject, "notRead" | "putOff">;

function partitionPulls(input: Input, repos: ReadonlyMap<string, RepoRow>, sources: ReturnType<typeof todaySources>) {
  const { model, facts, reads, context } = input;
  const known = new Map<string, boolean>();
  const objects: Record<PrDoor, PrObject[]> = { release: [], dependabot: [], other: [] };
  const remainders = { release: { blocked: 0, waiting: 0 }, dependabot: { blocked: 0, waiting: 0 } };
  for (const line of model.lines) {
    const repo = line.fork.repo;
    const repository = repos.get(repo);
    if (repository?.group !== "fork") continue;
    const off = pullsPutOff(repo, facts, reads);
    const complete = off || pullsComplete(repo, facts, reads);
    known.set(repo, complete && !off);
    const byUrl = new Map(line.prs.map(({ pr }) => [pr.url, pr]));
    const packages = new Map(repository.dependabot.map(({ pr, package: pkg }) => [pr.url, pkg]));
    for (const door of doorsOf(line, [], complete)) {
      const kind = door.id;
      if (kind === "template") continue;
      for (const { url } of door.prs) {
        const section = sources.get(url);
        if (section) {
          if (complete && kind !== "other") remainders[kind][section]++;
          continue;
        }
        const pr = byUrl.get(url);
        if (pr) objects[kind].push({
          ...dependencyObject(repository, pr, kind === "dependabot" ? packages.get(url) : undefined),
          ...(!complete ? { notRead: true } : off ? { putOff: true } : {}),
        });
      }
    }
  }
  const releases = new Map(releaseQueue(facts, context).all.map((entry) => [entry.pr.url, entry]));
  for (const { repo, name, pr } of releases.values()) {
    const repository = repos.get(repo) ?? { repo, name, group: "unknown" };
    if (repository.group === "unknown" && !sources.has(pr.url)) objects.release.push(sourceObject(repository, pr, "PR"));
  }
  return { objects, known, remainders, releases };
}

/** An issue's title as a row says it, without the "[feat]" or "[bug]" its template puts first. */
const issueWords = (title: string) =>
  plainText(title).trim().replace(/^\[[^\]\n]{1,20}\]\s*(?=\S)/, "");

const PR_DOORS: readonly PrDoor[] = ["release", "dependabot", "other"];
type Named = CauseObject & { name: string; human?: true };
type ProgramHeld = Omit<ProgramObjects, "objects"> & { objects: Record<PrDoor | "issue", Named[]> };
const toRead = (read: ListRead): ProgramRead =>
  read.kind === "capped" ? { kind: "partial" } : read;

/**
 * A program repository's open PRs and issues not held by a Today line, by kind, from its whole list: every issue
 * of osdu-spi-stack, and osdu-spi's human-required ones.
 * A cut label list proves a kind only where a visible label or the branch decides it; otherwise its kinds are partial.
 */
function programObjects(input: Input, r: RepoRow, sources: ReturnType<typeof todaySources>,
  releases: ReadonlyMap<string, ReleasePr>): ProgramHeld {
  const fact = withoutNoise(input.facts.github.data?.repos ?? {}).repos[r.repo];
  const details = input.facts.details.data ?? {};
  const pulls = toRead(openListRead(r.repo, "pulls", input.facts, input.now));
  const issues = toRead(openListRead(r.repo, "issues", input.facts, input.now));
  const objects: ProgramHeld["objects"] = { release: [], dependabot: [], other: [], issue: [] };
  const unproved = new Set<PrDoor | "issue">();
  const packages = new Map(r.dependabot.map(({ pr, package: pkg }) => [pr.url, pkg]));
  for (const pr of pulls.kind === "unread" ? [] : fact?.prs ?? []) {
    if (sources.has(pr.url)) continue;
    if (pr.labelsCut && !releases.has(pr.url)) {
      for (const door of PR_DOORS) unproved.add(door);
      continue;
    }
    const door: PrDoor = releases.has(pr.url) ? "release" : classifyPr(pr) === "dependabot" ? "dependabot" : "other";
    const source = door === "dependabot"
      ? dependencyObject(r, pr, packages.get(pr.url))
      : sourceObject(r, pr, "PR");
    const object = {
      ...source,
      gate: templatePrGate(pr, prFailures(pr, details).failures),
    };
    objects[door].push(object);
    if (r.repo === TEMPLATE_REPO && !pr.draft && !templatePrGateRead(pr)) {
      unproved.add(door);
    }
  }
  for (const issue of issues.kind === "unread" ? [] : fact?.issues ?? []) {
    if (sources.has(issue.url)) continue;
    const human = needsHuman(issue);
    if (human || r.repo !== TEMPLATE_REPO)
      objects.issue.push({
        ...sourceObject(r, issue, "Issue"), what: issueWords(issue.title), ...(human ? { human: true as const } : {}),
      });
    else if (issue.labelsCut) unproved.add("issue");
  }
  const readOf = (kind: PrDoor | "issue"): ProgramRead => {
    const read = kind === "issue" ? issues : pulls;
    return read.kind === "complete" && unproved.has(kind) ? { kind: "partial" } : read;
  };
  return {
    repository: r.repo, name: r.name, home: r.repo === TEMPLATE_REPO ? "engineering" : "environment",
    read: { release: readOf("release"), dependabot: readOf("dependabot"), other: readOf("other"), issue: readOf("issue") },
    objects,
  };
}

/** The supplied situation lines own membership, including folded moves, their sources and the sync engine companions of those sources. */
function canWait(input: Input) {
  const { model, facts, items, lines, now } = input;
  const ids = new Set(lines.flatMap((line) => line.members.flatMap((m) => [m.id, ...m.ids])));
  const sources = todaySources(model, items, lines);
  for (const [issue, pr] of syncCompanions(model)) {
    const section = sources.get(pr);
    if (section) sources.set(issue, section);
  }
  const repos = model.repositories.rows;
  const { objects, known, remainders, releases } = partitionPulls(
    input, new Map(repos.map((repo) => [repo.repo, repo])), sources,
  );
  const program = repos.filter((r) => r.group === "program").map((r) => programObjects(input, r, sources, releases));
  // Only what this sweep read counts now; a list kept from an earlier read is last known.
  const current = (kind: PrDoor | "issue") =>
    program.flatMap((held) => (held.read[kind].kind === "retained" ? [] : held.objects[kind]));
  const piled = (kind: PrDoor) => [...objects[kind], ...current(kind)];
  const releaseRefs = (matches: (release: ReleasePr) => boolean) =>
    piled("release").filter(({ url }) => {
      const release = releases.get(url);
      return release !== undefined && matches(release);
    });
  const unreadPulls = repos.filter((r) => r.group === "fork" && known.get(r.repo) !== true);
  const issues = repos.filter((r) => r.group !== "program").flatMap((r) => Object.values(r.issues).flat()
    .filter((i) => needsHuman(i) && !sources.has(i.url)).map((i) => ({
      ...sourceObject(r, i, "Issue"), ...(pullsPutOff(r.repo, facts, input.reads) ? { putOff: true as const } : {}),
    })));
  const programRepos = new Set(repos.filter((r) => r.group === "program").map((r) => r.name));
  const forksOnly = (names: readonly string[]) =>
    names.filter((name) => !programRepos.has(name.split(":")[0] ?? name));
  const alerts = repos.flatMap((r) => r.alerts.filter((a) => a.reach === "shipped" &&
    !ids.has(`alert:${r.repo}:${a.id}`) && !sources.has(groupUrl(r, a)))
    .flatMap((a) => alertParts(r, a).map(({ id, fix: _, ...part }) => ({
      id, repo: r.repo, fork: r.name, group: r.group, title: a.name, ...part,
      label: a.source === "dependabot" ? "Dependabot" : "Code scanning",
      rule: a.source === "code" && a.rule ? `${a.tool ?? ""}:${a.rule}` : `dependabot:${a.name}`,
      name: `${r.name}: ${a.name}`, url: groupUrl(r, a),
      owner: a.owner, source: a.source,
      ...(readNow(r.reads[a.source]) ? {} : { notRead: true as const }),
    }))));
  const ownAlerts = alerts.filter((a) => a.owner !== "upstream" && !a.notRead);
  const [release, repositories, security]: [TodayPile, TodayPile, TodayPile] = [
    { id: "releases", label: "Release PRs", place: "releases", counts: [
      count("open", "open", piled("release")),
      count("ready", "ready to merge", releaseRefs((r) => r.ready), "ok"),
      count("review", "waiting for review", releaseRefs((r) => !r.ready && r.pr.reviewDecision === "REVIEW_REQUIRED")),
      count("failed", "failing", releaseRefs((r) => r.real.length > 0), "bad"),
    ], notRead: repos.filter((r) => !facts.github.data?.repos[r.repo] || known.get(r.repo) === false)
      .map((r) => `${r.name}: release PRs`) },
    { id: "repositories", label: "Repositories", place: "engineering", counts: [
      count("issues", "human-required issues", [...issues, ...current("issue").filter(({ human }) => human)]),
      count("changes", "chore PRs", piled("other")),
      count("dependabot", "Dependabot bumps", piled("dependabot")),
    ], notRead: repos.flatMap((r) => [
      ...(!facts.github.data?.repos[r.repo] ? [`${r.name}: issues and PRs`] : []),
      ...(r.unreadIssues ? [`${r.name}: ${r.unreadIssues} issues`] : []),
      ...(r.unreadPrs ? [`${r.name}: ${r.unreadPrs} PRs`] : []),
    ]) },
    { id: "security", label: "Security", place: "security", counts: [
      count("vulnerabilities", "critical or high", ownAlerts.filter((a) => a.source === "dependabot")),
      count("code-scanning", "code scanning", ownAlerts.filter((a) => a.source === "code")),
    ], notRead: repos.flatMap((r) => [
      ...(r.reads.dependabot !== "complete" ? [`${r.name}: vulnerabilities`] : []),
      ...(r.reads.code !== "complete" ? [`${r.name}: code scanning`] : []),
    ]) },
  ];
  // A finish counts only from a past-PR read fresh in this sweep; one kept from an earlier read clears nothing.
  const finished = facts.github.error !== undefined ? [] : repos.filter((r) => r.group === "program").flatMap((r) => {
    const read = facts.github.data?.programReads?.[r.repo]?.pastPrs;
    if (!read || read.failure !== undefined) return [];
    return (facts.github.data?.repos[r.repo]?.pastPrs ?? []).filter((pr) => pr.mergedAt || pr.closedAt).map(({ url }) => url);
  });
  return {
    canWait: [release, repositories, security],
    causes: { ...canWaitCauses(
      { ...objects, issue: issues, alert: alerts },
      { release: forksOnly(release.notRead), dependabot: unreadPulls.map(({ name }) => name),
        other: unreadPulls.map(({ name }) => name),
        issue: [...forksOnly(repositories.notRead), ...unreadPulls.filter(({ repo }) =>
          pullsPutOff(repo, facts, input.reads)).map(({ name }) => name)], alert: security.notRead },
      remainders,
      now,
      program,
    ), ...(finished.length ? { finished } : {}) },
  };
}

function moving(input: Input): TodayMoving[] {
  const { model, now, context } = input;
  const flights = input.flights ?? todayInFlight(model, input.items, now, context, input);
  const running = new Map(
    input.fleet?.stations.flatMap((station) =>
      station.inProgress.map((fork) => [`${station.id}:${fork}`, station.id] as const),
    ) ?? [],
  );
  const rows: TodayMoving[] = flights.map(
    ({ line, member }) => {
      const station = member.station && member.station !== "template"
        ? running.get(`${member.station}:${member.fork}`)
        : undefined;
      return {
        id: member.id,
        label: member.fork,
        place: member.home === "engineering" ? "engineering" : "line",
        time: "Now",
        count: 1,
        names: [member.fork],
        noun:
          member.station === "upstream"
            ? "Upstream sync"
            : member.station === "sync"
              ? "Sync PR"
              : member.station === "integration"
                ? "Integration PR"
                : member.station === "template"
                  ? "Template sync"
                  : (line.what ?? line.headline),
        ...(station ? { station } : {}),
        ...(line.detail ? { detail: line.detail } : {}),
        what: line.headline,
        fork: member.fork,
        ...(member.primary ? { link: member.primary } : {}),
        ...(member.age ? { age: member.age } : {}),
        notRead: member.evidence.notRead,
      };
    },
  );
  const lanes = model.lines.filter((line) =>
    line.stations.some(
      (station) =>
        station.id === "lane" &&
        stationSubstateOf(station, line, input.facts) === "in-progress",
    ),
  );
  if (lanes.length)
    rows.push({
      id: "lanes",
      label: "Lanes",
      place: "line",
      time: "Now",
      count: lanes.length,
      names: lanes.map((line) => line.fork.id),
      noun: "Environment lane",
      station: "environment",
    });
  const stations = {
    upstream: { noun: "Upstream sync", place: "upstream" },
    sync: { noun: "Sync PR", place: "line" },
    integration: { noun: "Integration PR", place: "line" },
    main: { noun: "Main", place: "line" },
  } as const;
  for (const figure of input.fleet?.stations ?? []) {
    const words = stations[figure.id];
    if (!words) continue;
    for (const fork of figure.inProgress) {
      if (rows.some((row) => row.station === figure.id && row.names.includes(fork)))
        continue;
      rows.push({
        id: `${figure.id}:${fork}`,
        label: words.noun,
        place: words.place,
        time: "Now",
        count: 1,
        names: [fork],
        noun: words.noun,
        station: figure.id,
        fork,
      });
    }
  }
  const run = model.stack.inflight?.run;
  if (run) {
    const kind = run.kind.charAt(0).toUpperCase() + run.kind.slice(1);
    rows.push({ id: "environment", label: kind, place: "environment", time: "Now",
      count: 1, names: [kind], noun: kind, station: "environment" });
  }
  const at = model.template.nextSync;
  if (at && Date.parse(at) > now.getTime()) rows.push({ id: "template", label: "Template sync", place: "engineering",
    time: stamp(at, now, context) ?? at, at, count: model.rollout?.schedule.templateOpens ?? 0,
    names: model.rollout?.forks.filter((f) => !f.onTarget && !f.pr).map((f) => f.service) ?? [],
    noun: "Template sync", station: "template" });
  const next = model.upstream.schedule.upstream;
  const tried = model.upstream.forks.filter(({ syncBlocked }) => !syncBlocked).map(({ service }) => service);
  if (next && Date.parse(next) > now.getTime()) rows.push({ id: "sync", label: "Upstream sync", place: "upstream",
    time: stamp(next, now, context) ?? next, at: next, count: tried.length,
    names: tried, noun: "Upstream sync", station: "upstream" });
  const inFlight = rows.filter((row) => !row.at);
  const scheduled = rows.filter((row) => row.at)
    .sort((a, b) => Date.parse(a.at as string) - Date.parse(b.at as string))
    .slice(0, 3);
  return [...inFlight, ...scheduled];
}

const OUTCOMES = Object.freeze([
  ["empty", "nothing new", "neutral"], ["occupied", "new PRs", "neutral"],
  ["done", "merged", "ok"], ["waiting", "waiting for approval", "warn"],
  ["broken", "failed", "bad"],
  ["due", "sync due", "neutral"], ["running", "running", "neutral"],
  ["no-run", "no run yet", "neutral"], ["unknown", "effect unknown", "neutral"],
  ["not-read", "not read", "neutral"],
] as const);

/** Summarises the existing since window; unread histories retain the item's evidence vocabulary. */
export function todayHistory(model: Model, facts: Facts, since: Since | undefined, now: Date): TodayHistory {
  const from = since?.from ?? new Date(now.getTime() - 86_400_000).toISOString();
  const to = since?.asOf ?? model.sweptAt ?? now.toISOString();
  return { basis: since?.basis ?? "fallback", from, ...(since?.asOf ? { asOf: since.asOf } : {}),
    rows: ([ ["sync", "Sync Upstream", "line"], ["template", "Sync Template", "engineering"] ] as const)
      .flatMap(([workflow, label, place]) => {
        const slots = since?.rows.find((r) => r.workflow === workflow)?.slots ?? [];
        const evidence = model.lines.map((line) => {
          const slot = slots.find((s) => s.service === line.fork.id);
          return { line, slot, evidence: workflowEvidence(
            model, facts, line.fork.id, workflow, from, to, slot?.state !== "not-read",
          ) };
        });
        const finishedOn = ({ line, evidence: proof }: typeof evidence[number]) =>
          !proof.runsRead ? [] : (facts.runs.data?.[line.fork.repo]?.[workflow] ?? [])
            .filter((run) =>
              run.status === "completed" &&
              Date.parse(run.updatedAt) > Date.parse(from) &&
              Date.parse(run.updatedAt) <= Date.parse(to),
            )
            .map(({ updatedAt }) => updatedAt);
        const at = evidence.flatMap(finishedOn).sort().at(-1);
        if (!at) return [];
        const state = (entry: typeof evidence[number]) => {
          if (!entry.evidence.runsRead) return "not-read";
          const slot = entry.slot?.state ?? "unknown";
          if (slot === "running" || slot === "due") return slot;
          return finishedOn(entry).length ? slot : "no-run";
        };
        return [{ workflow, label, place, at,
          counts: OUTCOMES.flatMap(([outcome, text, tone]) => {
            const matches = evidence.filter((e) => state(e) === outcome);
            const label = outcome === "occupied" && matches.length === 1 ? "new PR" : text;
            return matches.length ? [count(outcome === "broken" ? "failed" : outcome, label,
              matches.map((e) => ({ name: e.line.fork.id, url: "" })), tone)] : [];
          }),
          notRead: evidence.flatMap((e) => e.evidence.notRead),
        }];
      }),
  };
}

export function todaySummary(input: Input) {
  const summary = canWait(input);
  const alert = summary.causes.rows.find(({ id }) => id === "alert");
  if (alert) {
    const { alerts, unread } = classify({
      model: input.model,
      facts: input.facts,
      reads: input.reads ?? {},
      context: input.context,
      now: input.now,
    });
    const open = (id: "spi" | "upstream", of: "critical" | "high") =>
      alerts.filter(({ lane, severity }) => lane === id && severity === of).length;
    const spi = open("spi", "high");
    const upstream = open("upstream", "high");
    // A group in SPI code stays whole in this row, its criticals too.
    const split = [spi, spi + open("spi", "critical")]
      .map((n) => ({ spi: n, upstream }))
      .find((lanes) => lanes.spi + lanes.upstream === alert.count);
    if (split && !unread.length) alert.split = split;
  }
  return { ...summary, moving: moving(input), history: todayHistory(input.model, input.facts, input.since, input.now) };
}
