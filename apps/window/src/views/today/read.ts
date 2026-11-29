// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { SweepProgress, ViewSnapshot } from "@spi-code/contracts";
import { AREA_NAMES } from "../../components/evidence/words.js";
import { settled } from "../../components/sweep/words.js";

/** Areas whose read failed or was cut this sweep, in the snapshot's area order. */
export function caveatAreas(snapshot: Pick<ViewSnapshot, "areas">) {
  return snapshot.areas.filter(
    ({ envelope }) =>
      envelope.state === "failed" || envelope.state === "incomplete" || envelope.state === "unread",
  );
}

const GAP_NAMES = {
  upstream: "Upstream sync",
  sync: "Sync PRs",
  integration: "Integration PRs",
  main: "Main",
  template: "Template PRs",
  release: "Release PRs",
  dependabot: "Dependabot PRs",
  other: "Other PRs",
} as const;

const and = (words: readonly string[]) =>
  words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : (words[0] ?? "");

function namedGaps(snapshot: ViewSnapshot): string[] {
  const fleet = snapshot.briefing.today?.fleet;
  if (!fleet) return ["the fleet's flow"];
  const flow =
    fleet.notRead ??
    [...fleet.stations, ...fleet.doors].flatMap(({ id, notRead }) =>
      notRead.length
        ? [
            `${GAP_NAMES[id]} not read on ${
              notRead.length > 4 ? `${notRead.length} forks` : and(notRead)
            }`,
          ]
        : [],
    );
  const readiness =
    fleet.environment.state === "unread"
      ? "Readiness not read"
      : fleet.environment.notRead?.length
        ? `Deployments not read on ${and(fleet.environment.notRead)}`
        : null;
  return [...flow, ...(readiness ? [readiness] : [])];
}

/** Everything Today did not read, in the flow's order and then the remaining areas. */
export function todayGaps(snapshot: ViewSnapshot): string[] {
  const flow = namedGaps(snapshot);
  const flowAreas = new Set(["github", "runs", "upstream"]);
  const areas = caveatAreas(snapshot).flatMap(({ area, envelope }) => {
    if (flow.length > 0 && flowAreas.has(area)) return [];
    const word =
      envelope.state === "failed"
        ? "read failed"
        : envelope.state === "incomplete"
          ? "read only in part"
          : "not read";
    return [`${AREA_NAMES[area]} ${word}`];
  });
  return [...flow, ...areas];
}

/** What Today's header and its empty line know of the read: one of four states, or two at once. */
export type TodayRead = {
  /** The sweep Today shows, or null before the first one is saved. */
  sweptAt: string | null;
  /** A sweep is requested or running. */
  reading: boolean;
  /** Sources settled of all, while a sweep runs; null when no running sweep has reported. */
  count: { done: number; of: number } | null;
  /** What was not read in full, each named. */
  gaps: string[];
  /** The fleet's fork count; null when the snapshot holds no fleet. */
  forks: number | null;
};

export function todayRead(
  snapshot: ViewSnapshot | null,
  progress: SweepProgress | null,
  requested: boolean,
): TodayRead {
  const running = progress?.outcome === "running";
  const fleet = snapshot?.briefing.today?.fleet;
  return {
    sweptAt: snapshot?.sweptAt ?? null,
    reading: requested || running,
    count: running ? { done: settled(progress), of: progress.sources.length } : null,
    gaps: snapshot ? todayGaps(snapshot) : [],
    forks: fleet ? fleet.forks.yours.length + fleet.forks.rest.forks.length : null,
  };
}
