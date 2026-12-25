// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fleetOf } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import type { ReadRecord } from "../../src/evidence/index.js";
import { type Exec, execOutputDelivery } from "../../src/exec/port.js";
import { emptyFacts } from "../../src/facts.js";
import { ForgeError, Gh, GraphqlBudget } from "../../src/forge.js";
import {
  type SweepArea,
  Sweeper,
  type SweepInput,
  type SweepPersist,
  type SweepProgress,
  sweepReadProgress,
} from "../../src/sweep/sweeper.js";

const measured = z.strictObject({
  at: z.iso.datetime().optional(),
  error: z.string().optional(),
  errorAt: z.iso.datetime().optional(),
});
const factsSchema = z.strictObject({
  fleet: measured,
  github: measured.extend({
    data: z
      .strictObject({
        repos: z.record(z.string(), z.never()),
        planned: z.record(z.string(), z.boolean()),
      })
      .optional(),
  }),
  runs: measured,
  approvals: measured,
  lifecycle: measured,
  details: measured,
  upstream: measured,
  radar: measured,
  template: measured,
  auth: measured.extend({
    data: z
      .strictObject({
        gh: z.strictObject({ ok: z.boolean(), detail: z.string() }),
        glab: z.strictObject({ ok: z.boolean(), detail: z.string() }),
      })
      .optional(),
  }),
  security: measured,
  sweep: z
    .strictObject({
      at: z.iso.datetime(),
      ms: z.number(),
      calls: z.number(),
      errors: z.number(),
    })
    .optional(),
});
const cacheSchema = z.strictObject({ entries: z.array(z.string()) });
type Cache = z.infer<typeof cacheSchema>;
const exec: Exec = {
  runJSON: async (_cmd, _args, opts) => ({
    ok: false,
    error: opts?.signal?.aborted ? "Command aborted." : "offline",
    code: null,
  }),
  runText: async (_cmd, _args, opts = {}) => {
    const delivery = execOutputDelivery(opts);
    delivery.push("stdout", "ok");
    delivery.finish();
    return opts.signal?.aborted
      ? { ok: false, error: "Command aborted.", code: null }
      : { ok: true, data: "ok" };
  },
};

function harness(initial?: unknown) {
  let time = Date.parse("2026-11-05T07:00:00Z");
  let stored = initial;
  let loads = 0;
  const clock = { now: () => new Date(time) };
  const persist: SweepPersist<Cache> = {
    load: async () => {
      loads++;
      return structuredClone(stored);
    },
    save: async (state) => {
      stored = structuredClone(state);
    },
  };
  const options = {
    ctx: createContext({ clock }),
    clock,
    exec,
    persist,
    factsSchema,
    cacheSchema,
    emptyCache: () => ({ entries: [] }),
  };
  return {
    options,
    advance: () => {
      time += 60_000;
    },
    stored: () => stored,
    loads: () => loads,
  };
}

function github(): Extract<SweepArea<Cache>, { name: "github" }> {
  return {
    name: "github",
    read: async ({ clock }) => ({
      data: { repos: {}, planned: {} },
      reads: [
        {
          source: "gh",
          object: "repositories",
          observedAt: clock.now().toISOString(),
          completeness: { kind: "cut", reason: "page limit", read: 1, total: 2 },
        },
      ],
    }),
  };
}

function deepFreeze(value: unknown): void {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const field of Object.values(value)) deepFreeze(field);
}

const signedIn = { gh: { ok: true, detail: "ready" }, glab: { ok: true, detail: "ready" } };

