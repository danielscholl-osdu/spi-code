// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PROTOCOL_VERSION, type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import {
  builtInFleet,
  cacheSchema,
  createContext,
  emptyCache,
  emptyFacts,
  factsSchema,
  fleetOf,
  resolveSweepContext,
  Sweeper,
  sweepStateSchema,
} from "@spi-code/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { WatchRoutes } from "../process/routes.js";
import { createLeaseStore } from "../store/leases.js";
import { createSeenStore } from "../store/seen.js";
import { createSnapshotStore } from "../store/snapshots.js";
import { openRunStore } from "../store/store.js";
import { baselineItems } from "../watch/seen.js";
import { SweepService } from "./service.js";

const raw = z
  .object({
    facts: z.record(z.string(), z.unknown()),
    reads: z.unknown(),
    releases: z.record(z.string(), z.unknown()),
  })
  .parse(
    JSON.parse(readFileSync(new URL("./fixtures/fleet-cursor-1342.json", import.meta.url), "utf8")),
  );
const cache = emptyCache();
const captured = sweepStateSchema(factsSchema, cacheSchema).parse({
  facts: { ...emptyFacts(), ...raw.facts },
  reads: raw.reads,
  cache: { ...cache, releases: { ...cache.releases, ...raw.releases } },
});
const capturedAt = captured.facts.sweep?.at;
const discovered = captured.facts.fleet.data?.forks;
if (!capturedAt || !discovered) throw new Error("Incomplete captured sweep");
const now = new Date(capturedAt);
const startup = createContext({
  clock: { now: () => now },
  fleet: fleetOf(builtInFleet(null)),
  words: "app",
  timeStyle: "instant",
});
const fleet = startup.stackRepo;
const repo = "Azure/osdu-spi-dataset";
const exec = {
  runJSON: async () => {
    throw new Error("Snapshot replay must not call a forge");
  },
  runText: async () => {
    throw new Error("Snapshot replay must not call a forge");
  },
};

let appData: string;
let db: DatabaseSync;
let service: SweepService | undefined;

beforeEach(() => {
  appData = mkdtempSync(join(tmpdir(), "spi-fleet-replay-"));
  const path = join(appData, "runs.sqlite");
  openRunStore(path).close();
  db = new DatabaseSync(path);
});

afterEach(async () => {
  await service?.stop();
  service = undefined;
  db.close();
  await rm(appData, { recursive: true, force: true });
});

const onError = (error: unknown) => {
  throw error;
};

async function replay(mode?: "pinned" | "unknown" | "missed" | "capped", withHistory = false) {
  const state = structuredClone(captured);
  const { facts, reads } = state;
  const discovery = facts.fleet.data;
  const dataset = facts.github.data?.repos[repo];
  if (!discovery || !dataset) throw new Error("Missing captured membership or repository");
  if (withHistory) {
    for (const repository of [repo, "Azure/osdu-spi-unit"]) {
      const runs = facts.runs.data?.[repository];
      const run = runs?.main[0];
      if (!runs || !run) throw new Error(`Missing captured run for ${repository}`);
      runs.sync = [
        {
          ...run,
          name: "Sync Upstream",
          path: ".github/workflows/sync.yml",
          createdAt: new Date(now.getTime() - 2 * 3_600_000).toISOString(),
          updatedAt: new Date(now.getTime() - 3_600_000).toISOString(),
        },
      ];
    }
  }
  if (mode === "unknown") discovery.vars[repo] = null;
  if (mode === "missed") {
    dataset.prs = [];
    dataset.prsUnread = true;
  }
  if (mode === "capped") dataset.openPrs = dataset.prs.length + 1;
  if ((mode === "missed" || mode === "capped") && reads.github) {
    reads.github = reads.github.map((record) =>
      record.object !== repo
        ? record
        : {
            ...record,
            ...(mode === "missed"
              ? { failure: "Not reachable" }
              : {
                  completeness: {
                    kind: "cut",
                    reason: "GitHub pull request page limit",
                    read: dataset.prs.length,
                    total: dataset.prs.length + 1,
                  },
                }),
          },
    );
  }
  const pinned = startup.fleet.forks.filter(({ id }) => id === "unit");
  const options = {
    ctx: startup,
    db,
    fleet,
    appData,
    exec,
    factsSchema,
    onError,
    ...(mode === "pinned"
      ? {
          fleetFiles: { services: "/pinned.json" },
          readFile: () => JSON.stringify(pinned),
        }
      : {}),
    doctor: () => ({ state: "clear" as const, problems: [] }),
  };
  const routes = new WatchRoutes({ ...options, db: () => db });
  service = new SweepService({
    ...options,
    createSweeper: routes.sweeper(
      (opts) =>
        new Sweeper({
          ...opts,
          areas: [],
          cacheSchema,
          emptyCache,
          context: (loaded) => resolveSweepContext(opts, loaded).context,
          persist: {
            ...opts.persist,
            load: async () => state,
          },
        }),
    ),
  });
  expect(await service.start()).toBe(true);
  const view = service.latest();
  if (!view) throw new Error("Replay did not save a snapshot");
  return { view, routes };
}

