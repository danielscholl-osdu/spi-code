// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { UpstreamPlace } from "@spi-code/contracts";
import { type Model, upstreamPlace } from "@spi-code/core";
import type { ProjectedBriefing } from "./briefing.js";
import type { WatchInput } from "./project.js";

/** The Upstream place, beside Today's rows, whose ids and Status its own rows keep. */
export function projectUpstream(
  model: Model,
  input: WatchInput,
  briefing: Pick<ProjectedBriefing, "lines" | "nextSyncAt">,
  now: Date,
): UpstreamPlace {
  return upstreamPlace({
    model,
    facts: input.facts,
    reads: input.reads,
    context: input.context,
    now,
    lines: briefing.lines,
    nextSyncAt: briefing.nextSyncAt,
  });
}
