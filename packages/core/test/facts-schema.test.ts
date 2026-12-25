// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createContext } from "../src/context.js";
import type { Exec } from "../src/exec/port.js";
import { type AuthFacts, emptyFacts, type Facts } from "../src/facts.js";
import { factsSchema } from "../src/facts-schema.js";
import { type SweepArea, Sweeper, type SweepState } from "../src/sweep/sweeper.js";
import { upstream1116Overlay } from "./fixtures/upstream-1116-overlay.js";
import { fixtureFacts } from "./harness";

const cacheSchema = z.strictObject({});
type Cache = z.infer<typeof cacheSchema>;
const exec: Exec = {
  runJSON: async () => ({ ok: false, error: "offline", code: null }),
  runText: async () => ({ ok: false, error: "offline", code: null }),
};
const auth = { gh: { ok: true, detail: "signed in" }, glab: { ok: true, detail: "signed in" } };

function malformed(): Record<string, [string, unknown, (string | number)[]]> {
  const missing = fixtureFacts();
  const repo = Object.values(missing.github.data?.repos ?? {})[0];
  if (!repo) throw new Error("fixture has repos");
  Reflect.deleteProperty(repo, "prs");
  return {
    "a missing required field": ["prs", missing, ["github", "data", "repos", repo.repo, "prs"]],
    "a wrong type": [
      "ok",
      { ...emptyFacts(), auth: { data: { ...auth, gh: { ok: "yes", detail: "x" } } } },
      ["auth", "data", "gh", "ok"],
    ],
    "an unknown top-level key": ["stray", { ...emptyFacts(), stray: {} }, []],
    "a missing area": ["security", { ...emptyFacts(), security: undefined }, ["security"]],
  };
}

function sweeper(
  options: { areas?: SweepArea<Cache>[]; replay?: () => Promise<unknown>; stored?: unknown } = {},
) {
  const saved: SweepState<Cache>[] = [];
  const instance = new Sweeper<Cache>({
    ctx: createContext({ clock: { now: () => new Date("2026-11-05T07:00:00Z") } }),
    exec,
    persist: {
      load: async () => structuredClone(options.stored),
      save: async (state) => {
        saved.push(structuredClone(state));
      },
    },
    areas: options.areas ?? [],
    factsSchema,
    cacheSchema,
    emptyCache: () => ({}),
    ...(options.replay ? { replay: options.replay } : {}),
  });
  return { instance, saved };
}

