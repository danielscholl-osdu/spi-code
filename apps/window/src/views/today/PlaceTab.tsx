// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PlaceRoute, TodayTab } from "../../app/navigation.js";
import { InTodayTab } from "../../components/place/in-tab.js";
import type { createWatchStore } from "../../store/watch.js";
import Environment from "../environment/index.js";
import type { ReleasesSection } from "../releases/anchors.js";
import Releases, { ReleaseMonth } from "../releases/index.js";
import { SecurityPane } from "../security/pane/Pane.js";
import Template from "../template/index.js";

export type PlaceTabProps = {
  tab: Extract<TodayTab, "template" | "stack" | "releases" | "security">;
  store: ReturnType<typeof createWatchStore>;
  range?: string | undefined;
  section?: ReleasesSection | undefined;
  month?: string | undefined;
};

/** The place a tab carries, under the route it had before it moved into Today. */
export function placeOfTab({ tab, month }: Pick<PlaceTabProps, "tab" | "month">): PlaceRoute {
  switch (tab) {
    case "template":
      return { kind: "engineering-system" };
    case "stack":
      return { kind: "environment" };
    case "releases":
      return month ? { kind: "release", month } : { kind: "releases" };
    case "security":
      return { kind: "security" };
  }
}

/** A place drawn whole inside its Today tab, without a title row of its own. */
export function PlaceTab({ tab, store, range, section, month }: PlaceTabProps) {
  return (
    <InTodayTab.Provider value={true}>
      {tab === "template" ? (
        <Template store={store} />
      ) : tab === "stack" ? (
        <Environment store={store} range={range} />
      ) : tab === "releases" ? (
        month ? (
          <ReleaseMonth month={month} />
        ) : (
          <Releases section={section} />
        )
      ) : (
        <SecurityPane store={store} />
      )}
    </InTodayTab.Provider>
  );
}
