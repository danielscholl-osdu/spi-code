// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type AreaName, type TodayLine, todayCounts, type ViewSnapshot } from "@spi-code/contracts";
import { useId } from "react";
import { navigate, type TodayFilter, type TodayTab } from "../../app/navigation.js";
import { ariaShortcut } from "../../app/shortcuts.js";
import { openCause } from "./CanWait.js";
import { FleetFlow } from "./FleetFlow.js";
import { Forks } from "./Forks.js";
import { FILTER_NAMES, type FigureId, filterFigure, filterLines, fleetCells } from "./fleet.js";
import { caveatAreas } from "./read.js";
import { TodayTable } from "./Table.js";

const TABS = [
  { id: "yours", label: "Yours" },
  { id: "forks", label: "Forks" },
] as const satisfies readonly { id: "yours" | TodayTab; label: string }[];

type PresentedCount = { n: number; atLeast: boolean };

type CountSection = TodayLine["section"];
type Hides = Readonly<Record<CountSection, readonly (TodayFilter | "elsewhere")[]>>;

// The rows an unread source can hide, by the station that holds them; "elsewhere" is on none.
// Read from MEMBER_STATION in core's brief/lines.ts and the rungs and facts in model/queue.ts.
const AREA_HIDES: Readonly<Record<AreaName, Hides>> = {
  fleet: {
    blocked: ["upstream", "sync", "integration", "main", "template", "elsewhere"],
    waiting: ["upstream", "sync", "integration", "template", "elsewhere"],
  },
  github: {
    blocked: ["upstream", "sync", "integration", "template"],
    waiting: ["sync", "integration", "template", "elsewhere"],
  },
  runs: {
    blocked: ["upstream", "main", "template"],
    waiting: ["integration", "template"],
  },
  approvals: { blocked: [], waiting: ["elsewhere"] },
  lifecycle: {
    blocked: ["sync", "integration", "elsewhere"],
    waiting: ["sync", "integration"],
  },
  details: {
    blocked: ["sync", "integration"],
    waiting: ["integration", "template", "elsewhere"],
  },
  upstream: { blocked: ["upstream"], waiting: ["upstream"] },
  radar: { blocked: [], waiting: ["upstream", "elsewhere"] },
  template: { blocked: ["template"], waiting: ["template", "elsewhere"] },
  auth: { blocked: [], waiting: [] },
  security: { blocked: [], waiting: ["elsewhere"] },
};

const FIGURE_HIDES: Readonly<Record<FigureId, Hides>> = {
  upstream: { blocked: ["upstream"], waiting: ["upstream"] },
  sync: { blocked: ["sync"], waiting: ["sync"] },
  integration: { blocked: ["integration"], waiting: ["integration"] },
  main: { blocked: ["main"], waiting: [] },
  template: { blocked: ["template"], waiting: ["template"] },
  release: { blocked: [], waiting: ["elsewhere"] },
  dependabot: { blocked: [], waiting: ["elsewhere"] },
  other: { blocked: [], waiting: ["elsewhere"] },
  environment: { blocked: [], waiting: ["integration"] },
};

function unreadHides(snapshot: ViewSnapshot): Hides[] {
  const fleet = snapshot.briefing.today?.fleet;
  const figures = [...(fleet?.stations ?? []), ...(fleet?.doors ?? [])].filter(
    (figure) =>
      figure.notRead.length > 0 || (figure.id === "template" && figure.coverage?.read === false),
  );
  return [
    ...caveatAreas(snapshot).map(({ area }) => AREA_HIDES[area]),
    ...figures.map(({ id }) => FIGURE_HIDES[id]),
    ...(fleet?.environment.notRead?.length ? [FIGURE_HIDES.environment] : []),
    ...(fleet?.environment.state === "unread" ? [AREA_HIDES.lifecycle] : []),
  ];
}

function yoursCounts(snapshot: ViewSnapshot, station?: TodayFilter) {
  const counts = todayCounts({
    lines: filterLines(snapshot.briefing.lines ?? [], station),
  });
  const unread = unreadHides(snapshot);
  const shown = (section: CountSection): PresentedCount => ({
    n: counts[section],
    atLeast: unread.some((hides) =>
      station ? hides[section].includes(station) : hides[section].length > 0,
    ),
  });
  return { blocked: shown("blocked"), todo: shown("waiting") };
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
