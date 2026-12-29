// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type RolloutPage, RolloutPageSchema } from "@spi-code/contracts";
import text from "./states.json?raw";

export const STATE_NAMES = [
  "Opening",
  "Ready",
  "Checking",
  "Approve some",
  "Approve all",
  "Merging",
  "Failed",
  "Slow",
  "Blocked",
  "Stuck",
  "Taken out",
  "Auto stopped",
  "Nightly",
  "Resting",
  "Done",
  "By hand",
  "30 forks",
] as const;
export type StateName = (typeof STATE_NAMES)[number];
const states: Record<StateName, { now: string; page: unknown }> = JSON.parse(text);

/** One of the page's drawn states, and the wall clock it is drawn at. */
export function rolloutState(name: StateName): { now: number; page: RolloutPage } {
  const { now, page } = states[name];
  return { now: Date.parse(now), page: RolloutPageSchema.parse(page) };
}
