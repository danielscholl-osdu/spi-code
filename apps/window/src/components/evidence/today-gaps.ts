// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayFleet, TodayGap, ViewSnapshot } from "@spi-code/contracts";
import type { TodayTab } from "../../app/navigation.js";
import { areaEnvelope } from "../../store/evidence.js";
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
  briefing: Pick<ViewSnapshot["briefing"], "today"> &
    Partial<Pick<ViewSnapshot["briefing"], "repositories">>;
  provenance: ViewSnapshot["provenance"];
  releases?: ViewSnapshot["releases"] | undefined;
  security?: ViewSnapshot["security"] | undefined;
};
export type CountedTab = Exclude<TodayTab, "forks">;
export type TodayTabGap = TodayGapMark & { tab: CountedTab };

function namedGaps(snapshot: GapSnapshot): TodayGapMark[] {
  const fleet = snapshot.briefing.today?.fleet;
  if (!fleet) return [{ text: "the fleet's flow" }];
  return fleetFlowGaps(fleet);
}

const unread = ({ envelope }: { envelope?: { state?: string } | undefined }) =>
  envelope ? ["failed", "incomplete", "unread"].includes(envelope.state ?? "") : false;

function pathsUnread(snapshot: GapSnapshot, prefixes: readonly string[]): boolean {
  return snapshot.provenance.some(
    (source) =>
      prefixes.some(
        (prefix) =>
          source.path === prefix ||
          source.path.startsWith(`${prefix}/`) ||
          prefix.startsWith(`${source.path}/`),
      ) &&
      (unread(source) ||
        source.areas.some(
          (area) => area === "github" && unread({ envelope: areaEnvelope(snapshot, area) }),
        )),
  );
}

function programRepositoryGap(
  snapshot: GapSnapshot,
  tab: "template" | "stack",
  repository: string,
): TodayTabGap[] {
  const index =
    snapshot.briefing.repositories?.rows.findIndex(({ name }) => name === repository) ?? -1;
  if (index < 0) return [];
  const prefix = `/briefing/repositories/rows/${index}/cells`;
  return pathsUnread(
    snapshot,
    ["changes", "dependabot", "issues"].map((cell) => `${prefix}/${cell}`),
  )
    ? [
        {
          tab,
          id: `program:${repository}:pulls`,
          text: `${repository}'s pull requests and issues not read`,
        },
      ]
    : [];
}

function templateGaps(snapshot: GapSnapshot): TodayTabGap[] {
  const fleet = snapshot.briefing.today?.fleet;
  const template = fleet?.doors.find(({ id }) => id === "template");
  const gaps: TodayTabGap[] = [];
  if (template?.notRead.length)
    gaps.push({
      tab: "template",
      id: "tab:template:pulls",
      text: gapNames("template", template.notRead),
    });
  if (template?.coverage?.read === false)
    gaps.push({
      tab: "template",
      id: "template:coverage",
      text: "Template coverage not read",
    });
  return [...gaps, ...programRepositoryGap(snapshot, "template", "osdu-spi")];
}

function stackGaps(snapshot: GapSnapshot): TodayTabGap[] {
  const fleet = snapshot.briefing.today?.fleet;
  const gaps: TodayTabGap[] = [];
  const environment = fleet?.environment;
  if (environment?.resetsNotRead)
    gaps.push({
      tab: "stack",
      id: "environment:resets",
      text: "the environment's resets",
    });
  else if (environment?.state === "unread")
    gaps.push({
      tab: "stack",
      id: "environment:readiness",
      text: "the environment's readiness",
    });
  else if (environment?.notRead?.length) {
    const text =
      environment.notRead.length > 4
        ? `deployments on ${forksWord(environment.notRead.length)}`
        : `${and(environment.notRead)}'s deployment`;
    gaps.push({ tab: "stack", text });
  } else if (
    environment?.state === "ready" &&
    (environment.lanes === undefined || environment.notRead === undefined)
  )
    gaps.push({
      tab: "stack",
      id: "environment:use",
      text: "the environment's use",
    });
  return [...gaps, ...programRepositoryGap(snapshot, "stack", "osdu-spi-stack")];
}

function releasesGaps(snapshot: GapSnapshot): TodayTabGap[] {
  const { releases } = snapshot;
  return releases?.forming?.state === "not-read" || releases?.today?.unread
    ? [{ tab: "releases", id: "tab:releases", text: "Releases not read" }]
    : [];
}

function securityGaps(snapshot: GapSnapshot): TodayTabGap[] {
  return snapshot.releases && (snapshot.security?.read === false || snapshot.security === undefined)
    ? [{ tab: "security", id: "area:security", text: "Security alerts not read" }]
    : [];
}

/** Unread sources owned by one Today tab, including ones Today deduplicates against its flow. */
export function tabGaps(snapshot: GapSnapshot, tab?: CountedTab): TodayTabGap[] {
  const all = [
    ...templateGaps(snapshot),
    ...stackGaps(snapshot),
    ...releasesGaps(snapshot),
    ...securityGaps(snapshot),
  ];
  return tab ? all.filter((gap) => gap.tab === tab) : all;
}

/** Everything Today did not read, in the flow's order and then the remaining areas. */
export function todayGaps(snapshot: GapSnapshot, includeTabs = false): TodayGapMark[] {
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
  const template = snapshot.briefing.today?.fleet?.doors.find(({ id }) => id === "template");
  const coveredTemplatePulls = template?.notRead.length
    ? template.notRead.every((fork) =>
        flow.some(
          (gap) =>
            "fork" in gap && gap.fork === fork && "parts" in gap && gap.parts?.includes("pulls"),
        ),
      )
    : false;
  const seen = new Set<string>();
  return [...flow, ...areas, ...(includeTabs ? tabGaps(snapshot) : [])].filter(({ id, text }) => {
    if (id === "tab:template:pulls" && coveredTemplatePulls) return false;
    if ((id && seen.has(id)) || seen.has(text)) return false;
    if (id) seen.add(id);
    seen.add(text);
    return true;
  });
}
