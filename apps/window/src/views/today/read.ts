// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { SweepProgress, ViewSnapshot } from "@spi-code/contracts";
import { type TodayGapMark, todayGaps } from "../../components/evidence/today-gaps.js";

/** What Today's header and its empty line know of the read. */
export type TodayRead = {
  /** The sweep Today shows, or null before the first one is saved. */
  sweptAt: string | null;
  /** A sweep is requested or running. */
  reading: boolean;
  /** What was not read in full, each named. */
  gaps: TodayGapMark[];
};

export function todayRead(
  snapshot: ViewSnapshot | null,
  progress: SweepProgress | null,
  requested: boolean,
  includeTabs = false,
): TodayRead {
  return {
    sweptAt: snapshot?.sweptAt ?? null,
    reading: requested || progress?.outcome === "running",
    gaps: snapshot ? todayGaps(snapshot, includeTabs) : [],
  };
}
