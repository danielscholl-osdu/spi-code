// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceHome, ServiceView } from "@spi-code/contracts";
import { GITLAB_HOST } from "../../config.js";
import type { CoreContext } from "../../context.js";
import type { Facts, ForkRuns, RepoAlerts } from "../../facts.js";
import type { Model } from "../../model/index.js";
import type { LineModel } from "../../model/lines.js";
import { openAlerts } from "../../model/read-freshness.js";
import type { Forming } from "../../model/releases.js";
import type { QueueItem } from "../../model/queue.js";
import type { UpFork } from "../../model/upstream.js";
import type { SweepReads } from "../../sweep/index.js";
import type { todayFleet } from "../fleet.js";
import type { FocusItem } from "../index.js";
import { todayInFlight, type TodayLine } from "../lines.js";
import { doorsOf, forkReads, stationsOf } from "../service-home.js";
import { classifyUpstream, type UpstreamFork, type UpstreamMember } from "../../upstream/classify.js";
import { emptySyncRuns } from "../since.js";
import type { TodayMoving } from "../today-summary.js";
import { backlogSection, type Causes } from "./after.js";
import { automation, withChecks } from "./automation.js";
import { type ForkEvidence, forkEvidence } from "./evidence.js";
import { type FlowEnvironment, serviceFlow } from "./flow.js";
import { forkMembers, statusSums } from "./members.js";
import { serviceSections } from "./overview.js";
import { backlogRow, movingRow, needRow } from "./present.js";
import type { Requests } from "./requests.js";
import { runsPage } from "./runs.js";
import { securityPage } from "./security.js";
import { type MergedSync, mergedSyncs, openSync, type SyncQueue, syncQueue } from "./sync-queue.js";
import { upstreamPage } from "./upstream.js";
import { workPage } from "./work.js";

type Source = {
  model: Model;
  facts: Facts;
  reads: SweepReads;
  now: Date;
  context: CoreContext;
  lines: readonly TodayLine[];
  items: readonly FocusItem[];
  homes: ReadonlyMap<string, ServiceHome>;
  fleet: Pick<ReturnType<typeof todayFleet>, "environment">;
  environment: FlowEnvironment;
  moving: readonly Pick<TodayMoving, "place" | "at" | "fork">[];
  causes: Causes;
  /** What the open release PRs would release. */
  forming?: Forming;
};

export type ViewInput = Pick<Source, "model" | "facts" | "reads" | "now" | "fleet" | "environment" | "forming"> & {
  fork: string;
  line: LineModel;
  upFork: UpFork;
  home: ServiceHome;
  queue: readonly QueueItem[];
  runs: ForkRuns | undefined;
  /** When the next Sync Upstream runs. */
  schedule: string | undefined;
  /** The template commit the rollout brings. */
  target: string | undefined;
  sources: ReturnType<typeof forkReads>;
  evidence: ForkEvidence;
  requests: Requests;
  alerts: RepoAlerts;
  /** The fork on the Upstream place, its part of the place's one classification, and that whole. */
  place: ReturnType<typeof classifyUpstream>;
  at: UpstreamFork;
  changes: readonly UpstreamMember[];
  syncs: readonly MergedSync[];
  waits: SyncQueue;
  templateRunning: boolean;
  /** What the page's rows open. */
  shown: ReadonlySet<string>;
};

// What an unread source can hide, as Today's own counts have it: these can hide no Blocked row.
const HIDES_NO_BLOCKED: ReadonlySet<string> = new Set(["upstream radar", "approvals", "security"]);