describe("Sweeper isolation", () => {
  function isolated() {
    const h = harness();
    const parsed: string[] = [];
    const mode = { wreck: false, badCache: false };
    const wreck = ({ facts, cache, reads }: SweepInput<Cache>) => {
      if (facts.auth.data) facts.auth.data.gh.ok = false;
      if (facts.github.data) facts.github.data.planned.changed = true;
      cache.entries.push("leaked");
      reads.auth = [];
      Reflect.set(reads.github?.[0] ?? {}, "object", "leaked");
    };
    const poll = vi.fn(async (input: SweepInput<Cache>) => {
      wreck(input);
      if (mode.wreck) throw new Error("poll failed");
      return { changed: false, settled: false };
    });
    const sweeper = new Sweeper({
      ...h.options,
      factsSchema: factsSchema.extend({
        auth: factsSchema.shape.auth.refine(({ data }) => !data || parsed.push("auth") > 0),
        github: factsSchema.shape.github.refine(({ data }) => !data || parsed.push("github") > 0),
      }),
      inflight: { has: () => true, poll },
      areas: [
        {
          ...github(),
          read: async (input) => {
            if (mode.wreck) {
              wreck(input);
              throw new Error("half way");
            }
            return github().read(input);
          },
        },
        {
          name: "auth",
          read: async ({ facts }) => {
            expect(facts.github.data?.planned).toEqual({});
            return { data: signedIn, reads: [] };
          },
        },
      ],
      afterAreas: async ({ cache }) => {
        if (mode.badCache) Reflect.set(cache, "entries", [42]);
      },
    });
    const freeze = () => {
      for (const part of [sweeper.facts, sweeper.cache, sweeper.reads])
        for (const field of Object.values(part)) deepFreeze(field);
      const { sweep: _sweep, ...facts } = sweeper.facts;
      return structuredClone({ facts, cache: sweeper.cache, reads: sweeper.reads });
    };
    return { h, sweeper, mode, parsed, freeze };
  }

  it("drops what a failed area or poll wrote to any area's facts, cache or reads", async () => {
    const { h, sweeper, mode, freeze } = isolated();
    await sweeper.sweep();
    const good = freeze();
    mode.wreck = true;
    await expect(sweeper.pollInflight()).rejects.toThrow("poll failed");
    expect(freeze()).toEqual(good);
    h.advance();
    await sweeper.sweep();
    expect(sweeper.facts.github).toEqual({
      ...good.facts.github,
      error: "half way",
      errorAt: h.options.clock.now().toISOString(),
    });
    expect(sweeper.facts.auth.data).toEqual(signedIn);
    expect(sweeper.cache).toEqual(good.cache);
    expect(sweeper.reads.github?.[0]).toMatchObject({
      object: "repositories",
      failure: "half way",
    });
    expect(sweeper.reads.auth).toHaveLength(1);
  });

  it("keeps what a finished poll wrote, without writing to the state it started from", async () => {
    const { sweeper, freeze } = isolated();
    await sweeper.sweep();
    freeze();
    await sweeper.pollInflight();
    expect(sweeper.facts.auth.data?.gh.ok).toBe(false);
    expect(sweeper.facts.github.data?.planned).toEqual({ changed: true });
    expect(sweeper.cache.entries).toEqual(["leaked"]);
    expect(sweeper.reads.auth).toEqual([]);
  });

  it("copies and parses only the fields an area reads or replaces", async () => {
    const { sweeper, parsed } = isolated();
    await sweeper.sweep();
    const { github: before, auth } = sweeper.facts;
    const cache = sweeper.cache.entries;
    const clone = vi.spyOn(globalThis, "structuredClone");
    parsed.length = 0;
    try {
      await sweeper.sweep();
      const cloned = clone.mock.calls.map(([value]) => value);
      expect(cloned).not.toContain(before);
      expect(cloned).not.toContain(auth);
      expect(cloned).not.toContain(cache);
      expect(cloned.filter((value) => value === sweeper.facts.github)).toHaveLength(1);
    } finally {
      clone.mockRestore();
    }
    // Each area parses its own field once, and the save parses both.
    expect(parsed).toEqual(["github", "auth", "github", "auth"]);
  });

  it("fails every area while a field written after the areas is invalid", async () => {
    const { sweeper, mode } = isolated();
    await sweeper.sweep();
    mode.badCache = true;
    await expect(sweeper.sweep()).rejects.toThrow("Invalid");
    await expect(sweeper.sweep()).rejects.toThrow("Invalid");
    for (const area of ["github", "auth"] as const)
      expect(sweeper.reads[area]?.[0]?.failure).toContain("Invalid");
    expect(sweeper.facts.github.data).toBeDefined();
  });
});

