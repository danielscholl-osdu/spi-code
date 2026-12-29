// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutPage } from "@spi-code/contracts";

const DAY = 24 * 60 * 60_000;

/** The sidebar row's second line, or nothing a day after every fork is Done or Taken out. */
export function rolloutRow(page: RolloutPage | undefined, now: number): string | undefined {
  if (!page) return undefined;
  const { bars, time, activity, readAt, done, total } = page;
  if (bars.every(({ state }) => state === "done" || state === "taken-out")) {
    const ended = time.kind === "done" ? time.finish : activity[0]?.at;
    if (!ended || now - Date.parse(ended) > DAY) return undefined;
  }
  return readAt ? `${done} of ${total} done` : "Not read";
}
