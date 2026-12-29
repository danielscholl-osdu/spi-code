// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { matchingSyncRange, verifiedLatestSync } from "../../collect/upstream.js";
import { SYNC_UPSTREAM_CRON, TEMPLATE_REPO } from "../../config.js";
import type { IssueFact, RunFact } from "../../facts.js";
import { cascadeMonitor } from "../../model/cascade-monitor.js";
import { pendingChecks } from "../../model/checks.js";
import { inFlightReadFresh } from "../../model/read-freshness.js";
import { nextFire, toCrons } from "../../model/schedule.js";
import { readRunHistory } from "../../service-runs.js";
import { rangeRead } from "../../upstream/synced.js";
import { plural } from "../../util.js";
import { readOf } from "../read-of.js";
import { classifyRolloutForks } from "../rollout.js";
import type { ServiceCell, ServicePart, ServiceRow, ServiceSection } from "@spi-code/contracts";
import { activeRun, coveredPr, environmentGap, gapOf } from "./flow.js";
import type { ViewInput } from "./index.js";
import type { ForkMember } from "./members.js";
import { CASCADE, FAILED_SYNC, LANE, MAIN, rowOf, TEMPLATE, UPSTREAM } from "./overview.js";

type Target = NonNullable<ServiceCell["target"]>;
export type Work = {
  section?: ServiceSection;
  /** The row a cell opens, by the cell and the word it says of that row's own operation. */
  targets: ReadonlyMap<`${ServiceCell["id"]}:${"Running" | "Waiting"}`, Target>;
  /** The rows of the sync, its pull requests and its cascade. */
  upstream: ReadonlySet<string>;
};

/** The stations of the sync, its pull request and its integration. */
export const STATIONS: ReadonlySet<string | undefined> = new Set(["upstream", "sync", "integration"]);
const QUEUED: ReadonlySet<string> = new Set(["queued", "pending", "requested"]);
const ONE = Object.freeze({ n: 1, atLeast: false });
const running = (): ServiceRow["status"] => [{ count: ONE, word: "running" }];

/** The triangle over a row's number, at the fork's own gap when the page holds one. */
function marked({ fork, evidence }: ViewInput, text: string | undefined): Pick<ServiceRow, "gaps"> {
  if (!text) return {};
  const own = evidence.gaps.find((gap) => text.includes(gap.text));
  return { gaps: [{ id: own?.id ?? fork, text }] };
}

/** Queued or executing on its own; a run this sweep's approvals hold for a person is neither. */
function inFlight({ facts, line, evidence }: ViewInput, run: RunFact): boolean {
  if (run.status !== "in_progress" && !QUEUED.has(run.status)) return false;
  return !evidence.approvals || !facts.approvals.data?.[line.fork.repo]?.some((waiting) =>
    waiting.pr !== null && waiting.id === run.id && waiting.sha === run.sha);
}

/** A run carries its first attempt's start, so a later attempt's comes from the attempt itself. */
function startOf({ facts, line }: ViewInput, run: RunFact): string | undefined {
  const attempt = readRunHistory(facts.serviceRuns?.[line.fork.repo])?.runs
    .find(({ id, attempt }) => id === run.id && attempt === run.attempt);
  return attempt?.startedAt ?? (run.attempt === 1 ? run.createdAt : undefined);
}

const runId = ({ id, attempt }: RunFact) => `automation:run:${id}#${attempt}`;

function runRow(input: ViewInput, run: RunFact, part: typeof CASCADE, cell: "upstream" | "integration" | "main"): ServiceRow {
  const at = startOf(input, run);
  const covers = cell === "main" ? coveredPr(input, run) : undefined;
  const notes = [...(covers ? [{ text: `PR #${covers.number}` }] : []), ...(QUEUED.has(run.status) ? [{ text: "queued" }] : [])];
  return {
    id: runId(run), ...part, tone: "work", what: run.name,
    ...(notes.length ? { notes } : {}),
    status: running(), ...marked(input, gapOf(input, cell, [], ["approvals"])),
    link: { kind: "run", label: run.name, url: run.url },
    ...(at ? { at } : {}),
  };
}

