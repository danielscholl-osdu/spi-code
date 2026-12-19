// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import type { ThreadEngine } from "@spi-code/threads";

export const ROLLOUT_SCOPE = "template";

export const rolloutTitle = (sha: string) => `Rollout ${sha.slice(0, 7)}`;

type Engine = Pick<ThreadEngine<unknown>, "list" | "create" | "unsettle">;

/** The rollout's thread for a template commit: reopened when settled, started when none can be read. */
export function rolloutThread(engine: Engine, sha: string): { id: string; reopened: boolean } {
  const found = engine
    .list()
    .find(({ thread, status }) => thread.rollout === sha && status !== "Can't be read");
  if (!found)
    return {
      id: engine.create({ scope: ROLLOUT_SCOPE, title: rolloutTitle(sha), rollout: sha }),
      reopened: false,
    };
  if (found.status !== "Settled") return { id: found.id, reopened: false };
  engine.unsettle(found.id);
  return { id: found.id, reopened: true };
}

/** The template commit whose rollout the sweep read as done; a rollout not read is never done. */
export function doneRollout(view: ViewSnapshot | undefined): string | undefined {
  const visual = view?.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (visual?.kind !== "rollout") return undefined;
  const { status, target } = visual.projection ?? {};
  return status?.state === "current" ? target?.sha : undefined;
}
