// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { byChange } from "./by-change.js";
import { openingStage, placeGaps, upstreamStage } from "./cells.js";
import { classifyUpstream, type UpstreamSource } from "./classify.js";
import type { UpstreamPlace } from "@spi-code/contracts";
import { openSection } from "./open.js";
import { queuedSection } from "./queued.js";
import { syncedSection } from "./synced.js";

export type { UpstreamSource } from "./classify.js";

/** The Upstream place: what is open upstream, what the next sync brings, and what the last ones brought. */
export function upstreamPlace(source: UpstreamSource): UpstreamPlace {
  const input = classifyUpstream(source);
  const stages = {
    open: upstreamStage("open", openSection(input), byChange(input, "open")),
    queued: upstreamStage("queued", queuedSection(input), byChange(input, "queued")),
    synced: upstreamStage("synced", syncedSection(input), byChange(input, "synced")),
  };
  return { opens: openingStage(stages), gaps: placeGaps(stages), stages };
}
