// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutFork, RolloutModel } from "./rollout.js";
import { pastCovers } from "./settled.js";
import { carriesTemplateTarget, templatePosition } from "./template.js";
import { latestTemplateMerge } from "./verified.js";

/** What one read proves about a fork on a rollout's commit. */
export function forkFacts(
  fork: RolloutFork, model: RolloutModel, { commit }: { commit: { sha: string; at: string; label: string } },
) {
  const data = fork.phaseEvidence;
  const template = {
    target: commit,
    history: model.phaseEvidence?.history ?? [],
    ahead: model.phaseEvidence?.ahead,
  };
  const pos = templatePosition(template, data?.mainMarker);
  const on = carriesTemplateTarget(template, data?.mainMarker);
  const open = data?.prsRead || data?.repoRead ? data.pr : undefined;
  const pr = data?.prsRead ? open : undefined;
  const prPos = templatePosition(template, pr?.headMarker);
  const offered = carriesTemplateTarget(template, open?.headMarker);
  const merge = data?.latestMerge;
  const since = Date.parse(commit.at);
  const campaign = merge && Date.parse(merge.at) >= since ? merge : undefined;
  const latest = latestTemplateMerge(data?.past, since);
  const historyRead = pastCovers(data?.past, since) && (!!campaign || !latest);
  const settlement = campaign && (fork.settle ?? data?.latestSettlement);
  // What else of the fork was cut, or what its next sync will do, says nothing about a merge main carries.
  const landed = on && historyRead && !!campaign;
  const prediction = data?.nextSync;
  const mirror = fork.skip === "mirror";
  // An open pull request on the commit puts a reverted fork back among those still to merge.
  const reverted = !mirror && pos !== undefined && !on && !offered && historyRead &&
    !!campaign && carriesTemplateTarget(template, latest?.templateCommit);
  const prsRead = data?.prsRead || (data?.openRead && !data.pr);
  const membershipRead = landed || reverted || (pos !== undefined && prsRead &&
    (!pr || prPos !== undefined) && historyRead && prediction !== "unknown" && prediction !== "stale");
  const member = mirror ? "out" :
    !membershipRead ? "not-read" :
    (!!pr && offered) || (on && campaign) || reverted ? "in" :
    prediction === "nothing" || (on && prediction === "stage") ? "out" : "in";
  return { fork, data, pos, on, campaign, historyRead, settlement, member } as const;
}
