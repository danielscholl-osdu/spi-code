// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { useId } from "react";
import { navigate, type TodayFilter, type TodayTab } from "../../app/navigation.js";
import { ariaShortcut } from "../../app/shortcuts.js";
import { openCause } from "./CanWait.js";
import { countText, countWords, yoursCounts } from "./counts.js";
import { FleetFlow } from "./FleetFlow.js";
import { Forks } from "./Forks.js";
import { FILTER_NAMES, filterFigure, fleetCells } from "./fleet.js";
import { TodayTable } from "./Table.js";

const TABS = [
  { id: "yours", label: "Yours" },
  { id: "forks", label: "Forks" },
] as const satisfies readonly { id: "yours" | TodayTab; label: string }[];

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
  const stoppedText = countText({
    n: stopped.length,
    atLeast: !!fleet?.stations.some(({ notRead }) => notRead.length > 0),
  });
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
                  {stoppedText} stopped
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
