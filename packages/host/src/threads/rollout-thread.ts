// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import type { ThreadEngine } from "@spi-code/threads";

export const ROLLOUT_SCOPE = "template";

export const rolloutTitle = (sha: string) => `Rollout ${sha.slice(0, 7)}`;

type Engine = Pick<ThreadEngine<unknown>, "list" | "create">;

/** The one thread that follows a template commit's rollout, started the first time it is asked for. */
export function rolloutThread(engine: Engine, sha: string): string {
  const found = engine.list().find(({ thread }) => thread.rollout === sha);
  if (found) return found.id;
  return engine.create({ scope: ROLLOUT_SCOPE, title: rolloutTitle(sha), rollout: sha });
}

/** The template commit whose rollout the sweep read as done; a rollout not read is never done. */
export function doneRollout(view: ViewSnapshot | undefined): string | undefined {
  const visual = view?.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (visual?.kind !== "rollout") return undefined;
  const { status, target } = visual.projection ?? {};
  return status?.state === "current" ? target?.sha : undefined;
}
