// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceHome, ServiceView, ViewSnapshot } from "@spi-code/contracts";
import type { ComponentType } from "react";
import type { ThreadSummary } from "../../threads/store.js";
import { countText } from "../today/counts.js";
import { Overview } from "./Overview.js";
import { runsTab } from "./runs.js";
import { SECURITY_TAB } from "./security.js";
import { THREADS_TAB } from "./threads.js";
import { UPSTREAM_TAB } from "./upstream.js";
import { workTab } from "./work.js";

export type TabProps = {
  id: string;
  home: ServiceHome;
  /** Absent on a sweep saved before core gave it. */
  view?: ServiceView | undefined;
  snapshot: ViewSnapshot;
  /** The row the route opens on this tab. */
  row: string | undefined;
  /** The route's tab: one of the tab's own ids. */
  tab?: string | undefined;
  /** Changes each time a station or door asks for the row again, so it takes focus again. */
  focus?: number | undefined;
  /** The host's threads; null until it lists them. */
  threads?: readonly ThreadSummary[] | null;
  /** A sweep is requested or running. */
  reading?: boolean | undefined;
};

/** "2 to do": what on the tab waits on someone; with no tone, what is only not fine, hidden in a narrow bar. */
export type TabChip = {
  tone?: "bad" | "warn";
  figure: string;
  word: string;
  /** Its word is only on hover. */
  bare?: true;
  /** The only width of bar it is drawn in. */
  at?: "wide" | "narrow";
};

/** A tab's chips, and whether a source that could hide one of their rows was not read. */
export type TabFigures = { chips: readonly TabChip[]; partial: boolean };

export type ServiceTab = {
  id: string;
  /** Other ids a route may give it, from before tabs were joined. */
  also?: readonly string[];
  label: string;
  /** What is not fine on the tab, "1+" when at least that; null when it was not read. */
  count?: (props: Omit<TabProps, "row" | "focus" | "tab">) => number | string | null;
  /** The count is what an earlier read held, as this sweep's read failed. */
  held?: (props: Omit<TabProps, "row" | "focus" | "tab">) => boolean;
  /** The count's tone, when what it counts waits on someone. */
  tone?: (props: Omit<TabProps, "row" | "focus" | "tab">) => TabChip["tone"];
  /** Drawn in place of the count and the chips, in the bar and in Find. */
  figures?: (props: Omit<TabProps, "row" | "focus" | "tab">) => TabFigures;
  /** Drawn in place of the count. */
  chips?: (props: Omit<TabProps, "row" | "focus" | "tab">) => TabChip[];
  /** A source that could hide one of the chips' rows was not read. */
  partial?: (props: Omit<TabProps, "row" | "focus" | "tab">) => boolean;
  Panel: ComponentType<TabProps>;
};

/** A service page's tabs, in order; the first opens when the route names none. */
export const TABS: readonly ServiceTab[] = [
  {
    id: "overview",
    label: "Overview",
    Panel: Overview,
    chips: ({ view }) =>
      view
        ? [
            ...(view.chips.blocked.n
              ? [{ tone: "bad" as const, figure: countText(view.chips.blocked), word: "blocked" }]
              : []),
            ...(view.chips.todo.n
              ? [{ tone: "warn" as const, figure: countText(view.chips.todo), word: "to do" }]
              : []),
          ]
        : [],
    partial: ({ view }) => !!view && (view.chips.blocked.atLeast || view.chips.todo.atLeast),
  },
  UPSTREAM_TAB,
  workTab,
  runsTab,
  SECURITY_TAB,
  THREADS_TAB,
];

export const tabOf = (id: string | undefined) =>
  TABS.find((tab) => tab.id === id || (id !== undefined && tab.also?.includes(id))) ?? TABS[0];