function flightRow(input: ViewInput, entry: ForkMember): ServiceRow {
  const row = rowOf(input, entry, true);
  const pr = input.line.prs.find(({ pr }) => pr.url === row.link?.url)?.pr;
  const checks = pr ? [...new Set(pendingChecks(pr).map(({ name }) => name))] : [];
  const notes = [...(row.notes ?? []), ...(checks.length ? [{ text: checks.join(", ") }] : [])];
  return { ...row, ...(notes.length ? { notes } : {}), ...marked(input, gapOf(input, entry.member?.station)) };
}

/** Main's newest run, unless the failure's own row already says it runs again. */
function mainRun(input: ViewInput, sections: readonly ServiceSection[], flying: readonly ServiceRow[]): RunFact | undefined {
  const run = input.runs?.main[0];
  const retried = [...sections.flatMap(({ rows }) => rows), ...flying].some(({ id, held, status }) =>
    id === `main:${input.fork}` && !held && status.some(({ word }) => word === "running"));
  return run && !retried ? run : undefined;
}

/** The tracking issue as this sweep's own list has it, marked as cascading with nothing stopped. */
function activeIssue({ line, facts, evidence }: ViewInput): IssueFact | undefined {
  if (!evidence.issues || line.cascadeStop || line.cascadePr) return undefined;
  const listed = facts.github.data?.lists?.[line.fork.repo]?.issues.data?.rows;
  const issue = listed ? listed.find(({ number }) => number === line.tracking?.number) : line.tracking;
  return issue?.labels.includes("cascade-active") ? issue : undefined;
}

function activeRow(input: ViewInput, issue: IssueFact): ServiceRow {
  return {
    id: `automation:cascade-active:${issue.number}`, ...CASCADE, tabs: ["upstream"], tone: "work", what: "Cascade marked active",
    status: running(), ...marked(input, gapOf(input, "integration")),
    link: { kind: "issue", label: `Issue #${issue.number}`, url: issue.url },
  };
}

/** The lane deploys the integration: its pull request's branch, or the branch it is made from. */
function integrates({ line, environment }: ViewInput, lane: ServiceRow | undefined): boolean {
  const branch = environment.borrows?.find(({ id }) => lane?.id === `automation:lane:${id}`)?.branch;
  return branch !== undefined && (branch === "fork_integration" || branch === line.cascadePr?.pr.head);
}

/** The one open pull request the lane's branch is proved to be of. */
function lanePr({ line, requests: { pulls } }: ViewInput, branch: string): ServicePart[] {
  const own = line.fork.repo.toLowerCase();
  const found = pulls.whole ? pulls.rows.flatMap(({ pr }) =>
    pr?.head === branch && (pr.headRepo?.toLowerCase() ?? own) === own ? [pr] : []) : [];
  const [only] = found;
  return only?.headRepo && found.length === 1 ? [{ text: `PR #${only.number}` }] : [];
}

function laneRow(input: ViewInput): ServiceRow | undefined {
  const { fork, line, facts, reads, fleet, environment } = input;
  const lane = environment.status?.live?.find((live) => live.fork === fork);
  const { state, notRead } = fleet.environment;
  if (!lane || state === "maintenance" || notRead?.includes(fork) ||
      !inFlightReadFresh("github", line.fork.repo, facts, reads)) return undefined;
  const borrow = environment.borrows?.find(({ id }) => id === lane.id);
  const [link] = borrow?.links ?? [];
  const gap = environmentGap(fleet.environment);
  return {
    id: `automation:lane:${lane.id}`, ...LANE, tone: "work", what: "Deployment",
    ...(borrow?.branch ? { notes: [...lanePr(input, borrow.branch), { text: borrow.branch }] } : {}),
    status: running(), ...(gap ? { gaps: [{ id: `${fork}:environment`, text: gap }] } : {}),
    ...(link ? { link } : { place: "environment" as const }),
    ...(borrow ? { at: borrow.start } : {}),
  };
}

/** The crons come to one time every day. */
function daily(crons: readonly string[]): Pick<ServiceRow, "daily"> {
  const [cron, ...others] = toCrons(crons);
  return cron && !others.length && !cron.dom && !cron.dow && !cron.months && cron.hours.length * cron.minutes.length === 1
    ? { daily: true } : {};
}

