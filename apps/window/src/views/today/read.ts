// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { SweepProgress, TodayGap, ViewSnapshot } from "@spi-code/contracts";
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

export type TodayGapMark = TodayGap | { id?: string; text: string };
type GapSnapshot = Pick<ViewSnapshot, "areas"> & {
  briefing: Pick<ViewSnapshot["briefing"], "today">;
};

function namedGaps(snapshot: GapSnapshot): TodayGapMark[] {
  const fleet = snapshot.briefing.today?.fleet;
  if (!fleet) return [{ text: "the fleet's flow" }];
  const flow: TodayGapMark[] =
    fleet.gaps ??
    fleet.notRead?.map((text) => ({ text })) ??
    [...fleet.stations, ...fleet.doors].flatMap(({ id, notRead }) =>
      notRead.length
        ? [
            {
              text: `${GAP_NAMES[id]} not read on ${
                notRead.length > 4 ? `${notRead.length} forks` : and(notRead)
              }`,
            },
          ]
        : [],
    );
  return fleet.environment.state === "unread"
    ? [...flow, { id: "environment:readiness", text: "Readiness not read" }]
    : flow;
}

/** Everything Today did not read, in the flow's order and then the remaining areas. */
export function todayGaps(snapshot: GapSnapshot): TodayGapMark[] {
  const flow = namedGaps(snapshot);
  const sources = new Set(flow.flatMap((gap) => ("sources" in gap ? gap.sources : [])));
  const sourceOf = { github: "pulls", runs: "runs", upstream: "upstream" } as const;
  const areas = caveatAreas(snapshot).flatMap(({ area, envelope }) => {
    const source = sourceOf[area as keyof typeof sourceOf];
    if (source && sources.has(source)) return [];
    const word =
      envelope.state === "failed"
        ? "read failed"
        : envelope.state === "incomplete"
          ? "read only in part"
          : "not read";
    return [{ id: `area:${area}`, text: `${AREA_NAMES[area]} ${word}` }];
  });
  const seen = new Set<string>();
  return [...flow, ...areas].filter(({ id, text }) => {
    const key = id ?? text;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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
  gaps: TodayGapMark[];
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