describe("Sweeper shell", () => {
  it("reports exact source boundaries and every outcome in sweep order", async () => {
    const h = harness();
    const calls: SweepProgress[] = [];
    const sweeper = new Sweeper({
      ...h.options,
      progress: (event) => calls.push(event),
      areas: [
        {
          name: "auth",
          read: async () => {
            expect(calls).toEqual([
              {
                kind: "source",
                source: "auth",
                state: "reading",
                startedAt: "2026-11-05T07:00:00.000Z",
              },
            ]);
            h.advance();
            return {
              data: { gh: { ok: true, detail: "ready" }, glab: { ok: true, detail: "ready" } },
              reads: [],
            };
          },
        },
        {
          ...github(),
          read: async (input) => {
            h.advance();
            const result = await github().read(input);
            return {
              ...result,
              reads: [
                ...result.reads,
                {
                  ...result.reads[0],
                  source: "other",
                  object: "repositories",
                  observedAt: input.clock.now().toISOString(),
                  completeness: { kind: "cut", reason: "size limit", read: 2, total: 4 },
                },
                {
                  source: "other",
                  object: "complete",
                  observedAt: input.clock.now().toISOString(),
                  completeness: { kind: "complete" },
                },
              ],
            };
          },
        },
        {
          name: "details",
          shouldRead: ({ cache }) => {
            cache.entries.push("deferred");
            return {
              state: "deferred",
              code: "budget",
              reason: "insufficient budget",
              resumeAt: "2026-11-05T08:00:00.000Z",
            };
          },
          read: async () => {
            throw new Error("must not read");
          },
        },
        {
          name: "upstream",
          shouldRead: () => false,
          read: async () => {
            throw new Error("must not read");
          },
        },
        {
          name: "radar",
          shouldRead: () => ({
            state: "throttled",
            code: "throttled",
            reason: "GitHub throttled GraphQL until 07:10",
            resumeAt: "2026-11-05T07:10:00.000Z",
          }),
          read: async () => {
            throw new Error("must not read");
          },
        },
        {
          name: "security",
          read: async () => {
            h.advance();
            throw new ForgeError(
              "GitHub throttled the query",
              null,
              "throttle",
              "2026-11-05T07:09:00.000Z",
            );
          },
        },
        {
          name: "fleet",
          read: async () => {
            h.advance();
            throw new Error("fleet unavailable");
          },
        },
      ],
      afterAreas: async ({ progress, clock }) => {
        progress?.({
          kind: "source",
          source: "releases",
          state: "reading",
          startedAt: clock.now().toISOString(),
        });
        h.advance();
        progress?.(sweepReadProgress("releases", [], clock.now().toISOString()));
      },
    });
    await expect(sweeper.sweep()).resolves.toBeUndefined();
    expect(calls).toEqual([
      { kind: "source", source: "auth", state: "reading", startedAt: "2026-11-05T07:00:00.000Z" },
      {
        kind: "source",
        source: "auth",
        state: "read",
        endedAt: "2026-11-05T07:01:00.000Z",
        completeness: { kind: "complete" },
      },
      { kind: "source", source: "github", state: "reading", startedAt: "2026-11-05T07:01:00.000Z" },
      {
        kind: "source",
        source: "github",
        state: "cut",
        endedAt: "2026-11-05T07:02:00.000Z",
        reason: "2 reads cut in gh, other: page limit; size limit",
        code: "limit",
        completeness: {
          kind: "cut",
          reason: "2 reads cut in gh, other: page limit; size limit",
          read: 3,
          total: 6,
        },
        incomplete: { count: 2, total: 3 },
      },
      {
        kind: "source",
        source: "details",
        state: "deferred",
        endedAt: "2026-11-05T07:02:00.000Z",
        code: "budget",
        reason: "insufficient budget",
        resumeAt: "2026-11-05T08:00:00.000Z",
      },
      { kind: "source", source: "upstream", state: "skipped", endedAt: "2026-11-05T07:02:00.000Z" },
      {
        kind: "source",
        source: "radar",
        state: "throttled",
        endedAt: "2026-11-05T07:02:00.000Z",
        code: "throttled",
        reason: "GitHub throttled GraphQL until 07:10",
        resumeAt: "2026-11-05T07:10:00.000Z",
      },
      {
        kind: "source",
        source: "security",
        state: "reading",
        startedAt: "2026-11-05T07:02:00.000Z",
      },
      {
        kind: "source",
        source: "security",
        state: "throttled",
        endedAt: "2026-11-05T07:03:00.000Z",
        code: "throttled",
        reason: "GitHub throttled the query",
        resumeAt: "2026-11-05T07:09:00.000Z",
        completeness: { kind: "complete" },
      },
      { kind: "source", source: "fleet", state: "reading", startedAt: "2026-11-05T07:03:00.000Z" },
      {
        kind: "source",
        source: "fleet",
        state: "failed",
        endedAt: "2026-11-05T07:04:00.000Z",
        code: "other",
        reason: "fleet unavailable",
        completeness: { kind: "complete" },
      },
      {
        kind: "source",
        source: "releases",
        state: "reading",
        startedAt: "2026-11-05T07:04:00.000Z",
      },
      {
        kind: "source",
        source: "releases",
        state: "read",
        endedAt: "2026-11-05T07:05:00.000Z",
        completeness: { kind: "complete" },
      },
    ]);
    expect(sweeper.cache.entries).toEqual(["deferred"]);
    expect(sweeper.facts.sweep?.errors).toBe(2);
  });

  it("reports failed subreads with their existing reason and completeness", async () => {
    const h = harness();
    const calls: SweepProgress[] = [];
    const sweeper = new Sweeper({
      ...h.options,
      progress: (event) => calls.push(event),
      areas: [
        {
          ...github(),
          read: async (input) => {
            const result = await github().read(input);
            return {
              ...result,
              reads: result.reads.map((r) => ({ ...r, failure: "one repo failed" })),
            };
          },
        },
      ],
    });
    await sweeper.sweep();
    expect(calls).toEqual([
      { kind: "source", source: "github", state: "reading", startedAt: "2026-11-05T07:00:00.000Z" },
      {
        kind: "source",
        source: "github",
        state: "failed",
        endedAt: "2026-11-05T07:00:00.000Z",
        reason: "one repo failed",
        code: "other",
        completeness: { kind: "cut", reason: "page limit", read: 1, total: 2 },
      },
    ]);
  });

  it("reports zero-second GraphQL throttles with the source notice time", async () => {
    const h = harness();
    const calls: SweepProgress[] = [];
    const limited: Exec = {
      ...exec,
      runText: async () => ({
        ok: true,
        data: JSON.stringify({ message: "Retry after 0 seconds." }),
        stderr: "gh: HTTP 429\n",
        exitCode: 1,
      }),
    };
    const gh = new Gh(
      limited,
      undefined,
      new GraphqlBudget(h.options.clock, async () => {
        throw new Error("A zero-second throttle must not sleep");
      }),
    );
    await new Sweeper({
      ...h.options,
      areas: [
        {
          ...github(),
          read: async (input) => {
            await gh.graphql("query { viewer { login } }");
            return github().read(input);
          },
        },
      ],
      progress: (event) => calls.push(event),
    }).sweep();
    expect(gh.budget.snapshot().calls).toBe(2);
    expect(calls.at(-1)).toMatchObject({
      kind: "source",
      source: "github",
      state: "throttled",
      code: "throttled",
      endedAt: "2026-11-05T07:00:00.000Z",
      resumeAt: "2026-11-05T07:00:00.000Z",
    });
    expect(calls.at(-1)).not.toHaveProperty("incomplete");
  });

  it.each(["beforeSweep", "afterAreas", "save", "replay"] as const)(
    "reports a terminal failure and preserves the rejection when %s throws",
    async (stage) => {
      const h = harness();
      const calls: SweepProgress[] = [];
      const failure = new Error(`${stage} unavailable`);
      const fail = () => {
        throw failure;
      };
      const sweeper = new Sweeper({
        ...h.options,
        areas: [github()],
        progress: (event) => calls.push(event),
        ...(stage === "beforeSweep" ? { beforeSweep: fail } : {}),
        ...(stage === "afterAreas" ? { afterAreas: async () => fail() } : {}),
        ...(stage === "save"
          ? { persist: { ...h.options.persist, save: async () => fail() } }
          : {}),
        ...(stage === "replay" ? { replay: async () => fail() } : {}),
      });
      await expect(sweeper.sweep()).rejects.toBe(failure);
      const throwingHook = new Sweeper({
        ...h.options,
        areas: [github()],
        progress: () => {
          throw new Error("observer failed");
        },
        ...(stage === "beforeSweep" ? { beforeSweep: fail } : {}),
        ...(stage === "afterAreas" ? { afterAreas: async () => fail() } : {}),
        ...(stage === "save"
          ? { persist: { ...h.options.persist, save: async () => fail() } }
          : {}),
        ...(stage === "replay" ? { replay: async () => fail() } : {}),
      });
      await expect(throwingHook.sweep()).rejects.toBe(failure);
      expect(calls).toEqual([
        ...(stage === "afterAreas" || stage === "save"
          ? [
              {
                kind: "source",
                source: "github",
                state: "reading",
                startedAt: "2026-11-05T07:00:00.000Z",
              },
              {
                kind: "source",
                source: "github",
                state: "cut",
                endedAt: "2026-11-05T07:00:00.000Z",
                reason: "page limit",
                code: "limit",
                completeness: { kind: "cut", reason: "page limit", read: 1, total: 2 },
                incomplete: { count: 1, total: 1 },
              },
            ]
          : []),
        {
          kind: "failed",
          endedAt: "2026-11-05T07:00:00.000Z",
          reason: `${stage} unavailable`,
          code: stage === "save" ? "save" : "other",
        },
      ]);
      expect(sweeper.sweeping).toBe(false);
    },
  );

  it("returns and persists identical results with absent, recording and throwing hooks", async () => {
    const run = async (progress?: (event: SweepProgress) => void) => {
      const h = harness();
      const records: ReadRecord[] = [];
      const sweeper = new Sweeper({
        ...h.options,
        areas: [
          github(),
          {
            name: "auth",
            read: async () => {
              throw new Error("offline");
            },
          },
          {
            name: "upstream",
            shouldRead: () => false,
            read: async () => {
              throw new Error("must not read");
            },
          },
          {
            name: "details",
            shouldRead: () => ({ state: "deferred", reason: "budget unknown" }),
            read: async () => {
              throw new Error("must not read");
            },
          },
        ],
        progress,
        afterAreas: async ({ clock, exec: port, progress }) => {
          progress?.({
            kind: "source",
            source: "releases",
            state: "reading",
            startedAt: clock.now().toISOString(),
          });
          await port.runText("fixture", []);
          records.push({
            source: "releases",
            object: "releases",
            observedAt: clock.now().toISOString(),
            completeness: { kind: "complete" },
          });
          h.advance();
          progress?.(sweepReadProgress("releases", records, clock.now().toISOString()));
        },
      });
      const result = await sweeper.sweep({ force: true });
      return {
        result,
        facts: sweeper.facts,
        cache: sweeper.cache,
        reads: sweeper.reads,
        model: sweeper.model,
        stored: h.stored(),
        records,
        loads: h.loads(),
      };
    };
    const calls: SweepProgress[] = [];
    const baseline = await run();
    expect(baseline).toEqual(await run((event) => calls.push(event)));
    expect(calls).toHaveLength(8);
    const throwing: SweepProgress[] = [];
    expect(baseline).toEqual(
      await run((event) => {
        throwing.push(event);
        throw new Error("observer failed");
      }),
    );
    expect(throwing).toEqual(calls);
  });

  it.each([
    { error: new ForgeError("opaque GitLab setup failure", null, "signin"), code: "signin" },
    { error: new ForgeError("opaque gateway reply", null, "gateway"), code: "unavailable" },
    { error: new ForgeError("opaque cut reply", null, "cut"), code: "limit" },
    { error: new Error("sign in or retry after a timeout"), code: "other" },
  ])(
    "uses $code for a typed failure without inferring it from display text",
    async ({ error, code }) => {
      const h = harness();
      const calls: SweepProgress[] = [];
      await new Sweeper({
        ...h.options,
        areas: [
          {
            name: "fleet",
            read: async () => {
              throw error;
            },
          },
        ],
        progress: (event) => calls.push(event),
      }).sweep();
      expect(calls.at(-1)).toMatchObject({
        kind: "source",
        source: "fleet",
        state: "failed",
        code,
        reason: error.message,
      });
    },
  );

  it("awaits areas in order, forwards ports and force, prunes, persists and rebuilds", async () => {
    const h = harness();
    const order: string[] = [];
    const sweeper = new Sweeper({
      ...h.options,
      areas: [
        {
          name: "auth",
          read: async ({ ctx, exec: port, facts, cache, force, clock }) => {
            expect(ctx).toBe(h.options.ctx);
            expect(facts).toEqual(emptyFacts());
            expect(force).toBe(true);
            expect(clock).toBe(h.options.clock);
            expect(await port.runText("gh", ["auth", "status"])).toEqual({ ok: true, data: "ok" });
            order.push("auth");
            cache.entries.push("keep", "drop");
            return {
              data: {
                gh: { ok: true, detail: "signed in" },
                glab: { ok: false, detail: "offline" },
              },
              reads: [],
            };
          },
        },
        {
          ...github(),
          read: async (input) => {
            expect(input.facts.auth.data?.gh.ok).toBe(true);
            order.push("github");
            return github().read(input);
          },
        },
      ],
      prune: (facts, cache, now) => {
        expect(facts.github.data).toBeDefined();
        expect(now).toEqual(h.options.clock.now());
        order.push("prune");
        cache.entries.pop();
      },
    });
    await sweeper.sweep({ force: true });
    expect(order).toEqual(["auth", "github", "prune"]);
    expect(sweeper.cache.entries).toEqual(["keep"]);
    expect(sweeper.model.measured).toBe(true);
    expect(h.stored()).toEqual({
      facts: sweeper.facts,
      cache: sweeper.cache,
      reads: sweeper.reads,
      resolvedServices: h.options.ctx.fleet.services,
      resolvedRollout: null,
    });
    expect(sweeper.facts.sweep).toMatchObject({ calls: 1, errors: 0 });
    expect(sweeper.reads.github?.[0]?.completeness.kind).toBe("cut");
  });

  it("keeps last-good data and provenance across repeated failures, then clears failure on recovery", async () => {
    const h = harness();
    let fails = false;
    const area = github();
    const progress: SweepProgress[] = [];
    const sweeper = new Sweeper({
      ...h.options,
      progress: (event) => progress.push(event),
      areas: [
        {
          ...area,
          read: async (input) => {
            if (fails) throw new Error("gh unreachable");
            const result = await area.read(input);
            return {
              ...result,
              reads: result.reads.map((record) => ({
                ...record,
                observedAt: new Date(input.clock.now().getTime() - 120_000).toISOString(),
              })),
            };
          },
        },
      ],
    });
    await sweeper.sweep();
    expect(progress.at(-1)).toMatchObject({ incomplete: { count: 1, total: 1 } });
    const good = structuredClone(sweeper.facts.github);
    const original = sweeper.reads.github?.[0]?.observedAt;
    expect(original).not.toBe(good.at);
    fails = true;
    for (let i = 0; i < 2; i++) {
      h.advance();
      await sweeper.sweep();
      expect(progress.at(-1)).not.toHaveProperty("incomplete");
      expect(sweeper.facts.github).toEqual({
        ...good,
        error: "gh unreachable",
        errorAt: h.options.clock.now().toISOString(),
      });
      expect(sweeper.reads.github?.[0]).toMatchObject({
        observedAt: h.options.clock.now().toISOString(),
        retainedFrom: original,
        failure: "gh unreachable",
        completeness: { kind: "cut", read: 1, total: 2 },
      });
      expect(sweeper.model.measured).toBe(true);
      expect(sweeper.facts.sweep?.errors).toBe(1);
    }
    fails = false;
    await sweeper.sweep();
    expect(sweeper.facts.github.error).toBeUndefined();
    expect(sweeper.reads.github?.[0]?.retainedFrom).toBeUndefined();
    expect(sweeper.reads.github?.[0]?.failure).toBeUndefined();
  });

  it("records cold failures without claiming retained data and continues to the next area", async () => {
    const h = harness();
    const sweeper = new Sweeper({
      ...h.options,
      areas: [
        {
          name: "auth",
          read: async () => {
            throw new Error("offline");
          },
        },
        github(),
      ],
    });
    await sweeper.sweep();
    expect(sweeper.facts.auth.data).toBeUndefined();
    expect(sweeper.reads.auth).toEqual([
      {
        source: "auth",
        object: "auth",
        observedAt: h.options.clock.now().toISOString(),
        completeness: { kind: "complete" },
        failure: "offline",
      },
    ]);
    expect(sweeper.model.measured).toBe(true);
  });

  it("does not invent retained provenance when persisted area reads are empty", async () => {
    const h = harness();
    const first = new Sweeper({ ...h.options, areas: [github()] });
    await first.sweep();
    const restored = new Sweeper({
      ...harness({ facts: first.facts, cache: first.cache, reads: { github: [] } }).options,
      areas: [
        {
          name: "github",
          read: async () => {
            throw new Error("offline");
          },
        },
      ],
    });
    await restored.sweep();
    expect(restored.facts.github.data).toEqual(first.facts.github.data);
    expect(restored.reads.github).toEqual([
      {
        source: "github",
        object: "github",
        observedAt: h.options.clock.now().toISOString(),
        completeness: { kind: "complete" },
        failure: "offline",
      },
    ]);
  });

  it.each(["facts", "cache"])(
    "rejects invalid area %s and rolls back its writes",
    async (invalid) => {
      const h = harness();
      let fails = false;
      const sweeper = new Sweeper({
        ...h.options,
        areas: [
          {
            ...github(),
            read: async (input) => {
              const result = await github().read(input);
              if (fails) {
                input.cache.entries.push("discard");
                if (input.facts.github.data) input.facts.github.data.planned.changed = true;
                if (invalid === "facts") Reflect.set(result.data, "planned", 42);
                else Reflect.set(input.cache, "entries", [42]);
              }
              return result;
            },
          },
        ],
      });
      await sweeper.sweep();
      const good = structuredClone(sweeper.facts.github);
      const reads = structuredClone(sweeper.reads.github);
      fails = true;
      h.advance();
      await expect(sweeper.sweep()).resolves.toBeUndefined();
      expect(sweeper.facts.github.data).toEqual(good.data);
      expect(sweeper.facts.github.at).toBe(good.at);
      expect(sweeper.cache).toEqual({ entries: [] });
      expect(sweeper.reads.github?.[0]).toMatchObject({
        failure: expect.stringContaining("Invalid"),
        retainedFrom: reads?.[0]?.observedAt,
      });
      expect(sweeper.facts.sweep?.errors).toBe(1);
      expect(sweeper.model.measured).toBe(true);
    },
  );

  it("does not turn a prior failed attempt into a retained observation", async () => {
    const h = harness();
    let fails = false;
    const sweeper = new Sweeper({
      ...h.options,
      areas: [
        {
          ...github(),
          read: async (input) => {
            if (fails) throw new Error("offline");
            const result = await github().read(input);
            return {
              ...result,
              reads: result.reads.map((record) => ({ ...record, failure: "one repo failed" })),
            };
          },
        },
      ],
    });
    await sweeper.sweep();
    fails = true;
    for (let i = 0; i < 2; i++) {
      h.advance();
      await sweeper.sweep();
      expect(sweeper.reads.github?.[0]?.failure).toBe("offline");
      expect(sweeper.reads.github?.[0]?.retainedFrom).toBeUndefined();
    }
  });

  it("round-trips facts, cache and reads through the persist port without sharing references", async () => {
    const h = harness();
    const first = new Sweeper({ ...h.options, areas: [github()] });
    first.cache.entries.push("cached");
    await first.sweep();
    const saved = structuredClone(h.stored());
    const second = new Sweeper({ ...h.options, areas: [] });
    await second.sweep();
    expect(h.stored()).toEqual(saved);
    expect(saved).toEqual({
      facts: second.facts,
      cache: second.cache,
      reads: second.reads,
      resolvedServices: h.options.ctx.fleet.services,
      resolvedRollout: null,
    });
    second.cache.entries.push("new");
    expect(first.cache.entries).toEqual(["cached"]);
    expect(second.model.measured).toBe(true);
    expect(h.loads()).toBe(2);
  });

  it("discards an invalid persisted cache but keeps valid facts and records the validation failure", async () => {
    const h = harness();
    const first = new Sweeper({ ...h.options, areas: [github()] });
    await first.sweep();
    const bad = harness({ facts: first.facts, cache: { entries: [42] }, reads: first.reads });
    const restored = new Sweeper({ ...bad.options, areas: [] });
    await restored.sweep();
    expect(restored.cache).toEqual({ entries: [] });
    expect(restored.facts.github).toEqual(first.facts.github);
    expect(restored.reads.persist?.[0]).toMatchObject({
      source: "persist",
      object: "cache",
      failure: expect.stringContaining("Invalid persisted state"),
    });
    expect(restored.model.measured).toBe(true);
  });

  it("discards invalid facts or read provenance before rebuilding", async () => {
    for (const initial of [
      { facts: { github: { data: "bad" } }, cache: { entries: [] }, reads: {} },
      {
        facts: emptyFacts(),
        cache: { entries: [] },
        reads: {
          github: [
            {
              source: "gh",
              object: "repos",
              observedAt: "yesterday",
              completeness: { kind: "complete" },
            },
          ],
        },
      },
    ]) {
      const h = harness(initial);
      const sweeper = new Sweeper({ ...h.options, areas: [] });
      await expect(sweeper.sweep()).resolves.toBeUndefined();
      expect(sweeper.model.measured).toBe(false);
      expect(sweeper.reads.persist?.[0]?.failure).toContain("Invalid persisted state");
    }
  });

  it("coalesces overlapping sweeps including initialization and can sweep again", async () => {
    const h = harness();
    let calls = 0;
    const sweeper = new Sweeper({
      ...h.options,
      areas: [
        {
          ...github(),
          read: async (input) => {
            calls++;
            return github().read(input);
          },
        },
      ],
    });
    const pending = sweeper.sweep();
    expect(sweeper.sweeping).toBe(true);
    expect(sweeper.sweep()).toBe(pending);
    await pending;
    expect(sweeper.sweeping).toBe(false);
    await sweeper.sweep();
    expect(calls).toBe(2);
    expect(h.loads()).toBe(1);
  });

  it("rebuilds the persisted model before a slow area completes", async () => {
    const h = harness();
    const first = new Sweeper({ ...h.options, areas: [github()] });
    await first.sweep();
    const gate: { release?: () => void; entered?: () => void } = {};
    const waiting = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      gate.entered = resolve;
    });
    const restored = new Sweeper({
      ...h.options,
      areas: [
        {
          ...github(),
          read: async (input) => {
            gate.entered?.();
            await waiting;
            return github().read(input);
          },
        },
      ],
    });
    const pending = restored.sweep();
    await entered;
    try {
      expect(restored.sweeping).toBe(true);
      expect(restored.model.measured).toBe(true);
      expect(restored.model.sweptAt).toBe(first.model.sweptAt);
    } finally {
      gate.release?.();
      await pending;
    }
  });

  it("records load failures and continues collecting from an empty state", async () => {
    const h = harness();
    const sweeper = new Sweeper({
      ...h.options,
      areas: [github()],
      persist: {
        ...h.options.persist,
        load: async () => {
          throw new Error("load unavailable");
        },
      },
    });
    await sweeper.sweep();
    expect(sweeper.reads.persist?.[0]).toMatchObject({
      object: "load",
      failure: "load unavailable",
    });
    expect(sweeper.model.measured).toBe(true);
    expect(h.stored()).toMatchObject({ reads: { github: sweeper.reads.github } });
    expect(h.stored()).not.toHaveProperty("reads.persist");
  });

  it.each(["load", "save"])(
    "clears a recovered %s failure in memory and after restart",
    async (kind) => {
      const h = harness();
      let fail = true;
      const sweeper = new Sweeper({
        ...h.options,
        areas: [github()],
        persist: {
          load: async () => {
            if (fail && kind === "load") throw new Error("cannot load");
            return h.options.persist.load();
          },
          save: async (state) => {
            if (fail && kind === "save") throw new Error("cannot save");
            await h.options.persist.save(state);
          },
        },
      });
      if (kind === "save") await expect(sweeper.sweep()).rejects.toThrow("cannot save");
      else await sweeper.sweep();
      expect(sweeper.reads.persist?.[0]?.object).toBe(kind);
      fail = false;
      await sweeper.sweep();
      expect(sweeper.reads.persist).toBeUndefined();
      expect(h.stored()).not.toHaveProperty("reads.persist");
      const restarted = new Sweeper({ ...h.options, areas: [] });
      await restarted.sweep();
      expect(restarted.reads.persist).toBeUndefined();
    },
  );

  it("does not restore legacy persisted diagnostics", async () => {
    const h = harness({
      facts: emptyFacts(),
      cache: { entries: [] },
      reads: {
        persist: [
          {
            source: "persist",
            object: "save",
            observedAt: "2026-11-05T07:00:00Z",
            completeness: { kind: "complete" },
            failure: "old failure",
          },
        ],
      },
    });
    const sweeper = new Sweeper({ ...h.options, areas: [] });
    await sweeper.sweep();
    expect(sweeper.reads.persist).toBeUndefined();
    expect(h.stored()).not.toHaveProperty("reads.persist");
  });

  it("exposes save failures instead of reporting durable success", async () => {
    const h = harness();
    const sweeper = new Sweeper({
      ...h.options,
      areas: [github()],
      persist: {
        load: h.options.persist.load,
        save: async () => {
          throw new Error("disk full");
        },
      },
    });
    await expect(sweeper.sweep()).rejects.toThrow("disk full");
    expect(sweeper.reads.persist?.[0]?.failure).toBe("disk full");
    expect(sweeper.model.measured).toBe(true);
    expect(sweeper.sweeping).toBe(false);
  });
});

