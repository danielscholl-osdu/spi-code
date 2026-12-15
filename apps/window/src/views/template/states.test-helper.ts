// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type TemplateProjection,
  TemplateProjectionSchema,
  type ViewSnapshot,
} from "@spi-code/contracts";
import states from "./states-1215.json?raw";

const recorded: { anchor: string; states: Record<string, object> } = JSON.parse(states);

export const STATE_NAMES = ["today", "after", "released", "later", "broke"] as const;
export type StateName = (typeof STATE_NAMES)[number];

/** The wall clock the five states were written against. */
export const ANCHOR = Date.parse(recorded.anchor);

const EMPTY = {
  forks: [],
  groups: [],
  batch: { state: "unavailable", verb: "sync-template", count: 0, targets: [], excludedUnread: 0 },
};

type Drawn = TemplateProjection & {
  [K in "timeline" | "todo" | "status" | "head"]-?: NonNullable<TemplateProjection[K]>;
};

/** One of the canvas mock's five states as core would supply it, checked against the contract. */
export function stateProjection(name: StateName): Drawn {
  return TemplateProjectionSchema.parse({
    ...EMPTY,
    ...structuredClone(recorded.states[name]),
  }) as Drawn;
}

/** A sweep's Template tab holding one of the five states in place of what the sweep read. */
export function withState(
  body: ViewSnapshot,
  name: StateName,
  change?: (projection: Drawn) => void,
): ViewSnapshot {
  const next = structuredClone(body);
  const visual = next.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (visual?.kind !== "rollout" || !visual.projection)
    throw new Error("the sweep holds a rollout projection");
  const projection = { ...visual.projection, ...stateProjection(name) };
  change?.(projection);
  visual.projection = TemplateProjectionSchema.parse(projection);
  return next;
}
