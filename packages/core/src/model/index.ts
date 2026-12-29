// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

export { workflowFailure } from "./workflow-failure.js";
export { alertReads } from "./read-freshness.js";
export { DEFERRED_READ, deferredRead } from "@spi-code/contracts";
export { readsPutOff } from "../upstream/source-read.js";

import { isStoppedFork } from "@spi-code/contracts";
import { mainRepairRead } from "../collect/main-repair.js";
import { LANE_DEPLOYMENT_PAGE, type ServiceDef, TEMPLATE_REPO } from "../config.js";
import type { CoreContext } from "../context.js";
import type { DeploymentFact, DeploymentRead, Facts } from "../facts.js";
import { classifyPr } from "./attribution.js";
import { toolchainCampaigns } from "./campaigns.js";
import type { DismissEntry } from "./dismiss.js";
import { borrowOf, releaseOf } from "./borrow.js";
import { type LaneLoad, laneLoad } from "./lanes.js";
import { buildLine, type LineModel, upstreamStation } from "./lines.js";
import { withoutNoise } from "./noise.js";
import { buildQueue, type Queue } from "./queue.js";
import { inFlightReadFresh, mainRunsRead, openListRead, readLately } from "./read-freshness.js";
import { buildRadar, predictAll, type RadarModel } from "./radar.js";
import { predictNextSync } from "./next-sync.js";
import { buildRepos, type ReposModel } from "./repos.js";
import { buildRollout, type RolloutModel } from "./rollout.js";
import { campaignFrom, detailsRead } from "./rollout-stop.js";
import { pastHistory } from "./settled.js";
import { buildStack, heldText, type StackModel, upgradeNext } from "./stack.js";
import { stationSubstateOf } from "./substate.js";
import {
  buildTemplate,
  effectiveTemplateTarget,
  type TemplateModel,
  templateMarkerRead,
} from "./template.js";
import { templateProofKey, templateReadCurrent } from "./template-proof.js";
import { buildUpstream, type UpstreamModel } from "./upstream.js";
import { latestTemplateMerge, verifiedForks } from "./verified.js";
import { buildWork, type WorkModel } from "./work.js";
import type { SweepReads } from "../sweep/index.js";
import { nextSyncReads } from "../upstream/classify.js";

export interface ForkDeployments {
  fork: string;
  read: DeploymentRead;
  deployments: readonly DeploymentFact[];
}

export interface Model {
  measured: boolean;
  sweptAt?: string;
  // When GitLab was last read; it is read less often than the sweep.
  upstreamAt?: string;
  stack: StackModel;
  forkDeployments: ForkDeployments[];
  lines: LineModel[];
  stoppedForks: string[];
  planned: { service: ServiceDef; exists: boolean }[];
  template: TemplateModel;
  queue: Queue;
  // What the next Sync Upstream does with the queued commits, per fork.
  radar: RadarModel;
  // Every open PR and issue per repository, including work that sits on no line.
  work: WorkModel;
  // The same, with security alerts, sorted by who can fix each item.
  repositories: ReposModel;
  // Forks holding a lane on the shared environment, against the paced buttons' cap.
  lanes: LaneLoad;
  // osdu-spi main on its way to the fleet, while main carries what a fork lacks.
  rollout?: RolloutModel;
  // Each fork's way from upstream to main, and the plan that drives the syncs.
  upstream: UpstreamModel;
  // Checks the built-in noise rules took out of PR state, by rule id.
  noise: Record<string, number>;
}