describe("sweepReadProgress", () => {
  const at = "2026-11-09T06:00:00.000Z";
  const fleet = fleetOf(
    [
      { id: "unit", repo: "Azure/osdu-spi-unit", upstream: "osdu/unit", seeded: "2026-10-13" },
      {
        id: "crs-catalog",
        repo: "Azure/osdu-spi-crs-catalog",
        upstream: "osdu/crs",
        seeded: "2026-10-13",
      },
    ],
    "Azure/osdu-spi",
    null,
  );
  const read = (source: string, failure?: string): ReadRecord => ({
    source,
    object: "main:pom.xml",
    observedAt: at,
    completeness: { kind: "complete" },
    ...(failure === undefined ? {} : { failure }),
  });

  it("is cut and names the services when some reads failed and the rest read", () => {
    const records = [
      read("osdu/unit"),
      read("Azure/osdu-spi-unit", "gh: not readable"),
      read("Azure/osdu-spi-crs-catalog", "gh: not readable"),
    ];
    const outcome = sweepReadProgress("radar", records, at, undefined, undefined, fleet);
    expect(outcome).toMatchObject({
      state: "cut",
      incomplete: { count: 0, total: 3 },
      failed: { count: 2, services: ["unit", "crs-catalog"] },
    });
    expect(outcome).not.toHaveProperty("reason");
    expect(outcome).not.toHaveProperty("code");
  });

  it("names no service when a failed read is not a fork's", () => {
    const records = [read("osdu/unit"), read("Azure/osdu-spi-unit", "x"), read("elsewhere", "x")];
    expect(sweepReadProgress("radar", records, at, undefined, undefined, fleet)).toMatchObject({
      state: "cut",
      failed: { count: 2, services: [] },
    });
  });

  it("stays failed with its own code when every read failed or the area named the cause", () => {
    const all = [read("Azure/osdu-spi-unit", "offline"), read("osdu/unit", "offline")];
    expect(sweepReadProgress("radar", all, at, "unavailable", undefined, fleet)).toMatchObject({
      state: "failed",
      code: "unavailable",
      reason: "offline",
    });
    expect(sweepReadProgress("radar", all, at, undefined, undefined, fleet)).not.toHaveProperty(
      "failed",
    );
    const named = [read("gh", "signed out"), read("glab")];
    expect(sweepReadProgress("auth", named, at, "signin", "Sign in to gh")).toMatchObject({
      state: "failed",
      code: "signin",
      reason: "Sign in to gh",
    });
  });
});

