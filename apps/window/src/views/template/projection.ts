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

/** osdu-spi's version as the name line reads it: its newest release, and main's commit once past it. */
export function versionOf(head: NonNullable<Projection["head"]>): string {
  const sha = head.sha.slice(0, 7);
  if (!head.tag) return sha;
  return head.ahead ? `${head.tag}+${sha}` : head.tag;
}