// Pure: the same facts and clock always give the same model, so every region
// and every tool counts the same things.
export function buildModel(
  facts: Facts,
  now: Date | undefined = undefined,
  opts: {
    dispatched?: Record<string, string>;
    pressed?: Record<string, string>;
    dismissed?: readonly DismissEntry[];
    reads?: SweepReads;
    rolloutPhaseEvidence?: boolean;
    /** Keep a rollout every fork has finished. */
    rolloutKept?: boolean;
  } = {},
  context: CoreContext,
): Model {
  now ??= context.clock.now();
  const { forks, planned } = context.fleet;
  const { repos, ignored } = withoutNoise(facts.github.data?.repos ?? {});
  const details = facts.details.data ?? {};
  const stack = buildStack(
    repos[context.stackRepo],
    facts.lifecycle.data,
    now,
    { reset: context.words === "app" },
  );
  const next = upgradeNext(
    repos[context.stackRepo]?.prs ?? [],
    stack.latest,
    openListRead(context.stackRepo, "pulls", facts, now).kind,
    stack.declared,
  );
  if (next) stack.next = next;
  const templateRepo = repos[TEMPLATE_REPO];
  const templateTarget = effectiveTemplateTarget(
    templateRepo,
    facts.template.data,
    opts.reads?.github,
    opts.reads?.template,
  );
  const predictions = predictAll(facts.radar.data, context);
  const lines = forks.map((fork) =>
    buildLine({
      fork,
      repo: repos[fork.repo],
      runs: facts.runs.data?.[fork.repo],
      runsFresh: inFlightReadFresh("runs", fork.repo, facts, opts.reads),
      upstream: facts.upstream.data?.[fork.id],
      compares: facts.template.data?.compares ?? {},
      targets: facts.template.data?.targets ?? {},
      templateHead: templateRepo?.head,
      templateTarget,
      templateMarkerRead: templateMarkerRead(
        opts.reads?.github,
        fork.repo,
        repos[fork.repo]?.marker,
        facts.template.data?.syncs !== undefined,
      ),
      dispatchedAt: opts.dispatched?.[fork.repo],
      details,
      stack,
      radar: predictions[fork.id],
      now,
    }, context),
  );
  const radar = buildRadar(predictions, lines, facts.radar.data);
  const scheduleRead = forks.every(
    ({ repo }) =>
      repos[repo]?.syncCrons !== undefined &&
      inFlightReadFresh("github", repo, facts, opts.reads),
  );
  const template = buildTemplate(templateRepo, facts.template.data, lines, {
    syncCrons: scheduleRead
      ? [...new Set(forks.flatMap((f) => repos[f.repo]?.syncCrons ?? []))]
      : undefined,
    now,
    details,
    target: templateTarget,
    reads: opts.reads,
  });
  if (facts.template.data?.syncs) {
    const githubRecords = opts.reads?.github;
    const repoReadAt = Object.fromEntries(
      forks.flatMap(({ repo }) => {
        const records = opts.reads?.github?.filter(
          (record) => record.object === repo || (record.source === "github" && record.object === "github"),
        );
        if (!records?.length) return [];
        const at = records
          .map((record) => record.observedAt)
          .sort((a, b) => Date.parse(b) - Date.parse(a))[0] as string;
        return [[repo, at]];
      }),
    );
    template.nextSyncProjection = predictNextSync({
      head: template.head,
      headRead: templateMarkerRead(opts.reads?.github, TEMPLATE_REPO, template.head?.sha),
      facts: facts.template.data,
      repos,
      ...(githubRecords
        ? {
            repoReads: Object.fromEntries(
              forks.map(({ repo }) => [
                repo,
                templateMarkerRead(githubRecords, repo, "read"),
              ]),
            ),
            runReads: Object.fromEntries(
              forks.map(({ repo }) => [repo, inFlightReadFresh("runs", repo, facts, opts.reads)]),
            ),
          }
        : {}),
      repoReadAt,
      rows: template.rows,
      runs: facts.runs.data,
      fleet: forks,
      now,
    });
  }
  const repositories = buildRepos({
    repos,
    facts,
    now,
    filters: facts.radar.data?.filters,
    synced: facts.template.data?.synced,
    reads: opts.reads,
  }, context);
  const effective = { target: template.target, history: template.history, ahead: template.ahead };
  const history = Object.fromEntries(
    forks.map(({ repo }) => [
      repo,
      pastHistory(facts.github.data, opts.reads?.github, repo, repos[repo]?.pastPrs),
    ]),
  );
  const borrows = Object.fromEntries(template.rows.map((row) => {
    const merge = template.target
      ? latestTemplateMerge(
          history[row.repo]?.rows,
          Date.parse(campaignFrom(template.target.at, facts.rolloutStops, facts.rolloutCampaign)),
        )
      : undefined;
    return [row.repo, borrowOf({
      row,
      repo: repos[row.repo],
      facts: facts.template.data,
      templateHead: template.head?.sha,
      mergeSha: merge?.mergeSha,
      pushSha: latestTemplateMerge(history[row.repo]?.rows)?.mergeSha,
      reads: opts.reads?.template,
    })];
  }));
  const lanes = laneLoad({
    repos,
    runs: facts.runs.data,
    prsRead: !!facts.github.data,
    dispatched: opts.dispatched,
    pressed: opts.pressed,
    borrows,
  }, context);
  const upstream = buildUpstream({
    lines,
    radar,
    runs: facts.runs.data,
    ...(facts.radar.data ? { queued: facts.radar.data.services } : {}),
    lanes,
    ordering: context.rollout?.ordering,
    held: heldText(stack),
    sources: Object.fromEntries(forks.map((fork) => [
      fork.id,
      { issues: repos[fork.repo]?.issues ?? [], ...nextSyncReads(facts, opts.reads, fork) },
    ])),
    now,
  });
  const rollout = buildRollout({
    template,
    lines,
    runs: facts.runs.data,
    lanes,
    ordering: context.rollout?.ordering,
    held: heldText(stack),
    ...(stack.deployable.state === "no"
      ? (() => {
          const since =
            stack.inflight?.run.createdAt ??
            (stack.maintenance.state === "set" ? stack.maintenance.since : undefined);
          return since ? { heldSince: since } : {};
        })()
      : {}),
    upstream: upstream.schedule,
    borrows,
    ...(facts.rolloutStops ? { stops: facts.rolloutStops } : {}),
    ...(facts.rolloutCampaign ? { campaign: facts.rolloutCampaign } : {}),
    details,
    detailRead: detailsRead(opts.reads?.details),
    kept: opts.rolloutKept,
    phaseEvidence: opts.rolloutPhaseEvidence
      ? {
          autoMerge: (pr) => {
            const proof = facts.template.data?.proofs?.[templateProofKey(pr.repo, pr.number)];
            return proof?.headSha === pr.headSha &&
              templateReadCurrent(opts.reads?.template, proof.reads.pull)
              ? proof.autoMerge
              : undefined;
          },
          repoRead: (repo) => inFlightReadFresh("github", repo, facts, opts.reads) &&
            templateMarkerRead(opts.reads?.github, repo, "read", true, false),
          // A pull request whose labels were cut may be a template one no list names as such.
          openRead: (repo) => !repos[repo]?.prs.some((pr) => pr.labelsCut && classifyPr(pr) !== "template"),
          pastRecent: (repo) => !opts.reads || readLately(now, history[repo]?.at),
        }
      : undefined,
    prsRead: Object.fromEntries(
      forks.map(({ repo }) => [
        repo,
        inFlightReadFresh("github", repo, facts, opts.reads) &&
          templateMarkerRead(opts.reads?.github, repo, "read") &&
          !repos[repo]?.prsUnread,
      ]),
    ),
    runsRead: Object.fromEntries(
      forks.map(({ repo }) => [repo, inFlightReadFresh("runs", repo, facts, opts.reads)]),
    ),
    mainRead: Object.fromEntries(
      forks.map(({ repo }) => [repo, mainRunsRead(repo, facts, now, opts.reads)]),
    ),
    repairs: Object.fromEntries(forks.map(({ repo }) => [repo, {
      head: repos[repo]?.head?.sha,
      read: facts.github.error === undefined && !!history[repo]?.read && mainRepairRead(opts.reads?.runs, repo),
    }])),
    historyRead: Object.fromEntries(forks.map(({ repo }) => [repo, !!history[repo]?.read])),
    past: Object.fromEntries(forks.map(({ repo }) => [repo, history[repo]?.rows])),
    releases: Object.fromEntries(
      forks.map(({ repo }) => [repo, releaseOf({
        repo: repos[repo],
        facts: facts.template.data,
        target: effective,
        githubRead: templateMarkerRead(opts.reads?.github, repo, "read"),
        reads: opts.reads?.template,
      })]),
    ),
    pressed: opts.pressed,
    now,
  }, context);
  template.verified = rollout
    ? verifiedForks(lines, rollout)
    : template.target
      ? verifiedForks(lines)
      : 0;
  const campaigns = toolchainCampaigns(radar);
  for (const line of lines) {
    const shared = new Set(
      campaigns.filter((campaign) =>
        campaign.forks.length - (campaign.possible?.length ?? 0) >= 2 &&
        campaign.forks.includes(line.fork.id) && !campaign.possible?.includes(line.fork.id),
      ).map((c) => c.fact),
    );
    if (shared.size === 0) continue;
    line.stations = line.stations.map((station) =>
      station.id === "upstream"
        ? upstreamStation(line, predictions[line.fork.id]?.certain, shared)
        : station,
    );
  }
  const queue = buildQueue({
    stack,
    lines,
    template,
    rollout,
    repos,
    runs: facts.runs.data,
    runsFailed: !!facts.runs.error,
    details,
    approvals: facts.approvals.data,
    radar,
    forks: upstream.forks,
    repositories,
    ...(facts.serviceRuns?.[TEMPLATE_REPO] ? { templateRuns: facts.serviceRuns[TEMPLATE_REPO] } : {}),
    dismissed: opts.dismissed ?? [],
    stale: new Set([TEMPLATE_REPO, context.stackRepo].filter((repo) =>
      ["retained", "unread"].includes(openListRead(repo, "pulls", facts, now).kind))),
    now,
  }, context);
  return {
    measured: facts.github.data !== undefined,
    sweptAt: facts.sweep?.at,
    upstreamAt: facts.upstream.at,
    stack,
    forkDeployments: forks.map(({ id, repo }) => {
      const deployments = repos[repo]?.deployments ?? [];
      const legacyRead = deployments.length >= LANE_DEPLOYMENT_PAGE ? "capped"
        : deployments.length > 0 ? "complete" : "unread";
      return { fork: id, read: repos[repo]?.deploymentRead ?? legacyRead, deployments };
    }),
    lines,
    stoppedForks: lines
      .filter((line) =>
        isStoppedFork(
          line.stations.map((station) => ({
            id: station.id,
            substate: stationSubstateOf(station, line, facts),
          })),
        ),
      )
      .map((line) => line.fork.id),
    planned: planned.map((service) => ({
      service,
      exists: facts.github.data?.planned[service.id] ?? false,
    })),
    template,
    queue,
    radar,
    work: buildWork(repos, context),
    repositories,
    lanes,
    ...(rollout ? { rollout } : {}),
    upstream,
    noise: ignored,
  };
}
