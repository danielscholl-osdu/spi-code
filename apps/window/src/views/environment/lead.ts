// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";

/** The environment's Running fact: the version core read and, while a run is in flight, that run. */
export function runningFact(snapshot: Pick<ViewSnapshot, "briefing">) {
  return snapshot.briefing.environment.facts.find(({ label }) => label === "Running");
}
