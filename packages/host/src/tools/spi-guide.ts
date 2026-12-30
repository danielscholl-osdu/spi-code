// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import { type Guides, readGuides } from "../threads/context/guides.js";
import { SPI_GUIDE } from "../threads/context/knowledge.js";
import { redactSpiValue, type SpiRedactor } from "../threads/context/redaction.js";
import { buildGatedTool, checkStubTier, type GatedTool, type TierCheck } from "./registry.js";

/** A guide by id. It reads no sweep, so it answers before the first one is saved. */
export function spiGuideTool(
  journal: SpiRedactor,
  { guides }: Pick<Guides, "guides"> = readGuides(),
  check: TierCheck = checkStubTier,
): GatedTool {
  return buildGatedTool(
    { name: SPI_GUIDE, tier: "Read", milestone: "M3" },
    z.strictObject({ id: z.string().min(1) }),
    check,
    ({ id }) => {
      const wanted = id.trim().toLowerCase();
      const guide = guides.find((entry) => entry.id === wanted);
      const answer = guide
        ? {
            guide: guide.id,
            title: guide.title,
            from: guide.from,
            checked: guide.checked,
            steps: guide.steps,
          }
        : {
            found: false,
            reason: `No guide ${id}.`,
            guides: guides.map(({ id: known, when }) => ({ id: known, when })),
          };
      return JSON.stringify(redactSpiValue(answer, journal));
    },
    "One program guide by id: the steps for a kind of work that recurs, whether SPI Code or the operator wrote it, and what it was checked against when it says. It is standing knowledge, not a read of the sweep.",
  );
}