describe("factsSchema", () => {
  it("parses the recorded rib fixture and empty facts without dropping a key", () => {
    const facts = fixtureFacts();
    expect(factsSchema.parse(structuredClone(facts))).toEqual(facts);
    expect(factsSchema.parse(emptyFacts())).toEqual(emptyFacts());
  });

  it("keeps upstream readiness, merge flags, cut diffs and sync ranges and loads an old MR", () => {
    const facts = upstream1116Overlay();
    expect(factsSchema.parse(facts)).toEqual(facts);
    const mr = facts.radar.data?.services.indexer?.mrs.find((entry) => entry.iid === 1036);
    if (!mr) throw new Error("Missing recorded MR");
    const legacy = structuredClone(facts);
    const legacyMr = legacy.radar.data?.services.indexer?.mrs.find((entry) => entry.iid === 1036);
    if (!legacyMr) throw new Error("Missing legacy MR");
    Object.assign(legacyMr, {
      pipeline: "success",
      cut: undefined,
      mergeStatus: undefined,
      hasConflicts: undefined,
    });
    const parsed = factsSchema.parse(legacy);
    const loaded = parsed.radar.data?.services.indexer?.mrs.find((entry) => entry.iid === 1036);
    expect(loaded?.iid).toBe(mr.iid);
    expect(loaded?.cut).toBeUndefined();
    expect(loaded?.mergeStatus).toBeUndefined();
    expect(loaded?.hasConflicts).toBeUndefined();
    expect(loaded).not.toHaveProperty("pipeline");
  });

  it("keeps a code alert's help, tags and flags, and parses one written before the sweep read them", () => {
    const facts = fixtureFacts();
    const repo = Object.values(facts.security.data ?? {}).find(
      (alerts) => (alerts.code?.length ?? 0) > 1,
    );
    const [first, second] = repo?.code ?? [];
    if (!first || !second) throw new Error("fixture has code alerts");
    Object.assign(first, {
      fullDescription: "Synthetic help.",
      tags: ["security", "external/cwe/cwe-352"],
      cut: true,
      verbatim: true,
    });
    expect(["fullDescription", "tags", "cut", "verbatim"].some((key) => key in second)).toBe(false);
    expect(factsSchema.parse(structuredClone(facts))).toEqual(facts);
  });

  it.each(Object.entries(malformed()))(
    "rejects %s, naming the path",
    (_name, [key, value, path]) => {
      const result = factsSchema.safeParse(value);
      expect(result.success).toBe(false);
      const issue = result.error?.issues[0];
      expect(issue?.path).toEqual(path);
      if (path.length === 0)
        expect(issue).toMatchObject({ code: "unrecognized_keys", keys: [key] });
    },
  );

  it("rejects a malformed replay and keeps the facts it had", async () => {
    const good: SweepState<Cache> = { facts: fixtureFacts(), cache: {}, reads: {} };
    let next: unknown = good;
    const { instance, saved } = sweeper({ replay: async () => structuredClone(next) });
    await instance.sweep();
    expect(instance.facts).toEqual(good.facts);
    for (const [, [, facts, path]] of Object.entries(malformed())) {
      next = { ...good, facts };
      const error = await instance.sweep().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(z.ZodError);
      expect((error as z.ZodError).issues[0]?.path).toEqual(["facts", ...path]);
      expect(instance.facts).toEqual(good.facts);
    }
    expect(saved).toEqual([]);
  });

  it("refuses a malformed commit, keeps the last good area data and saves only valid state", async () => {
    let data: unknown = auth;
    const { instance, saved } = sweeper({
      areas: [{ name: "auth", read: async () => ({ data: data as AuthFacts, reads: [] }) }],
    });
    await instance.sweep();
    expect(saved.at(-1)?.facts.auth.data).toEqual(auth);
    data = { ...auth, gh: { ok: "yes", detail: "x" } };
    await instance.sweep();
    expect(instance.facts.auth.data).toEqual(auth);
    expect(instance.facts.auth.error).toContain('"gh"');
    expect(saved).toHaveLength(2);
    expect(saved.at(-1)?.facts.auth.data).toEqual(auth);
    expect(factsSchema.safeParse(saved.at(-1)?.facts).success).toBe(true);
  });

  it("leaves the facts byte for byte as a parse of the whole would, area by area", async () => {
    const stored = {
      facts: { ...fixtureFacts(), rolloutStops: undefined, syncRanges: {}, serviceRuns: {} },
      cache: {},
      reads: {},
    };
    const { instance } = sweeper({
      stored,
      areas: [{ name: "auth", read: async () => ({ data: auth, reads: [] }) }],
    });
    for (let sweeps = 0; sweeps < 2; sweeps++) {
      await instance.sweep();
      expect(instance.facts.auth.data).toEqual(auth);
      expect(JSON.stringify(instance.facts)).toBe(
        JSON.stringify(factsSchema.parse(instance.facts)),
      );
      expect(instance.facts.github).toEqual(stored.facts.github);
      expect(instance.facts).toMatchObject({ syncRanges: {}, serviceRuns: {} });
    }
  });

  it("loads a snapshot the previous unchecked wiring saved, and refuses a malformed one", async () => {
    const legacy: SweepState<Cache>[] = [];
    const previous = new Sweeper<Cache>({
      ctx: createContext(),
      exec,
      persist: { load: async () => undefined, save: async (state) => void legacy.push(state) },
      areas: [{ name: "auth", read: async () => ({ data: auth, reads: [] }) }],
      factsSchema: z.custom<Facts>((value) => typeof value === "object" && value !== null),
      cacheSchema,
      emptyCache: () => ({}),
      prune: (facts) => Object.assign(facts, { ...fixtureFacts(), auth: facts.auth }),
    });
    await previous.sweep();
    const stored = JSON.parse(JSON.stringify(legacy.at(-1)));
    const current = sweeper({ stored });
    await current.instance.sweep();
    expect(current.instance.reads.persist).toBeUndefined();
    expect(current.instance.facts.github).toEqual(fixtureFacts().github);
    expect(current.instance.facts.auth.data).toEqual(auth);

    const bad = sweeper({ stored: { ...stored, facts: { ...stored.facts, stray: 1 } } });
    await bad.instance.sweep();
    expect(bad.instance.facts.github).toEqual({});
    expect(bad.saved.at(-1)?.reads.persist).toBeUndefined();
    expect(bad.instance.reads.persist?.[0]?.failure).toContain("Invalid persisted state");
  });
});
