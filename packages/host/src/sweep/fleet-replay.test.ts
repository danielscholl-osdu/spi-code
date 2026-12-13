// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PROTOCOL_VERSION, type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import {
  buildModel,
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
import { ScopeRegistry } from "../scopes/registry.js";
import { createKnownServiceStore } from "../store/known-services.js";
import { createLeaseStore } from "../store/leases.js";
import { createSeenStore } from "../store/seen.js";
import { createSnapshotStore } from "../store/snapshots.js";
import { openRunStore } from "../store/store.js";
import { threadContext } from "../threads/context/provider.js";
import { ThreadRoutes } from "../threads/routes.js";
import { snapshotContext } from "../watch/context.js";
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
const discoveredCount = discovered.length;
const now = new Date(capturedAt);
const startup = createContext({
  clock: { now: () => now },
  fleet: fleetOf(builtInFleet(null)),
  words: "app",
  timeStyle: "instant",
});
const fleet = startup.stackRepo;
const repo = "Azure/osdu-spi-dataset";
const rollout = {
  schema: 1,
  lanes: 5,
  ordering: [{ service: "search", after: ["storage", "indexer"] }],
};
const rolloutText = JSON.stringify(rollout);
type ReplayMode = "pinned" | "unknown" | "missed" | "capped" | "paced" | "retained-rollout";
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

