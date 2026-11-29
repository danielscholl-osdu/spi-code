// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type AreaName, type TodayLine, todayCounts, type ViewSnapshot } from "@spi-code/contracts";
import { useId } from "react";
import { navigate, type TodayFilter, type TodayTab } from "../../app/navigation.js";
import { ariaShortcut } from "../../app/shortcuts.js";
import { openCause } from "./CanWait.js";
import { FleetFlow } from "./FleetFlow.js";
import { Forks } from "./Forks.js";
import { FILTER_NAMES, filterFigure, filterLines, fleetCells } from "./fleet.js";
import { caveatAreas } from "./read.js";
import { TodayTable } from "./Table.js";

const TABS = [
  { id: "yours", label: "Yours" },
  { id: "forks", label: "Forks" },
] as const satisfies readonly { id: "yours" | TodayTab; label: string }[];

type PresentedCount = { n: number; atLeast: boolean };

type CountSection = TodayLine["section"];
type CountSource = {
  area: AreaName;
  blocked: boolean;
  todo: boolean;
  lines: string;
};

// This table follows the producer rungs and cases in packages/core/src/brief/lines.ts:
// a missed rung can add rows only to the sections named here.
const COUNT_SOURCES: readonly CountSource[] = [
  { area: "fleet", blocked: true, todo: true, lines: "fleet discovery" },
  { area: "github", blocked: true, todo: true, lines: "cascade 458; gate1 363; gate2 376" },
  { area: "runs", blocked: true, todo: true, lines: "main 456; lane-deploy 417" },
  { area: "approvals", blocked: false, todo: true, lines: "default 497" },
  { area: "lifecycle", blocked: true, todo: true, lines: "blocker 279; default 497" },
  { area: "details", blocked: false, todo: false, lines: "detail evidence only" },
  { area: "upstream", blocked: true, todo: true, lines: "halt 340; port 433" },
  { area: "radar", blocked: false, todo: true, lines: "radar 478" },
  { area: "template", blocked: true, todo: true, lines: "template-run 466; rollout 423" },
  { area: "auth", blocked: false, todo: false, lines: "no row producer" },
  { area: "security", blocked: false, todo: true, lines: "security 489" },
];

const FLOW_SECTIONS: Readonly<Record<string, readonly CountSection[]>> = {
  upstream: ["blocked", "waiting"],
  sync: ["waiting"],
  integration: ["waiting"],
  main: ["blocked"],
  template: ["waiting"],
};

function incompleteSections(snapshot: ViewSnapshot, station?: TodayFilter) {
  const sections = new Set<CountSection>();
  const fleet = snapshot.briefing.today?.fleet;
  const figures = [...(fleet?.stations ?? []), ...(fleet?.doors ?? [])];
  for (const figure of figures) {
    if (station !== undefined && figure.id !== station) continue;
    if (
      figure.notRead.length > 0 ||
      (figure.id === "template" && figure.coverage?.read === false)
    ) {
      for (const section of FLOW_SECTIONS[figure.id] ?? []) sections.add(section);
    }
  }
  if (station !== undefined) return sections;
  for (const { area } of caveatAreas(snapshot)) {
    const source = COUNT_SOURCES.find((candidate) => candidate.area === area);
    if (source?.blocked) sections.add("blocked");
    if (source?.todo) sections.add("waiting");
  }
  return sections;
}

function yoursCounts(snapshot: ViewSnapshot, station?: TodayFilter) {
  const counts = todayCounts({
    lines: filterLines(snapshot.briefing.lines ?? [], station),
  });
  const incomplete = incompleteSections(snapshot, station);
  const shown = (n: number, partial: boolean): PresentedCount => ({
    n,
    atLeast: partial,
  });
  return {
    blocked: shown(counts.blocked, incomplete.has("blocked")),
    todo: shown(counts.waiting, incomplete.has("waiting")),
  };
}

export const countText = ({ n, atLeast }: PresentedCount) => `${n}${atLeast ? "+" : ""}`;

function countWords({
  blocked,
  todo,
}: ReturnType<typeof yoursCounts>): { tone: "bad" | "warn"; text: string }[] {
  return [
    ...(blocked.n ? [{ tone: "bad" as const, text: `${countText(blocked)} blocked` }] : []),
    ...(todo.n ? [{ tone: "warn" as const, text: `${countText(todo)} to do` }] : []),
  ];
}

/** Today across the forks: the fleet flow, then Yours or Forks. */
export function TodayHome({
  snapshot,
  tab,
  station,
}: {
  snapshot: ViewSnapshot;
  tab: TodayTab | undefined;
  station: TodayFilter | undefined;
}) {
  const ids = useId();
  const { briefing } = snapshot;
  const fleet = briefing.today?.fleet;
  const active = tab ?? "yours";
  const filterRoute =
    active === "forks" ? ({ kind: "today", tab: "forks" } as const) : ({ kind: "today" } as const);
  const flow =
    fleet &&
    fleetCells(fleet, snapshot, station, {
      filter: (next) =>
        navigate(
          next === station
            ? next === "main"
              ? { kind: "today" }
              : filterRoute
            : next === "main"
              ? { kind: "today", station: next }
              : { ...filterRoute, station: next },
        ),
      cause: openCause,
      go: navigate,
    });
  const stopped = fleet?.forks.stopped ?? [];
  const yours = countWords(yoursCounts(snapshot));
  const scope =
    station &&
    [
      FILTER_NAMES[station],
      ...countWords(yoursCounts(snapshot, station)).map(({ text }) => text),
    ].join(" · ");
  const { notRead, cascade } = station
    ? filterFigure(fleet, station)
    : { notRead: [], cascade: [] };
  return (
    <>
      {flow && <FleetFlow cells={flow} />}
      <div className="today-tabrow" data-tab={active}>
        <div className="today-tabs" role="tablist" aria-label="Today tabs">
          {TABS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`${ids}-${id}`}
              className="today-tab"
              data-today-tab={id}
              aria-selected={id === active}
              aria-controls={`${ids}-panel`}
              aria-keyshortcuts={id === "forks" ? ariaShortcut("l") : undefined}
              onClick={() =>
                navigate({
                  kind: "today",
                  ...(id !== "yours" ? { tab: id } : {}),
                  ...(station && !(id === "forks" && station === "main") ? { station } : {}),
                })
              }
            >
              {label}
              {id === "forks" && stopped.length > 0 && (
                <span className="today-tab-count" data-tone="bad" title={stopped.join(", ")}>
                  {stopped.length} stopped
                </span>
              )}
              {id === "yours" &&
                yours.map(({ tone, text }) => (
                  <span key={tone} className="today-tab-count" data-tone={tone}>
                    {text}
                  </span>
                ))}
            </button>
          ))}
        </div>
        {station && (
          <div className="today-filter" data-station={station}>
            <span className="today-filter-scope">{scope}</span>
            <button type="button" onClick={() => navigate(filterRoute)}>
              Show all
            </button>
          </div>
        )}
      </div>
      <div role="tabpanel" id={`${ids}-panel`} aria-labelledby={`${ids}-${active}`}>
        {active === "forks" ? (
          <Forks
            snapshot={snapshot}
            fleet={fleet}
            station={station === "main" ? undefined : station}
          />
        ) : (
          <>
            {cascade.length > 0 && (
              <p className="today-filter-note">Waiting for cascade on {cascade.join(", ")}.</p>
            )}
            <TodayTable
              snapshot={snapshot}
              station={station}
              {...(station ? { calm: notRead.length ? null : "No action here" } : {})}
            />
          </>
        )}
      </div>
    </>
  );
}