/** Each fork's page: its flow and its Overview, in Today's words. */
export function serviceViews(source: Source): Map<string, ServiceView> {
  const { model, facts, reads, homes, lines } = source;
  const flown = todayInFlight(model, source.items, source.now, source.context, source)
    .map(({ line, member }) => ({ ...line, members: [member], forks: [member.fork], status: [{ n: 1, word: "running" }] }));
  const place = classifyUpstream(source);
  const empty = emptySyncRuns(model, facts, source.now, reads);
  return new Map(model.lines.flatMap((line): [string, ServiceView][] => {
    const { id: fork, repo } = line.fork;
    const sweep = homes.get(fork);
    const upFork = model.upstream.forks.find(({ service }) => service === fork);
    const at = place.forks.find(({ id }) => id === fork);
    if (!sweep || !upFork || !at) return [];
    const own = forkReads(facts, reads, line);
    const evidence = forkEvidence(source, line, own);
    const sources = { ...own, runs: evidence.runs };
    const { requests } = evidence;
    const home = evidence.pulls === own.pulls && evidence.runs === own.runs ? sweep : {
      ...sweep,
      stations: stationsOf(source, line, upFork, sweep.overview, evidence.pulls, sources.runs, sources.upstream),
      doors: doorsOf(line, sweep.overview, evidence.pulls),
    };
    const members = forkMembers(lines, fork, evidence, requests.finished);
    const active = new Set(members.map(({ id }) => id));
    const flights = forkMembers(flown, fork, evidence, requests.finished).filter(({ id }) => !active.has(id));
    const changes = place.members.filter((member) => member.fork === fork);
    const fact = facts.upstream.data?.[fork];
    const syncs = mergedSyncs(requests, line, fact?.syncRange, facts.syncRanges?.[fork], reads.upstream, facts.github.data?.repos[repo]?.upstreamSha?.sha);
    const waits = syncQueue(at, changes, upFork, fact, syncs, openSync(requests, line, upFork), reads.upstream);
    const input: ViewInput = {
      ...(source.forming ? { forming: source.forming } : {}),
      model, facts, reads, now: source.now, fleet: source.fleet, environment: source.environment,
      fork, line, upFork, home, queue: model.queue.items,
      runs: facts.runs.data?.[repo], schedule: model.upstream.schedule.upstream, target: model.rollout?.target.sha,
      place, at, changes, syncs, waits,
      sources, evidence, requests, alerts: openAlerts(evidence.alerts),
      templateRunning: source.moving.some((row) => row.place === "engineering" && !row.at && row.fork === fork),
      shown: new Set([...members, ...flights].flatMap(({ member }) => member?.primary?.url ?? [])),
    };
    const needs = serviceSections(input, members);
    const work = automation(input, needs, flights);
    const { section, targets } = work;
    const backlog = backlogSection(input, source.causes);
    const moving = withChecks(section, backlog.checks);
    const sections = moving ? [...needs, moving] : needs;
    const unread = evidence.gaps;
    const after = backlog.section ? [backlog.section] : [];
    const shown = [...sections.flatMap(({ rows }) => rows), ...after.flatMap(({ rows, held }) => [...rows, ...(held ?? []).flatMap((group) => group.rows)])];
    const cells = serviceFlow(input, members, shown, targets);
    const use = cells.find(({ id }) => id === "environment")?.gap;
    const gaps = use && !unread.some(({ text }) => text === "environment")
      ? [...unread, { id: `${fork}:environment`, text: use }] : unread;
    const sums = statusSums(members);
    const { state, notRead } = source.fleet.environment;
    const hidesBlocked = state === "unread" || unread.some(({ text }) => !HIDES_NO_BLOCKED.has(text));
    const hidesTodo = state === "unread" || !!notRead?.length || unread.length > 0;
    return [[fork, {
      upstream: `https://${GITLAB_HOST}/${line.fork.upstream}`,
      cells,
      chips: { blocked: { n: sums.blocked, atLeast: hidesBlocked }, todo: { n: sums.waiting, atLeast: hidesTodo } },
      gaps,
      runs: runsPage(input, facts.serviceRuns?.[repo], !!facts.runs.error, sections),
      work: workPage(input, members, needs, section),
      security: securityPage(input, needs),
      sync: upstreamPage(input, members, needs, work),
      overview: {
        ...(members.length ? {} : { calm: gaps.length ? "partial" as const : "clear" as const }),
        ...(!members.length && !gaps.length && backlog.holds ? { backlog: backlog.holds } : {}),
        sections: sections.map((own) => ({
          ...own,
          rows: own.rows.map((row) => (backlog.checks.includes(row) ? backlogRow(input, row)
            : own.id === "moving" ? movingRow(input, row, empty) : needRow(input, own.id, row))),
        })),
        after: after.map((own) => ({
          ...own,
          rows: own.rows.map((row) => backlogRow(input, row)),
          ...(own.held ? { held: own.held.map((group) => ({ ...group, rows: group.rows.map((row) => backlogRow(input, row)) })) } : {}),
        })),
      },
    }]];
  }));
}
