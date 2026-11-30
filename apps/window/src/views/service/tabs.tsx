// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceHome, ServiceView, ViewSnapshot } from "@spi-code/contracts";
import type { ComponentType } from "react";
import type { ThreadSummary } from "../../threads/store.js";
import { countText } from "../today/counts.js";
import { Issues, issueCount, issuesHeld } from "./issues.js";
import { Overview } from "./Overview.js";
import { Pulls, pullCount, pullsHeld } from "./pulls.js";
import { runsTab } from "./runs.js";
import { SECURITY_TAB } from "./security.js";
import { THREADS_TAB } from "./threads.js";
import { UPSTREAM_TAB } from "./upstream.js";

export type TabProps = {
  id: string;
  home: ServiceHome;
  /** Absent on a sweep saved before core gave it. */
  view?: ServiceView | undefined;
  snapshot: ViewSnapshot;
  /** The row the route opens on this tab. */
  row: string | undefined;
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
  /** The only width of bar it is drawn in. */
  at?: "wide" | "narrow";
};

export type ServiceTab = {
  id: string;
  label: string;
  /** What is not fine on the tab, "1+" when at least that; null when it was not read. */
  count?: (props: Omit<TabProps, "row" | "focus">) => number | string | null;
  /** The count is what an earlier read held, as this sweep's read failed. */
  held?: (props: Omit<TabProps, "row" | "focus">) => boolean;
  /** The count's tone, when what it counts waits on someone. */
  tone?: (props: Omit<TabProps, "row" | "focus">) => TabChip["tone"];
  /** Drawn in place of the count. */
  chips?: (props: Omit<TabProps, "row" | "focus">) => TabChip[];
  /** A source that could hide one of the chips' rows was not read. */
  partial?: (props: Omit<TabProps, "row" | "focus">) => boolean;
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
  { id: "pulls", label: "Pull requests", Panel: Pulls, count: pullCount, held: pullsHeld },
  { id: "issues", label: "Issues", Panel: Issues, count: issueCount, held: issuesHeld },
  runsTab,
  SECURITY_TAB,
  THREADS_TAB,
];