async function replay(mode?: ReplayMode, withHistory = false) {
  const knownServices = createKnownServiceStore(db);
  const scopes = new ScopeRegistry(startup.fleet.services, knownServices.list(fleet));
  const pinned = startup.fleet.forks.filter(({ id }) => id === "unit");
  const options = {
    ctx: startup,
    db,
    fleet,
    appData,
    exec,
    factsSchema,
    onError,
    doctor: () => ({ state: "clear" as const, problems: [] }),
  };
  const routes = new WatchRoutes({
    ...options,
    db: () => db,
    onResolvedServices: (services) => {
      knownServices.remember(fleet, services);
      scopes.replaceServices(services);
    },
  });
  const rerun = async (nextMode: ReplayMode | undefined = mode, nextWithHistory = withHistory) => {
    await service?.stop();
    const state = structuredClone(captured);
    const { facts, reads } = state;
    const discovery = facts.fleet.data;
    const dataset = facts.github.data?.repos[repo];
    if (!discovery || !dataset) throw new Error("Missing captured membership or repository");
    if (nextWithHistory) {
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
    if (nextMode === "unknown") {
      discovery.vars[repo] = null;
      if (reads.fleet)
        reads.fleet = reads.fleet.map((read) => ({
          ...read,
          completeness: {
            kind: "cut",
            reason: "fleet membership",
            read: discoveredCount - 1,
            total: discoveredCount,
          },
        }));
    }
    if (nextMode === "missed") {
      dataset.prs = [];
      dataset.prsUnread = true;
    }
    if (nextMode === "capped") dataset.openPrs = dataset.prs.length + 1;
    if (nextMode === "paced" || nextMode === "retained-rollout") {
      discovery.rollout = rolloutText;
      discovery.rolloutFrom = "Azure/osdu-spi:.github/fleet/rollout.json";
    }
    if (nextMode === "retained-rollout" && reads.fleet) {
      reads.fleet = [
        ...reads.fleet,
        {
          source: "Azure/osdu-spi",
          object: ".github/fleet/rollout.json",
          observedAt: now.toISOString(),
          retainedFrom: "2026-12-11T01:21:58.563Z",
          completeness: { kind: "complete" },
          failure: "HTTP 504",
        },
      ];
    }
    if ((nextMode === "missed" || nextMode === "capped") && reads.github) {
      reads.github = reads.github.map((record) =>
        record.object !== repo
          ? record
          : {
              ...record,
              ...(nextMode === "missed"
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
    service = new SweepService({
      ...options,
      ...(nextMode === "pinned"
        ? {
            fleetFiles: { services: "/pinned.json" },
            readFile: () => JSON.stringify(pinned),
          }
        : {}),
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
    return view;
  };
  const view = await rerun();
  return { view, routes, scopes, rerun };
}

function savedState() {
  const record = createSnapshotStore(db).latestSnapshot(fleet);
  if (!record) throw new Error("Replay did not persist a state");
  return sweepStateSchema(factsSchema, cacheSchema).parse(record.facts);
}

function rolloutModel(
  state: ReturnType<typeof savedState>,
  context: Parameters<typeof snapshotContext>[0],
) {
  return buildModel(state.facts, now, { reads: state.reads }, context);
}

function rolloutShape(model: ReturnType<typeof rolloutModel>) {
  return { lanes: model.lanes.cap, ordering: model.upstream.ordering };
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
    if (!services) throw new Error("Replay did not project services");
    expect(delivered.services?.map(({ service }) => service)).toEqual(services);
    const since = delivered.briefing.since;
    const history = delivered.briefing.today?.history;
    const sync = history?.rows.find(({ workflow }) => workflow === "sync");
    const savedSync = view.briefing.today?.history?.rows.find(
      ({ workflow }) => workflow === "sync",
    );
    if (!sync || !savedSync) throw new Error("Replay did not project sync history");
    expect(history?.from).toBe(since?.from);
    const historyServices = sync?.counts.flatMap(({ names }) => names).sort();
    expect(historyServices).toEqual(services.slice().sort());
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

it("starts in the saved roster and keeps dropped threads usable through a restart", async () => {
  expect(startup.fleet.forks).toHaveLength(13);
  const { view, routes, scopes, rerun } = await replay();
  const services = view.services?.map(({ service }) => service) ?? [];
  expect(services).toHaveLength(17);
  for (const service of ["dataset", "secret", "register", "notification"])
    expect(scopes.lookup(service)?.canStart).toBe(true);

  const restoredKnownServices = createKnownServiceStore(db);
  const restored = new ScopeRegistry(startup.fleet.services, restoredKnownServices.list(fleet));
  new WatchRoutes({
    db: () => db,
    fleet,
    ctx: startup,
    appData,
    exec,
    onError,
    onResolvedServices: (next) => {
      restoredKnownServices.remember(fleet, next);
      restored.replaceServices(next);
    },
  });
  expect(
    restored
      .list()
      .filter((scope) => scope.kind === "service" && scope.canStart)
      .map(({ id }) => id),
  ).toEqual(
    scopes
      .list()
      .filter((scope) => scope.kind === "service" && scope.canStart)
      .map(({ id }) => id),
  );

  const threads = new ThreadRoutes({
    db,
    storePath: join(appData, "runs.sqlite"),
    env: {},
    scopes,
    savedSweep: routes.savedSweep,
    git: async () => {
      throw new Error("Replay threads must remain in Asking.");
    },
    workspaces: () => {
      throw new Error("Replay threads must remain in Asking.");
    },
    runtime: async () => {
      throw new Error("Replay threads must not call Copilot.");
    },
  });
  const start = async (scope: string) => {
    const send = vi.fn();
    await threads.routes["thread.start"]?.(
      {
        version: PROTOCOL_VERSION,
        id: `start-${scope}`,
        kind: "request",
        type: "thread.start",
        payload: { scope },
      },
      send,
    );
    const message = send.mock.calls[0]?.[0];
    if (message?.type !== "thread.started") throw new Error("Thread did not start");
    return message.payload.threadId as string;
  };
  try {
    const threadIds = await Promise.all(services.map(start));
    const dataset = view.services?.findIndex(({ service }) => service === "dataset");
    if (dataset === undefined || dataset < 0) throw new Error("Dataset was not discovered");
    const existing = threadIds[dataset];
    if (!existing) throw new Error("Dataset thread was not created");

    const pinned = await rerun("pinned");
    expect(pinned.services?.map(({ service }) => service)).toEqual(["unit"]);
    expect(scopes.lookup("dataset")?.canStart).toBe(false);
    expect(
      scopes
        .list()
        .filter((scope) => scope.kind === "service" && scope.canStart)
        .map(({ id }) => id),
    ).toEqual(["unit"]);

    const list = vi.fn();
    threads.routes["threads.list"]?.(
      {
        version: PROTOCOL_VERSION,
        id: "list",
        kind: "request",
        type: "threads.list",
        payload: {},
      },
      list,
    );
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "threads.result",
        payload: {
          threads: expect.arrayContaining([
            expect.objectContaining({
              id: existing,
              thread: expect.objectContaining({ scope: "dataset" }),
            }),
          ]),
        },
      }),
    );
    await expect(start("dataset")).rejects.toThrow("Thread scope is unavailable.");

    const expected = scopes.lookup("dataset");
    db.prepare("INSERT INTO known_services (fleet, id, definition) VALUES (?, ?, ?)").run(
      fleet,
      "bad",
      JSON.stringify({ id: "bad" }),
    );
    const errors: unknown[] = [];
    const restartedKnownServices = createKnownServiceStore(db, (error) => errors.push(error));
    const restartedScopes = new ScopeRegistry(
      startup.fleet.services,
      restartedKnownServices.list(fleet),
    );
    new WatchRoutes({
      db: () => db,
      fleet,
      ctx: startup,
      appData,
      exec,
      onError,
      onResolvedServices: (next) => {
        restartedKnownServices.remember(fleet, next);
        restartedScopes.replaceServices(next);
      },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(z.ZodError);
    expect(restartedScopes.lookup("dataset")).toEqual(expected);
    const nextTurn = threadContext({
      scopes: restartedScopes,
      tools: [],
      redactor: { text: (text) => text },
    }).prepare({
      thread: { scope: "dataset" },
      message: { prompt: "Continue the existing thread." },
    });
    expect(nextTurn.instructions).toContain("origin Azure/osdu-spi-dataset on GitHub");
    expect(nextTurn.instructions).toContain("upstream ");

    await rerun();
    expect(scopes.lookup("dataset")?.canStart).toBe(true);
    await expect(start("dataset")).resolves.toEqual(expect.any(String));
  } finally {
    await threads.stop();
  }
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

it("projects the fleet rollout from the replay in the saved view", async () => {
  const { view } = await replay("paced");
  const state = savedState();
  const collectors = rolloutModel(
    state,
    resolveSweepContext({ ctx: startup }, state.facts).context,
  );

  expect(state.resolvedRollout).toEqual({
    lanes: rollout.lanes,
    ordering: rollout.ordering,
  });
  expect(rolloutShape(collectors)).toEqual({
    lanes: 5,
    ordering: rollout.ordering,
  });
  expect(view.briefing.flow.tiles).toContainEqual(
    expect.objectContaining({
      label: "Lanes",
      meter: { busy: expect.any(Number), cap: 5 },
    }),
  );
});

it("keeps a saved snapshot without rollout lanes or ordering unpaced", async () => {
  await replay();
  const state = savedState();
  const saved = rolloutModel(
    state,
    snapshotContext(startup, state.resolvedServices, state.resolvedRollout),
  );

  expect(state.resolvedRollout).toBeNull();
  expect(rolloutShape(saved)).toEqual({ lanes: null, ordering: [] });
});

it("keeps a retained rollout after a failed read with its not-read evidence", async () => {
  const { view } = await replay("retained-rollout");
  const state = savedState();
  const saved = rolloutModel(
    state,
    snapshotContext(startup, state.resolvedServices, state.resolvedRollout),
  );

  expect(rolloutShape(saved)).toEqual({
    lanes: 5,
    ordering: rollout.ordering,
  });
  expect(state.reads.fleet).toContainEqual(
    expect.objectContaining({
      object: ".github/fleet/rollout.json",
      failure: "HTTP 504",
      retainedFrom: "2026-12-11T01:21:58.563Z",
    }),
  );
  expect(view.areas.find(({ area }) => area === "fleet")).toMatchObject({
    envelope: { state: "failed" },
  });
  expect(view.reads).toContainEqual(
    expect.objectContaining({
      object: ".github/fleet/rollout.json",
      failure: "HTTP 504",
      retainedFrom: "2026-12-11T01:21:58.563Z",
    }),
  );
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
  const scopes = new ScopeRegistry(startup.fleet.services);
  new WatchRoutes({
    db: () => db,
    fleet,
    ctx: startup,
    appData,
    exec,
    onError,
    onResolvedServices: (services) => scopes.replaceServices(services),
  });
  expect(scopes.lookup("partition")?.canStart).toBe(true);
  expect(scopes.lookup("dataset")).toBeUndefined();
});
