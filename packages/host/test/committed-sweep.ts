// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { DatabaseSync } from "node:sqlite";
import { cacheSchema, type Exec, emptyCache, factsSchema, Sweeper } from "@spi-code/core";
import { expect } from "vitest";
import { SweepService } from "../src/sweep/service.js";
import type { openThreadHost } from "../src/threads/wiring.js";
import type { syncTemplateFixture } from "./watch/sync-template-fixture.js";

/** Commits a sweep that read `saved`, and waits for the host to reconcile its cards from it. */
export async function commitSweep(
  {
    db,
    exec,
    host,
    appData,
  }: {
    db: DatabaseSync;
    exec: Exec;
    host: Pick<ReturnType<typeof openThreadHost>, "reconcileAll">;
    appData: string;
  },
  {
    context,
    facts,
    reads,
  }: Pick<ReturnType<typeof syncTemplateFixture>, "context" | "facts" | "reads">,
) {
  let reconcile: Promise<void> | undefined;
  const service = new SweepService({
    db,
    ctx: context,
    exec,
    factsSchema,
    fleet: context.stackRepo,
    appData,
    doctor: () => ({ state: "clear", problems: [] }),
    onError: (error) => {
      throw error;
    },
    onCommitted: (covered, coveredMerge) => {
      reconcile = host.reconcileAll(covered, coveredMerge);
    },
    createSweeper: (options) =>
      new Sweeper({
        ...options,
        cacheSchema,
        emptyCache,
        areas: [],
        persist: {
          ...options.persist,
          load: async () => ({ facts, reads, cache: emptyCache() }),
        },
      }),
  });
  try {
    expect(await service.start()).toBe(true);
    await reconcile;
  } finally {
    await service.stop();
  }
}