function syncScheduled(input: ViewInput, sections: readonly ServiceSection[]): ServiceRow | undefined {
  const { fork, schedule, waits: { behind } } = input;
  const said = sections.some(({ rows }) => rows.some(({ notes }) =>
    notes?.some(({ text, at }) => text === "retries" && at === schedule)));
  if (!schedule || said) return undefined;
  return {
    id: `automation:sync:${schedule}`, part: UPSTREAM.part, icon: UPSTREAM.icon, what: "Sync Upstream", ...daily([SYNC_UPSTREAM_CRON]),
    status: [{ count: behind, word: "behind" }],
    ...marked(input, behind.atLeast ? `${fork}'s upstream` : undefined),
    opens: "upstream", due: schedule,
  };
}

/** The fork's template evidence, and the head it is compared with, are this sweep's. */
function templateRead({ facts, reads, evidence }: ViewInput): boolean {
  // An area's own record stands for all of it; a deferred area's is failed, beside the records it kept.
  const of = ({ object }: { object: string }) => object === TEMPLATE_REPO || object === "github";
  const head = readOf(facts.github, reads.github, of, reads.github?.some(of) ?? false);
  return evidence.template && head.read;
}

/** The fork's part of Today's template figure: none when a pull request brings the change, unset when not proven. */
function toDispatch(input: ViewInput): number | undefined {
  const { model, line, evidence } = input;
  if (evidence.pulls && line.templatePr) return 0;
  if (!templateRead(input) || !model.template.head) return undefined;
  if (!model.rollout) return 0;
  const classified = classifyRolloutForks(model.rollout).find(
    ({ fork }) => fork.repo === line.fork.repo,
  );
  if (classified?.stage === "Not read") return undefined;
  const state = classified?.state;
  if (state === "merged" || state === "not-started") return 0;
  return state === "to-dispatch" && evidence.pulls ? 1 : undefined;
}

function templateScheduled(input: ViewInput, sections: readonly ServiceSection[]): ServiceRow | undefined {
  const { fork, line, facts, reads, now } = input;
  const { repo, mirror } = line.fork;
  const texts = facts.github.data?.repos[repo]?.syncCrons;
  const crons = toCrons(texts);
  if (!texts || crons.length < texts.length || mirror || mirror === null ||
      !inFlightReadFresh("github", repo, facts, reads)) return undefined;
  const fire = nextFire(crons, now);
  const dispatch = sections.some(({ rows }) => rows.some(({ id, deadline }) => id === `rollout:${fork}` && deadline));
  if (fire === undefined || dispatch) return undefined;
  const due = new Date(fire).toISOString();
  const n = toDispatch(input);
  const read = n !== undefined;
  return {
    id: `automation:template:${due}`, ...TEMPLATE, what: "Sync Template", ...daily(texts),
    status: [{ count: { n: n ?? 0, atLeast: !read }, word: "to dispatch" }],
    ...marked(input, read ? undefined : templateRead(input) ? `what ${fork} has to dispatch` : `${fork}'s template`),
    place: "template", due,
  };
}

/** The sync's commits, when the range it merged was read. */
function mergedCommits({ facts, reads, line, now }: ViewInput, number: number): number | undefined {
  const { id, repo, upstream } = line.fork;
  const record = reads.github?.find(({ source, object }) => source === "github" && object === repo);
  const verified = verifiedLatestSync(facts.github.data?.repos[repo], record, facts.github.error !== undefined, now);
  const range = verified.latest?.number === number
    ? matchingSyncRange(verified, facts.upstream.data?.[id]?.syncRange) : undefined;
  return range && rangeRead(reads, upstream, range) === "read" ? range.commits.length : undefined;
}

function cascadeScheduled(input: ViewInput): ServiceRow | undefined {
  const { upFork, runs, now, evidence, sources, line } = input;
  const monitor = cascadeMonitor(upFork, runs, now);
  const covered = monitor && Date.parse(runs?.cascadeReadAt ?? "") >= Date.parse(monitor.merge.at);
  if (!monitor || !covered || line.cascadePr || !evidence.pulls || !evidence.issues || !sources.runs ||
      !(Date.parse(monitor.at) > now.getTime())) return undefined;
  const { number, url, at } = monitor.merge;
  const commits = mergedCommits(input, number);
  return {
    id: `automation:cascade:${monitor.at}`, part: CASCADE.part, icon: CASCADE.icon,
    what: commits === undefined ? "Cascade Integration" : plural(commits, "commit"),
    notes: [{ text: `from sync PR #${number}` }],
    status: [{ count: ONE, word: "waiting" }],
    groups: [{ id: "waits", items: [
      { id: "sync", lead: `Sync PR #${number}`, title: "merged", link: { kind: "pr", label: `PR #${number}`, url }, at },
      { id: "monitor", lead: "Cascade Monitor", title: "next run", at: monitor.at },
    ] }],
    opens: "upstream", due: monitor.at,
  };
}