function release(view: ViewSnapshot) {
  const { causes, fleet: flow } = view.briefing.today ?? {};
  if (!causes || !flow) throw new Error("Replay did not project Today");
  const row = causes.rows.find(({ kind, repository }) => kind === "release" && !repository);
  if (!row) throw new Error("Replay did not project the release row");
  return { row, notRead: causes.notRead.release, flow };
}

async function flushSince(routes: WatchRoutes, view: ViewSnapshot) {
  const at = Date.parse(view.sweptAt) - 6 * 3_600_000;
  expect(
    createSeenStore(db).acknowledge(fleet, view.cursor, baselineItems(view.briefing), at),
  ).toBe(true);
  const send = vi.fn();
  await routes.routes["view.subscribe"]?.(
    {
      version: PROTOCOL_VERSION,
      id: "subscribe",
      kind: "request",
      type: "view.subscribe",
      payload: { fromCursor: 0 },
    },
    send,
  );
  const message = send.mock.calls.find(([message]) => message.type === "view.snapshot")?.[0];
  if (!message) throw new Error("Replay did not deliver a snapshot");
  const delivered = ViewSnapshotSchema.parse(message.payload);
  expect(delivered.briefing.since).toMatchObject({
    basis: "seen",
    from: new Date(at).toISOString(),
  });
  return delivered;
}

it.each(["discovered", "pinned"] as const)(
  "delivers since slots and history for the saved %s roster after a seen baseline",
  async (mode) => {
    const { view, routes } = await replay(mode === "pinned" ? mode : undefined, true);
    const delivered = await flushSince(routes, view);
    const services = view.services?.map(({ service }) => service);
    expect(delivered.services).toEqual(view.services);
    const since = delivered.briefing.since;
    const history = delivered.briefing.today?.history;
    const sync = history?.rows.find(({ workflow }) => workflow === "sync");
    const savedSync = view.briefing.today?.history?.rows.find(
      ({ workflow }) => workflow === "sync",
    );
    expect(history?.from).toBe(since?.from);
    const historyServices = sync?.counts.flatMap(({ names }) => names).sort();
    expect(historyServices).toEqual(services?.slice().sort());
    expect(sync).toEqual(savedSync);
    expect(since?.rows.map(({ slots }) => slots.map(({ service }) => service))).toEqual([
      services,
      services,
    ]);
  },
);