describe("Sweeper skipped sources", () => {
  it("carries a not-due source's last cut read, and nothing when that read was whole", async () => {
    const h = harness();
    const calls: SweepProgress[] = [];
    let due = true;
    const sweeper = new Sweeper({
      ...h.options,
      progress: (event) => calls.push(event),
      areas: [
        { ...github(), shouldRead: () => due },
        {
          name: "upstream",
          shouldRead: () => due,
          read: async ({ clock }) => ({
            data: {} as never,
            reads: [
              {
                source: "glab",
                object: "master",
                observedAt: clock.now().toISOString(),
                completeness: { kind: "complete" },
              },
            ],
          }),
        },
      ],
    });
    await sweeper.sweep();
    due = false;
    h.advance();
    calls.length = 0;
    await sweeper.sweep();
    expect(calls).toEqual([
      {
        kind: "source",
        source: "github",
        state: "skipped",
        endedAt: "2026-11-05T07:01:00.000Z",
        completeness: { kind: "cut", reason: "page limit", read: 1, total: 2 },
        incomplete: { count: 1, total: 1 },
      },
      { kind: "source", source: "upstream", state: "skipped", endedAt: "2026-11-05T07:01:00.000Z" },
    ]);
  });
});

describe("Sweeper reused reads", () => {
  it("records the reads a read carried over from an earlier sweep, and none when all were read again", async () => {
    const h = harness();
    const calls: SweepProgress[] = [];
    let earlier: string | undefined;
    const record = (object: string, observedAt: string) => ({
      source: "gh",
      object,
      observedAt,
      completeness: { kind: "complete" as const },
    });
    const sweeper = new Sweeper({
      ...h.options,
      factsSchema: z.custom<ReturnType<typeof emptyFacts>>(),
      progress: (event) => calls.push(event),
      areas: [
        {
          name: "runs",
          read: async ({ clock }) => {
            const at = clock.now().toISOString();
            earlier ??= at;
            return {
              data: {} as never,
              reads: [
                record("jobs/1/logs", earlier),
                record("jobs/2/logs", earlier),
                record("runs", at),
              ],
            };
          },
        },
        {
          name: "approvals",
          read: async ({ clock }) => ({
            data: {} as never,
            reads: [record("waiting", clock.now().toISOString())],
          }),
        },
      ],
    });
    await sweeper.sweep();
    expect(calls.filter((event) => "reused" in event)).toEqual([]);
    h.advance();
    calls.length = 0;
    await sweeper.sweep();
    const ended = calls.filter((event) => event.kind === "source" && event.state !== "reading");
    expect(
      ended.map((event) => [event.source, "reused" in event ? event.reused : undefined]),
    ).toEqual([
      ["runs", { count: 2, from: earlier }],
      ["approvals", undefined],
    ]);
  });
});
