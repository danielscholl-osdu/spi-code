// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TemplateProjection, ViewSnapshot } from "@spi-code/contracts";

export type Projection = TemplateProjection;
export type Timeline = NonNullable<Projection["timeline"]>;
export type Todo = NonNullable<Projection["todo"]>;

/** The projection core supplied for the Template tab, or undefined before any rollout was read. */
export function rolloutProjection({
  briefing,
}: Pick<ViewSnapshot, "briefing">): Projection | undefined {
  const visual = briefing.places?.find(({ place }) => place === "engineering")?.visual;
  return visual?.kind === "rollout" ? visual.projection : undefined;
}