it("saves and inspects 17 discovered forks from a 13-fork startup fleet", async () => {
  expect(startup.fleet.forks).toHaveLength(13);
  const { view, routes } = await replay();
  expect(view.services).toHaveLength(17);
  expect(view.services?.map(({ service }) => service)).toEqual(
    discovered.map(({ service }) => service),
  );
  const { row, notRead, flow } = release(view);
  expect(row).toMatchObject({ count: 5, forkCount: 5, age: "10d" });
  expect(notRead).toEqual([]);
  expect(flow.doors.find(({ id }) => id === "release")).toMatchObject({ count: 5, notRead: [] });
  const unit = view.services?.find(({ service }) => service === "unit")?.home;
  expect(unit?.doors.find(({ id }) => id === "release")).toMatchObject({ count: 1 });
  expect(unit?.releasePr?.age).toBe("10d");
  expect(flow.gaps).toEqual([]);
  expect(
    view.areas.filter(({ envelope }) =>
      ["unread", "failed", "incomplete"].includes(envelope.state),
    ),
  ).toEqual([]);

  const send = vi.fn();
  const id = "station:dataset:main";
  await routes.routes["inspect.request"]?.(
    {
      version: PROTOCOL_VERSION,
      id: "inspect",
      kind: "request",
      type: "inspect.request",
      payload: { id },
    },
    send,
  );
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "inspect.result" }));
  expect(await routes.savedSweep()?.inspect(id)).toMatchObject({ kind: "station", result: { id } });
});

it("saves the pinned fleet, and inspection uses it even under different startup configuration", async () => {
  const { view } = await replay("pinned");
  expect(view.services?.map(({ service }) => service)).toEqual(["unit"]);
  const routes = new WatchRoutes({
    db: () => db,
    fleet,
    appData,
    exec,
    onError,
    ctx: createContext({ ...startup, fleet: fleetOf([]) }),
  });
  expect(await routes.savedSweep()?.inspect("station:unit:main")).toBeDefined();
  expect(await routes.savedSweep()?.inspect("station:dataset:main")).toBeUndefined();
});

it("keeps an unresolved release visible with a membership note but outside confirmed forks", async () => {
  const { view } = await replay("unknown");
  const { row, notRead, flow } = release(view);
  expect(view.services?.some(({ service }) => service === "dataset")).toBe(false);
  expect(row).toMatchObject({ count: 4, forkCount: 4 });
  expect(row.forks).toContainEqual(expect.objectContaining({ group: "unknown", count: 1 }));
  expect(row.age).toBeUndefined();
  expect(notRead).toEqual([]);
  expect(flow.gaps).toEqual([]);
});

it.each(["missed", "capped"] as const)(
  "counts a %s fork PR read once in the header",
  async (mode) => {
    const { view } = await replay(mode);
    const { row, notRead, flow } = release(view);
    expect(row).toMatchObject({ count: 4, forkCount: 4 });
    expect(row.age).toBeUndefined();
    expect(notRead).toEqual(["dataset: release PRs"]);
    expect(flow.doors.find(({ id }) => id === "release")?.notRead).toEqual(["dataset"]);
    expect(flow.gaps).toEqual([expect.objectContaining({ fork: "dataset", parts: ["pulls"] })]);
  },
);

it("loads an older saved view without changing its projection or inspection roster", async () => {
  const { view } = await replay("pinned");
  await service?.stop();
  const snapshots = createSnapshotStore(db);
  const record = snapshots.latestSnapshot(fleet);
  if (!record) throw new Error("Missing snapshot");
  const { resolvedServices: _, ...oldState } = record.facts as { resolvedServices?: unknown };
  const time = now.getTime();
  const fence = createLeaseStore(db).acquire(fleet, "legacy", 60_000, time);
  if (fence === undefined) throw new Error("Missing lease");
  const cursor = snapshots.writeSnapshot(
    { fleet, owner: "legacy", fence },
    oldState,
    record.envelope,
    time,
  );
  const routes = new WatchRoutes({ db: () => db, fleet, ctx: startup, appData, exec, onError });
  expect(routes.savedSweep()?.view).toEqual({ ...view, cursor });
  const delivered = await flushSince(routes, { ...view, cursor });
  expect(delivered.briefing.since?.rows[0]?.slots.map(({ service }) => service)).toEqual(
    startup.fleet.forks.map(({ id }) => id),
  );
  expect(await routes.savedSweep()?.inspect("station:partition:main")).toBeDefined();
  expect(await routes.savedSweep()?.inspect("station:dataset:main")).toBeUndefined();
});
