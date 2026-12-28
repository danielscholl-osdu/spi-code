// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CoreContext } from "../context.js";
import type { ForkRuns, RepoFact } from "../facts.js";
import { classifyPr } from "./attribution.js";
import type { ForkBorrow } from "./borrow.js";
import { latestChecks } from "./checks.js";

// The workflow whose PR and main runs borrow the shared environment.
const VALIDATION = "Validation";

export interface LaneInFlight {
  repo: string;
  service: string;
  what: string;
}

// How many forks hold a lane on the shared environment, against the cap a press tops up to.
export interface LaneLoad {
  // Null when no cap is set: the fleet buttons act on every eligible fork, as before pacing.
  cap: number | null;
  capFrom?: "RIB_SPI_LANES" | "rollout";
  inflight: LaneInFlight[];
  // What the rib has not read yet, so it cannot count lanes; a paced press starts nothing.
  unread?: string;
  // Forks whose cascade runs now: no lane yet, but a green one opens a Sync to Main that borrows.
  claims?: LaneInFlight[];
  // Forks that may hold a lane no read showed: their open pull requests or those checks were cut.
  cut?: string[];
}

export function laneCap(context: CoreContext): Pick<LaneLoad, "cap" | "capFrom"> {
  const override = context.paths.lanesOverride;
  if (override) return { cap: override, capFrom: "RIB_SPI_LANES" };
  const lanes = context.rollout?.lanes;
  return lanes ? { cap: lanes, capFrom: "rollout" } : { cap: null };
}

// One entry per fork: a Sync Template run in flight or dispatched, an open PR whose
// head Validation run has not concluded, a main Validation run, or a press the sweep
// has not seen land yet.
export function laneLoad(input: {
  repos: Record<string, RepoFact>;
  runs: Record<string, ForkRuns> | undefined;
  prsRead: boolean;
  dispatched?: Record<string, string>;
  pressed?: Record<string, string>;
  // A template PR or merge proved not to borrow holds no lane while its Validation runs.
  borrows?: Record<string, ForkBorrow>;
}, context: CoreContext): LaneLoad {
  const inflight: LaneInFlight[] = [];
  const claims: LaneInFlight[] = [];
  const cut: string[] = [];
  for (const fork of context.fleet.forks) {
    const runs = input.runs?.[fork.repo];
    const borrow = input.borrows?.[fork.repo];
    const repo = input.repos[fork.repo];
    // fork_upstream builds core only and never borrows the environment.
    const borrowing = (repo?.prs ?? []).filter(
      (pr) =>
        pr.base !== "fork_upstream" && !(borrow?.pr === false && classifyPr(pr) === "template"),
    );
    const pending = borrowing.find((pr) =>
      latestChecks(pr.checks).some((c) => c.workflow === VALIDATION && c.status !== "COMPLETED"),
    );
    const what = (runs?.template ?? []).some((r) => r.status !== "completed")
      ? "Sync Template running"
      : input.dispatched?.[fork.repo]
        ? "Sync Template dispatched"
        : pending
          ? `Validation running on #${pending.number}`
          : (runs?.main ?? []).some(
                (r) =>
                  r.status !== "completed" &&
                  !(borrow?.push?.sha === r.sha && borrow.push.proved.merge && !borrow.push.merge),
              )
            ? "main Validation running"
            : input.pressed?.[fork.repo]
              ? "just merged or re-run"
              : undefined;
    if (what) inflight.push({ repo: fork.repo, service: fork.id, what });
    else if ((runs?.cascade ?? []).some((r) => r.status !== "completed")) {
      claims.push({ repo: fork.repo, service: fork.id, what: "cascade running" });
    } else if (
      repo?.prsUnread ||
      (repo?.openPrs ?? 0) > (repo?.prs.length ?? 0) ||
      borrowing.some((pr) => pr.checksCut)
    ) {
      cut.push(fork.id);
    }
  }
  const unread = !input.runs ? "fork workflow runs" : !input.prsRead ? "PR checks" : undefined;
  return { ...laneCap(context), inflight, claims, ...(cut.length ? { cut } : {}), ...(unread ? { unread } : {}) };
}

/** Why no lane is free for a press: they are full, or not read, which says nothing about room. */
export function laneWait(load: Pick<LaneLoad, "unread">): string {
  return load.unread ? `lanes unknown until ${load.unread} are read` : "waits for a lane";
}

// How many more forks a press may start, once every running cascade has taken the lane its
// Sync to Main will borrow.
export function laneRoom(load: LaneLoad): number {
  if (load.cap === null) return Number.POSITIVE_INFINITY;
  if (load.unread) return 0;
  return Math.max(0, load.cap - load.inflight.length - (load.claims?.length ?? 0));
}
