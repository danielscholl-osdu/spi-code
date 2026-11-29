// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayFleet, TodayGap, ViewSnapshot } from "@spi-code/contracts";
import { AREA_NAMES } from "./words.js";

type FigureId = TodayFleet["stations"][number]["id"] | TodayFleet["doors"][number]["id"];

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;
export const forksWord = (count: number) => plural(count, "fork");
export const and = (words: readonly string[]) =>
  words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : (words[0] ?? "");

const SOURCE_OF: Readonly<Record<FigureId, string>> = {
  upstream: "upstream sync",
  sync: "sync PRs",
  integration: "integration PRs",
  main: "main",
  template: "template PRs",
  release: "release PRs",
  dependabot: "Dependabot PRs",
  other: "other PRs",
};

export function gapNames(id: FigureId, forks: readonly string[]) {
  const source = SOURCE_OF[id];
  return forks.length > 4 ? `${source} on ${forksWord(forks.length)}` : `${and(forks)}'s ${source}`;
}

export type FleetFlowGap = { id?: string; text: string };

export function fleetFlowGaps(fleet: TodayFleet): FleetFlowGap[] {
  const flow: FleetFlowGap[] =
    fleet.gaps ??
    fleet.notRead?.map((text) => ({ text })) ??
    [...fleet.stations, ...fleet.doors].flatMap(({ id, notRead }) =>
      notRead.length
        ? [
            {
              text: gapNames(id, notRead),
            },
          ]
        : [],
    );
  const upstream = fleet.stations.find(({ id }) => id === "upstream");
  const template = fleet.doors.find(({ id }) => id === "template");
  const gaps: FleetFlowGap[] = [
    ...(upstream && upstream.behind === undefined && upstream.notRead.length === 0
      ? [{ id: "upstream:behind", text: "how far each fork is behind" }]
      : []),
    ...(template?.coverage?.read === false && template.notRead.length === 0
      ? [{ id: "template:coverage", text: "Template coverage not read" }]
      : []),
    ...(fleet.environment.state === "unread" && !fleet.environment.resetsNotRead
      ? [{ id: "environment:readiness", text: "Readiness not read" }]
      : fleet.environment.state === "ready" &&
          (fleet.environment.lanes === undefined || fleet.environment.notRead === undefined)
        ? [{ id: "environment:use", text: "the environment's use" }]
        : []),
    ...(fleet.environment.resetsNotRead
      ? [{ id: "environment:resets", text: "the environment's resets" }]
      : []),
  ];
  return [...flow, ...gaps].filter(
    (gap, at, all) =>
      all.findIndex((other) => (other.id ?? other.text) === (gap.id ?? gap.text)) === at,
  );
}

/** Areas whose read failed or was cut this sweep, in the snapshot's area order. */
export function caveatAreas(snapshot: Pick<ViewSnapshot, "areas">) {
  return snapshot.areas.filter(
    ({ envelope }) =>
      envelope.state === "failed" || envelope.state === "incomplete" || envelope.state === "unread",
  );
}

export type TodayGapMark = TodayGap | { id?: string; text: string };
type GapSnapshot = Pick<ViewSnapshot, "areas"> & {
  briefing: Pick<ViewSnapshot["briefing"], "today">;
};

function namedGaps(snapshot: GapSnapshot): TodayGapMark[] {
  const fleet = snapshot.briefing.today?.fleet;
  if (!fleet) return [{ text: "the fleet's flow" }];
  return fleetFlowGaps(fleet);
}

/** Everything Today did not read, in the flow's order and then the remaining areas. */
export function todayGaps(snapshot: GapSnapshot): TodayGapMark[] {
  const flow = namedGaps(snapshot);
  const parts = new Set(flow.flatMap((gap) => ("parts" in gap ? gap.parts : [])));
  const sourceOf = { github: "pulls", runs: "runs", upstream: "upstream" } as const;
  const areas = caveatAreas(snapshot).flatMap(({ area, envelope }) => {
    const source = sourceOf[area as keyof typeof sourceOf];
    if (source && parts.has(source)) return [];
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
