// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { PLAN_STEPS, PlanSchema } from "@spi-code/contracts";
import { buildGatedTool } from "./registry.js";
import type { TurnToolOffer } from "./spi-reads.js";
import { UPDATE_PLAN } from "./tool-names.js";

const plan = {
  name: UPDATE_PLAN,
  tier: "Read",
  description: `Set this thread's plan, which the operator sees above the composer: up to ${PLAN_STEPS} short steps, each todo, doing, done or stopped. Each call replaces the whole list; an empty list clears it.`,
} as const;

export const updatePlanOffers: readonly TurnToolOffer[] = [
  {
    description: plan,
    bind: ({ signal }) =>
      buildGatedTool(
        { name: UPDATE_PLAN, tier: plan.tier, milestone: "M6" },
        PlanSchema,
        () => ({ allowed: true }),
        (steps) => {
          signal.throwIfAborted();
          return steps;
        },
        plan.description,
      ),
  },
];
