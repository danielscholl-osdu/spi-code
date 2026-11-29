// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { todayCounts, type ViewSnapshot } from "@spi-code/contracts";
import { createContext, useContext } from "react";
import { Icon } from "../../components/icons/Icon.js";
import { clockTime } from "../../time.js";
import type { TodayRead } from "./read.js";

export const CALM = "No action needed";
export const CALM_PARTIAL = "No action found";

export type CalmLine = { text: string; aside?: string; mark?: "tick" | "alert" };

/** The one line for a proven empty Blocked and Waiting on you. */
export function calmLine(
  snapshot: ViewSnapshot | null | undefined,
  read: TodayRead,
): CalmLine | null {
  if (!read.sweptAt) return read.reading ? { text: "Reading the fleet." } : null;
  const lines = snapshot?.briefing.lines;
  if (!lines || lines.length > 0) return null;
  if (read.gaps.length > 0) return { text: CALM_PARTIAL, aside: "partial read", mark: "alert" };
  return todayCalm(snapshot, read)
    ? {
        text: CALM,
        mark: "tick",
        ...(read.reading ? { aside: `as of ${clockTime(read.sweptAt, { hint: false })}` } : {}),
      }
    : null;
}

/** True only from a saved, fully read sweep whose Blocked and To do counts are both zero. */
export function todayCalm(snapshot: ViewSnapshot | null | undefined, read: TodayRead): boolean {
  return Boolean(
    snapshot &&
      read.sweptAt &&
      read.gaps.length === 0 &&
      snapshot.briefing.lines !== undefined &&
      snapshot.briefing.lines.length === 0 &&
      todayCounts(snapshot.briefing).total === 0,
  );
}

export const CalmContext = createContext<CalmLine | null>({ text: CALM, mark: "tick" });

export function Calm({ line }: { line: CalmLine }) {
  return (
    <p className="today-calm">
      {line.mark && (
        <span
          className="today-tile"
          data-tone={line.mark === "tick" ? "ok" : "warn"}
          aria-hidden="true"
        >
          <Icon name={line.mark} size={line.mark === "tick" ? 16 : 18} />
        </span>
      )}
      {line.text}
      {line.aside && (
        <>
          {" "}
          <span className="today-calm-aside">{line.aside}</span>
        </>
      )}
    </p>
  );
}

/** An empty Yours: the caller's own words when it gives any, else the read's line. */
export function YoursCalm({ calm }: { calm: string | null | undefined }) {
  const line = useContext(CalmContext);
  const shown = calm === undefined ? line : calm === null ? null : { text: calm };
  return shown ? <Calm line={shown} /> : null;
}
