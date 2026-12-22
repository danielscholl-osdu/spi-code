// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { type ReactNode, useId } from "react";
import {
  isDoorFilter,
  navigate,
  TODAY_TAB_LABELS,
  type TodayFilter,
  type TodayTab,
} from "../../app/navigation.js";
import { ariaShortcut } from "../../app/shortcuts.js";
import { Icon } from "../../components/icons/Icon.js";
import { useStickyRow } from "../../components/tabs/useStickyRow.js";
import { useTabStrip } from "../../components/tabs/useTabStrip.js";
import { AskButton } from "../../threads/AskButton.js";
import { scopeOfRoute } from "../../threads/scopes.js";
import { openCause } from "./CanWait.js";
import { countText, countWords, tabCounts, yoursCounts } from "./counts.js";
import { FleetFlow } from "./FleetFlow.js";
import { blockedForks, Forks } from "./Forks.js";
import { doorScope, FILTER_NAMES, filterFigure, fleetCells } from "./fleet.js";
import { TodayTable } from "./Table.js";

type TabId = "yours" | TodayTab;
const TABS = [
  "yours",
  "forks",
  "template",
  "stack",
  "releases",
  "security",
] as const satisfies readonly TabId[];

/** The tabs that carry a place whole. */
export const PLACE_TABS: ReadonlySet<TabId> = new Set([
  "template",
  "stack",
  "releases",
  "security",
]);

/** Today's tab row, ending in New thread for the open tab; a station filter follows a move between Overview and Forks. */
export function TodayTabs({
  ids,
  active,
  station,
  chips,
  children,
}: {
  ids: string;
  active: TabId;
  station: TodayFilter | undefined;
  chips?: (id: TabId) => ReactNode;
  /** Drawn at the row's end. */
  children?: ReactNode;
}) {
  const strip = useTabStrip<HTMLDivElement>(active);
  const row = useStickyRow<HTMLDivElement>();
  return (
    <div ref={row} className="today-tabrow" data-tab={active}>
      <div ref={strip} className="today-tabs" role="tablist" aria-label="Today tabs">
        {TABS.map((id) => (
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
                ...(station && (id === "yours" || (id === "forks" && station !== "main"))
                  ? { station }
                  : {}),
              })
            }
          >
            {TODAY_TAB_LABELS[id]}
            {chips?.(id)}
          </button>
        ))}
      </div>
      {children}
      <AskButton
        scope={scopeOfRoute({ kind: "today", ...(active !== "yours" ? { tab: active } : {}) })}
      />
    </div>
  );
}

/** Today across the forks: the fleet flow, then the open tab, which `place` draws when it carries a place. */
export function TodayHome({
  snapshot,
  tab,
  station,
  place,
}: {
  snapshot: ViewSnapshot;
  tab: TodayTab | undefined;
  station: TodayFilter | undefined;
  place?: ReactNode;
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
        navigate(next === station ? { kind: "today" } : { kind: "today", station: next }),
      cause: openCause,
      go: navigate,
    });
  const stopped = fleet ? blockedForks(snapshot, fleet) : [];
  const stoppedText = countText({
    n: stopped.length,
    atLeast: !!fleet?.stations.some(({ notRead }) => notRead.length > 0),
  });
  const yours = countWords(yoursCounts(snapshot));
  const scope =
    station &&
    (isDoorFilter(station)
      ? doorScope(fleet, station)
      : [
          FILTER_NAMES[station],
          ...countWords(yoursCounts(snapshot, station)).map(({ text }) => text),
        ].join(" · "));
  const { notRead, cascade } = station
    ? filterFigure(fleet, station)
    : { notRead: [], cascade: [] };
  return (
    <>
      {flow && <FleetFlow cells={flow} />}
      <TodayTabs
        ids={ids}
        active={active}
        station={station}
        chips={(id) => {
          if (id === "forks" && stopped.length > 0)
            return (
              <span className="today-tab-count" data-tone="bad" title={stopped.join(", ")}>
                {stoppedText} blocked
              </span>
            );
          if (id === "forks") return null;
          if (id === "yours")
            return yours.map(({ tone, text }) => (
              <span key={tone} className="today-tab-count" data-tone={tone}>
                {text}
              </span>
            ));
          const counts = tabCounts(snapshot, id);
          return (
            <>
              {countWords(counts).map(({ tone, text }) => (
                <span key={tone} className="today-tab-count" data-tone={tone}>
                  {text}
                </span>
              ))}
              {counts.unknown && (
                <span
                  className="today-tab-count"
                  data-tone="warn"
                  role="img"
                  aria-label="Not read"
                  title="Not read"
                >
                  <Icon name="alert" size={12} stroke={2} />
                </span>
              )}
            </>
          );
        }}
      >
        {station && (
          <div className="today-filter" data-station={station}>
            <span className="today-filter-scope">{scope}</span>
            <button type="button" onClick={() => navigate(filterRoute)}>
              Show all
            </button>
          </div>
        )}
      </TodayTabs>
      <div role="tabpanel" id={`${ids}-panel`} aria-labelledby={`${ids}-${active}`}>
        {PLACE_TABS.has(active) ? (
          place
        ) : active === "forks" ? (
          <Forks
            snapshot={snapshot}
            fleet={fleet}
            station={station === "main" || isDoorFilter(station) ? undefined : station}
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