/** Automation with the pull requests whose checks run after what runs and before what is scheduled. */
export function withChecks(section: ServiceSection | undefined, checks: readonly ServiceRow[]): ServiceSection | undefined {
  if (!checks.length) return section;
  const { rows, ...rest } = section ?? { id: "moving" as const, label: "Automation", rows: [] };
  return { ...rest, rows: [...rows.filter(({ due }) => !due), ...checks, ...rows.filter(({ due }) => due)] };
}

const time = (at: string | undefined) => (at && Number.isFinite(Date.parse(at)) ? Date.parse(at) : Infinity);
const order = (a: ServiceRow, b: ServiceRow) => {
  const [first, second] = [time(a.due ?? a.at), time(b.due ?? b.at)];
  return first === second ? a.id.localeCompare(b.id) : first - second;
};

/** What runs for the fork and then what is scheduled, one row for each operation this sweep proves. */
export function automation(
  input: ViewInput, sections: readonly ServiceSection[], flights: readonly ForkMember[],
): Work {
  const { runs, sources, line } = input;
  const live = (list: readonly RunFact[] | undefined) => (sources.runs ? list ?? [] : []).filter((run) => inFlight(input, run));
  const flying = flights.filter(({ held }) => !held).map((entry) => flightRow(input, entry));
  const main = mainRun(input, sections, flying);
  const syncs = live(runs?.sync).map((run) => runRow(input, run, FAILED_SYNC, "upstream"));
  const cascades = live(runs?.cascade).map((run) => runRow(input, run, CASCADE, "integration"));
  const mains = live(main && [main]).map((run) => runRow(input, run, MAIN, "main"));
  const issue = cascades.length ? undefined : activeIssue(input);
  const active = issue ? [activeRow(input, issue)] : [];
  const waiting = cascadeScheduled(input);
  const lane = laneRow(input);
  const sync = syncScheduled(input, sections);
  const work = [...flying, ...syncs, ...cascades, ...active, ...mains, lane ?? []].flat().sort(order);
  const scheduled = [waiting ?? [], sync ?? [], templateScheduled(input, sections) ?? []].flat().sort(order);
  const rows = [...work, ...scheduled];
  const stationed = new Set(flights.filter(({ member }) => STATIONS.has(member?.station)).map(({ id }) => id));
  const upstream = new Set([
    ...flying.filter(({ id }) => stationed.has(id)), ...syncs, ...cascades, ...active, waiting ?? [], sync ?? [],
    integrates(input, lane) ? lane ?? [] : [],
  ].flat().map(({ id }) => id));

  const targets = new Map<`${ServiceCell["id"]}:${"Running" | "Waiting"}`, Target>();
  const opens = (cell: ServiceCell["id"], row: ServiceRow | undefined) => {
    if (row) targets.set(`${cell}:Running`, { kind: "row", id: row.id });
  };
  const at = (station: string) => flying.filter(({ id }) =>
    flights.some((entry) => entry.id === id && entry.member?.station === station)).sort(order)[0];
  const own = (found: readonly ServiceRow[], run: RunFact | undefined) => found.find(({ id }) => run && id === runId(run));
  const cascade = activeRun(input, "cascade");
  opens("sync", line.syncPr ? at("sync") : own(syncs, activeRun(input, "sync")));
  opens("main", mains[0]);
  opens("integration", line.cascadePr ? at("integration") : cascade ? own(cascades, cascade) : active[0]);
  opens("template", at("template"));
  if (waiting?.due) targets.set("integration:Waiting", { kind: "row", id: waiting.id, until: { at: waiting.due, tab: "upstream" } });
  return { ...(rows.length ? { section: { id: "moving", label: "Automation", rows } } : {}), targets, upstream };
}
