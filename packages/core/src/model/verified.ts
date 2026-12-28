// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PastPrFact, RunFact } from "../facts.js";
import { classifyPr } from "./attribution.js";
import type { LineModel } from "./lines.js";
import type { RolloutModel } from "./rollout.js";

/** A fork's newest template merge into main; one into any other branch says nothing about main. */
export function latestTemplateMerge(
  past: readonly PastPrFact[] | undefined,
  since?: number,
): PastPrFact | undefined {
  return (past ?? [])
    .filter(
      (pr) =>
        pr.mergedAt &&
        pr.base === "main" &&
        classifyPr(pr) === "template" &&
        (since === undefined || Date.parse(pr.mergedAt) >= since),
    )
    .sort((a, b) => Date.parse(b.mergedAt as string) - Date.parse(a.mergedAt as string))[0];
}

function green(run: RunFact | undefined): boolean {
  return run?.status === "completed" && run.conclusion === "success";
}

// Forks verified on the target template revision (PS-09, PS-18): on the target, with a green main
// run on the recorded merge SHA. A path-filtered merge settles a fork but is never counted here.
export function verifiedForks(lines: readonly LineModel[], rollout?: RolloutModel): number {
  if (rollout) {
    return rollout.forks.filter(
      (fork) =>
        fork.onTarget && fork.settle?.state === "settled" && fork.settle.how === "green",
    ).length;
  }
  return lines.filter((line) => {
    const merge = latestTemplateMerge(line.past);
    return (
      line.template.behind === 0 &&
      green(line.mainRun) &&
      merge?.mergeSha !== undefined &&
      line.mainRun?.sha === merge.mergeSha
    );
  }).length;
}
