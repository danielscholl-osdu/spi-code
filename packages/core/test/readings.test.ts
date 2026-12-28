// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { watchFixtures } from "../../../scripts/watch-generated.mjs";
import { attentionOf, LEAD_TIME_MS } from "../src/attention.js";
import { buildBriefing, type FocusItem } from "../src/brief/index.js";
import { builtInFleet, fleetOf } from "../src/config.js";
import { createContext } from "../src/context.js";
import type { ReadRecord } from "../src/evidence/index.js";
import { emptyFacts, type Facts } from "../src/facts.js";
import { buildModel, type Model } from "../src/model/index.js";
import {
  NOT_READ,
  type PlaceReading,
  placeReading,
  type ReadingItem,
  serviceReading,
} from "../src/readings/index.js";
import { wordCount } from "../src/util.js";
import sweep from "./fixtures/upstream-1106.json";
import sweepReads from "./fixtures/upstream-1106-reads.json";
import { movingToJava } from "./java-moves.js";
import { internalNames, readingText } from "./reading-text.js";

const previous = process.env.TZ;
process.env.TZ = "America/Chicago";
afterAll(() => {
  if (previous === undefined) delete process.env.TZ;
  else process.env.TZ = previous;
});

const context = createContext({
  fleet: fleetOf(
    builtInFleet(fileURLToPath(new URL("./fixtures/upstream-services.json", import.meta.url))),
  ),
});
const facts: Facts = { ...emptyFacts(), ...(structuredClone(sweep) as unknown as Partial<Facts>) };
const now = new Date(facts.sweep?.at ?? "");
const model = buildModel(facts, now, {}, context);
const briefing = buildBriefing(model, { state: "clear", problems: [] }, now, context);
const items: FocusItem[] = [...briefing.focus, ...briefing.rest];
const radar = sweepReads.radar as unknown as ReadRecord[];
// The next sync as an instant; the window reads it in its own zone (18:00 in Chicago).
const SYNC = "2026-11-07T00:00:00.000Z";

// Storage's queued commits move Java, which waits for the fork's own pin even inside its sync PR.
const pinned = (() => {
  const m = buildModel(movingToJava(facts, ["storage"]), now, {}, context);
  const b = buildBriefing(m, { state: "clear", problems: [] }, now, context);
  return { model: m, items: [...b.focus, ...b.rest] };
})();

// Storage's open sync PR named for an upstream sha that isn't among its queued commits.
const unaimed = (() => {
  const f = structuredClone(facts);
  const pr = f.github.data?.repos["Azure/osdu-spi-storage"]?.prs.find((p) => p.number === 58);
  if (!pr) throw new Error("storage sync PR #58 is missing from the sweep");
  pr.title = "⬆️ Sync with upstream 0badc0de";
  const m = buildModel(f, now, {}, context);
  const b = buildBriefing(m, { state: "clear", problems: [] }, now, context);
  return { model: m, items: [...b.focus, ...b.rest] };
})();

// Indexer's two commits newer than sync PR #58's target listed ahead of it.
const reordered = (() => {
  const f = structuredClone(facts);
  const queue = f.upstream.data?.indexer?.commits;
  if (!queue || queue.length < 2)
    throw new Error("indexer's queued commits are missing from the sweep");
  queue.unshift(...queue.splice(-2));
  const m = buildModel(f, now, {}, context);
  const b = buildBriefing(m, { state: "clear", problems: [] }, now, context);
  return { model: m, items: [...b.focus, ...b.rest] };
})();

const service = (id: string) => serviceReading({ model, service: id, items, reads: radar, now });
const services = model.lines.map((line) => line.fork.id);

function clean(reading: PlaceReading<ReadingItem>): string[] {
  return readingText(reading).flatMap(internalNames);
}

describe("Upstream reading on the recorded 6 Nov sweep", () => {
  it("names the open sync PR for a move it holds and the next sync for one it does not", () => {
    const radarItem = (service: string, from = items) =>
      from.find((item) => item.id === `radar:${service}`);
    expect(radarItem("storage")).toBeUndefined();
    expect(radarItem("storage", pinned.items)).toMatchObject({
      title: "Sync PR #58 carries Java 25",
      sub: "11 commits in sync PR #58",
      effect: "11 commits wait in sync PR #58 and reach the fork when it merges.",
      next: "Move the fork's Java pin to 25 before merging sync PR #58.",
    });
    expect(radarItem("indexer")).toMatchObject({
      title: "Next sync carries os-core-common 10.0.0",
      sub: `2 commits queued · syncs at ${SYNC}`,
      effect: "2 commits reach the fork at the 18:00 sync.",
      next: "Absorb os-core-common 10.0.0 on the fork before the next Sync Upstream carries it.",
    });
    expect(radarItem("schema")).toMatchObject({
      title: "Next sync carries os-core-common 8.5.0",
      sub: `16 commits queued · syncs at ${SYNC}`,
      effect: "16 commits reach the fork at the 18:00 sync.",
    });
    expect(radarItem("storage", unaimed.items)).toMatchObject({
      title: "Next sync carries os-core-common 8.5.0",
      sub: `11 commits queued · syncs at ${SYNC}`,
      effect: "11 commits reach the fork at the 18:00 sync.",
    });
    expect(radarItem("indexer", reordered.items)).toMatchObject({
      title: "Next sync carries os-core-common 8.5.0",
      sub: `25 commits queued · syncs at ${SYNC}`,
      effect: "25 commits reach the fork at the 18:00 sync.",
    });
  });
});

it("holds nothing when the PR's lone target commit has an unreadable time", () => {
  const f = structuredClone(facts);
  const storage = f.upstream.data?.storage;
  const target = storage?.commits.at(-1);
  if (!storage || !target) throw new Error("storage's queued commits are missing from the sweep");
  storage.commits = [{ ...target, at: "not a time" }];
  const fork = buildModel(f, now, {}, context).upstream.forks.find((k) => k.service === "storage");
  expect(fork?.syncPr?.number).toBe(58);
  expect(fork?.syncPr?.holds).toBeUndefined();
});

describe("Radar items whose commits sit in their fork's open sync PR on the recorded 6 Nov sweep", () => {
  const NEXT_SYNC = "2026-11-07T00:00:00.000Z";
  const inLead = new Date(Date.parse(NEXT_SYNC) - 60 * 60 * 1000);
  const tier = (service: string, from = model, at = inLead) => {
    const id = `radar:${service}`;
    const subject = { id, ids: [id], rung: 1 };
    const previous = [{ ...subject, attention: "surface" as const, owned: false }];
    return attentionOf(subject, from, { now: at, leadTimeMs: LEAD_TIME_MS, previous });
  };
  const due = { at: NEXT_SYNC, before: "next sync" };
  const escalated = { attention: "interrupt", owned: false, due };
  const rebuilt = (edit: (f: Facts) => void) => {
    const f = structuredClone(facts);
    edit(f);
    return buildModel(f, now, {}, context);
  };
  // Storage's first queued commit dated after sync PR #58's target, so times don't confirm the order.
  const disordered = rebuilt((f) => {
    const commits = f.upstream.data?.storage?.commits;
    const [first, target] = [commits?.[0], commits?.at(-1)];
    if (!first || !target) throw new Error("storage's queued commits are missing from the sweep");
    first.at = new Date(Date.parse(target.at) + 60_000).toISOString();
  });
  // Storage's sync PR not among the PRs read.
  const unread = rebuilt((f) => {
    const repo = f.github.data?.repos["Azure/osdu-spi-storage"];
    if (!repo) throw new Error("storage's repo is missing from the sweep");
    repo.prs = repo.prs.filter((p) => p.number !== 58);
  });

  // Storage's filter without its top-level pom.xml rule, so the queued commits halt the next sync.
  const halting = rebuilt((f) => {
    const filter = f.radar.data?.filters.storage;
    if (!filter) throw new Error("storage's filter is missing from the sweep");
    filter.text = filter.text.replace(/^ {2}pom\.xml: keep\n/m, "");
  });

  it("keeps a held item at Surface with no due time while a queued fork's item escalates", () => {
    expect(tier("storage", pinned.model, now)).toEqual({ attention: "surface", owned: false });
    expect(tier("storage", pinned.model)).toEqual({ attention: "surface", owned: false });
    expect(tier("schema", model, now)).toEqual({ attention: "surface", owned: false, due });
    expect(tier("schema")).toEqual(escalated);
    expect(tier("indexer")).toEqual(escalated);
  });

  it("treats the item as queued when core can't prove the sync PR holds its commits", () => {
    const pr = disordered.upstream.forks.find((f) => f.service === "storage")?.syncPr;
    expect([pr?.number, pr?.holds]).toEqual([58, undefined]);
    expect(tier("storage", unaimed.model)).toEqual(escalated);
    expect(tier("storage", disordered)).toEqual(escalated);
    expect(tier("storage", unread)).toEqual(escalated);
  });

  it("still escalates a held item whose queued commits will halt the next sync", () => {
    const item = halting.queue.items.find((q) => q.id === "radar:storage");
    expect(item?.text).toMatch(/^next sync will halt on pom\.xml.* · 11 commits in sync PR #58$/);
    expect(tier("storage", halting)).toEqual(escalated);
    const m = structuredClone(halting);
    m.queue.items = m.queue.items.filter((q) => q.id === "radar:storage");
    expect(buildBriefing(m, { state: "clear", problems: [] }, now, context).headline).toBe(
      "Classify pom.xml on storage before the 18:00 sync.",
    );
  });

  it("names the sync PR in a held fork's queue text", () => {
    const text = (service: string, from = model) =>
      from.queue.items.find((q) => q.id === `radar:${service}`)?.text;
    expect(text("storage")).toBeUndefined();
    expect(text("storage", pinned.model)).toBe(
      "sync PR #58 carries Java 25 · 11 commits in sync PR #58",
    );
    expect(text("indexer")).toBe("next sync carries os-core-common 10.0.0 · 2 commits queued");
    expect(text("schema")).toBe("next sync carries os-core-common 8.5.0 · 16 commits queued");
    expect(text("storage", unaimed.model)).toBe(
      "next sync carries os-core-common 8.5.0 · 11 commits queued",
    );
  });

  it("keeps the next sync's time for a held will-halt item's effect and sub", () => {
    const b = buildBriefing(halting, { state: "clear", problems: [] }, now, context);
    const item = [...b.focus, ...b.rest].find((i) => i.id === "radar:storage");
    expect(item?.effect).toBe("11 commits reach the fork at the 18:00 sync.");
    expect(item?.sub).toBe(`11 commits queued · syncs at ${NEXT_SYNC}`);
  });

  it("groups a held item as a decision in its service reading, not before the next sync", () => {
    const group = (service: string, from: { model: Model; items: FocusItem[] }) =>
      serviceReading({ ...from, service, reads: radar, now })?.items.find(
        (i) => i.id === `radar:${service}`,
      )?.group;
    expect(group("storage", pinned)).toBe("Needs a decision");
    expect(group("indexer", { model, items })).toBe("Before 18:00");
    expect(group("schema", { model, items })).toBe("Before 18:00");
    expect(group("storage", unaimed)).toBe("Before 18:00");
  });

  it("names the sync PR in a held fork's queued cause", () => {
    const waits = (service: string, from = model) =>
      from.queue.items
        .find((q) => q.id === `radar:${service}`)
        ?.cause.find((f) => f.label === "queued")?.value;
    expect(waits("storage", pinned.model)).toBe("11 commits wait in sync PR #58");
    expect(waits("indexer")).toBe(
      "23 commits wait in sync PR #58; 2 more wait for the next Sync Upstream at 00:00Z",
    );
    expect(waits("schema")).toBe("16 commits wait for the next Sync Upstream at 00:00Z");
    expect(waits("storage", unaimed.model)).toBe(
      "11 commits wait for the next Sync Upstream at 00:00Z",
    );
  });

  it("keeps a dismissed item dismissed when its fork's sync PR comes to hold its commits", () => {
    const moving = movingToJava(facts, ["storage"]);
    const early = structuredClone(moving);
    const pr = early.github.data?.repos["Azure/osdu-spi-storage"]?.prs.find((p) => p.number === 58);
    if (pr) pr.title = "⬆️ Sync with upstream 0badc0de";
    const queued = buildModel(early, now, {}, context).queue.items.find(
      (q) => q.id === "radar:storage",
    );
    if (!queued?.fingerprint) throw new Error("storage's radar item is missing");
    const entry = { id: queued.id, fingerprint: queued.fingerprint };
    const held = buildModel(moving, now, { dismissed: [entry] }, context);
    expect(held.queue.dismissed.map((d) => d.item.id)).toEqual(["radar:storage"]);
    expect(held.queue.items.some((q) => q.id === "radar:storage")).toBe(false);
  });

  it("adds no next-sync time to the headline for a held radar lead", () => {
    const headline = (service: string, from = model) => {
      const m = structuredClone(from);
      m.queue.items = m.queue.items.filter((q) => q.id === `radar:${service}`);
      return buildBriefing(m, { state: "clear", problems: [] }, now, context).headline;
    };
    expect(headline("storage", pinned.model)).toBe("Move storage to Java 25.");
    expect(headline("indexer")).toBe("Absorb the toolchain move on indexer before the 18:00 sync.");
    expect(headline("storage", unaimed.model)).toBe(
      "Absorb the toolchain move on storage before the 18:00 sync.",
    );
  });
});

describe("Upstream reading before anything was read", () => {
  const empty = buildModel(emptyFacts(), now, {}, context);
  it("reads an unread service as not read yet", () => {
    const reading = serviceReading({
      model: empty,
      service: "partition",
      items: [],
      reads: [],
      now,
    });
    expect(reading?.tiles.map((tile) => tile.value)).toEqual([NOT_READ, NOT_READ, NOT_READ]);
  });
});

describe("Service readings on the recorded 6 Nov sweep", () => {
  it("keeps every service within five items, a 12-word headline and no internal names", () => {
    expect(services).toHaveLength(13);
    for (const id of services) {
      const reading = service(id);
      if (!reading) throw new Error(`no reading for ${id}`);
      expect(reading.items.length, id).toBeLessThanOrEqual(5);
      expect(wordCount(reading.headline), id).toBeLessThanOrEqual(12);
      expect(clean(reading), id).toEqual([]);
      expect(readingText(reading).join(" "), id).not.toMatch(/upstream MRs/i);
    }
  });

  it("reads entitlements in well under 150 words with a release review", () => {
    const reading = service("entitlements");
    if (!reading) throw new Error("no entitlements reading");
    const words = readingText(reading).reduce((sum, line) => sum + wordCount(line), 0);
    expect(words).toBeGreaterThanOrEqual(60);
    expect(words).toBeLessThanOrEqual(150);
    expect(reading.headline).toBe("Cascade stopped on a merge conflict.");
    expect(reading.tiles.map((tile) => tile.label)).toEqual(["Upstream", "Line", "Release review"]);
    expect(reading.items[0]).toMatchObject({ rung: 0, group: "Stopped" });
  });

  it("strips raw issue and check emoji from display text, keeping ids and evidence", () => {
    const reading = service("entitlements");
    if (!reading) throw new Error("no entitlements reading");
    expect(readingText(reading).join(" ")).not.toMatch(/\p{Extended_Pictographic}/u);
    const release = reading.items.find((item) => item.id.startsWith("release-red:"));
    expect(release?.title).toBe("Release PR #89 fails Code Coverage");
    for (const item of reading.items) {
      const raw = items.find((i) => i.id === item.id);
      if (item.id === "repo:entitlements") continue;
      expect(item.ids).toEqual(raw?.ids);
      expect(item.evidence).toEqual(raw?.evidence);
    }
    expect(reading.tiles[2]?.counts).toMatch(/^checks fail|^fails Code Coverage/);
  });

  it("shows only service-local items, leaving fleet aggregates to Today", () => {
    for (const id of services) {
      const reading = service(id);
      if (!reading) throw new Error(`no reading for ${id}`);
      for (const item of reading.items) expect(item.scope, id).toBe(id);
      expect(readingText(reading).join(" "), id).not.toMatch(/12 forks/);
    }
  });

  it("qualifies a service only on its own failed or cut reads, not on its blocked state", () => {
    expect(service("unit")?.qualifier).toBe(
      "A read failed for this service, so this reading could be missing something.",
    );
    const clean = radar.filter(
      (record) => record.failure === undefined && record.completeness.kind !== "cut",
    );
    const blocked = serviceReading({ model, service: "entitlements", items, reads: clean, now });
    expect(blocked?.headline).toBe("Cascade stopped on a merge conflict.");
    expect(blocked).not.toHaveProperty("qualifier");
  });

  it("does not call a read that was put off failed", () => {
    const [record] = radar;
    if (!record) throw new Error("no radar record");
    const { failure: _failure, ...good } = record;
    const put = {
      ...good,
      source: "Azure/osdu-spi-unit",
      completeness: { kind: "complete" } as const,
      failure: "GitHub throttled REST until later",
      retainedFrom: now.toISOString(),
    };
    const qualifier = (...reads: (typeof radar)[number][]) =>
      serviceReading({ model, service: "unit", items, reads, now })?.qualifier;
    expect(qualifier(put)).toBe(
      "Some reads were put off for this service, so this reading could be missing something.",
    );
    expect(qualifier(put, { ...put, failure: "HTTP 502" })).toBe(
      "A read failed and some reads were put off for this service, so this reading could be missing something.",
    );
  });

  it.each([false, true])(
    "uses window wording for truncated service reads (failed: %s)",
    (failed) => {
      const reads = radar
        .filter((record) => record.completeness.kind === "cut")
        .map((record) => ({ ...record, ...(failed ? { failure: "HTTP 502" } : {}) }));
      const reading = serviceReading({ model, service: "entitlements", items, reads, now });
      expect(reading?.qualifier).toContain("GitLab truncated this service's upstream diffs");
      expect(reading?.qualifier).not.toMatch(/\bcut\b/i);
      expect(reading?.qualifier).toContain(
        failed ? "a read failed" : "a toolchain move could be missing",
      );
    },
  );

  it("caps a service at five items and folds the rest", () => {
    const extra: FocusItem[] = Array.from({ length: 7 }, (_, n) => ({
      ...(items[0] as FocusItem),
      id: `extra:entitlements:${n}`,
      ids: [`extra:entitlements:${n}`],
      rung: 2,
      scope: "entitlements",
      title: `Extra ${n}`,
    }));
    const reading = serviceReading({
      model,
      service: "entitlements",
      items: [...items, ...extra],
      reads: radar,
      now,
    });
    expect(reading?.items).toHaveLength(5);
    expect(reading?.folded).toMatch(/^5 more items: /);
  });

  it("groups items by their projected due time when attention carries one", () => {
    const storage = items.filter((item) => item.scope === "storage" && item.rung === 1);
    const target = storage.find((item) => !item.id.startsWith("radar:"));
    if (!target) throw new Error("no storage decision");
    const due = { at: "2026-11-06T20:30:00.000Z", before: "release" };
    const reading = serviceReading({
      model,
      service: "storage",
      items: items.map((item) => (item === target ? { ...item, due } : item)),
      reads: radar,
      now,
    });
    expect(reading?.items[0]).toMatchObject({ id: target.id, group: "Before 14:30" });
  });

  it("returns null for a service the sweep has no line for", () => {
    expect(service("nowhere")).toBeNull();
  });
});

describe("placeReading", () => {
  const item = (n: number): ReadingItem => ({
    id: `i${n}`,
    ids: [`i${n}`],
    rung: 2,
    cls: "READY",
    scope: `s${n}`,
    title: `Title ${n}`,
    sub: "",
  });
  const tile = { label: "L", value: "V", counts: "things" };

  it("drops repeats, caps at five items and folds the rest into one line", () => {
    const reading = placeReading({
      headline: "H",
      tiles: [tile, tile, tile],
      groups: [
        { group: "A", items: [item(1), item(2), item(1)] },
        { group: "B", items: [item(3), item(4), item(5), item(6), item(7)] },
      ],
      extra: "Extra.",
    });
    expect(reading.items.map((i) => [i.id, i.group])).toEqual([
      ["i1", "A"],
      ["i2", "A"],
      ["i3", "B"],
      ["i4", "B"],
      ["i5", "B"],
    ]);
    expect(reading.folded).toBe("2 more items: s6 title 6, s7 title 7. Extra.");
    expect(reading).not.toHaveProperty("qualifier");
  });

  it("leaves nothing folded when everything fits", () => {
    expect(
      placeReading({
        headline: "H",
        tiles: [tile, tile, tile],
        groups: [{ group: "A", items: [item(1)] }],
      }).folded,
    ).toBeNull();
  });

  it("catches each internal name the window keeps in Detail", () => {
    expect(internalNames("fork_upstream ahead")).toEqual(["fork_upstream"]);
    expect(internalNames("gate 3 · PR #9")).toEqual(["gate N"]);
    expect(internalNames("two presses left")).toEqual(["presses"]);
    expect(internalNames("cut: 6 services")).toEqual(["cut as a label"]);
    expect(internalNames("GitLab truncated the upstream diffs")).toEqual([]);
  });
});

describe("Watch snapshot qualifiers", () => {
  it("keeps the internal word cut out of every emitted qualifier", () => {
    const snapshots = watchFixtures().filter(({ name }) => name.startsWith("snapshot"));
    expect(snapshots.length).toBeGreaterThan(0);
    let qualifiers = 0;
    for (const { name, path } of snapshots) {
      const snapshot: {
        readings: { anchor: unknown; content: PlaceReading<ReadingItem> | null }[];
      } = JSON.parse(readFileSync(path, "utf8"));
      expect(snapshot.readings.length, name).toBeGreaterThan(0);
      for (const { anchor, content } of snapshot.readings) {
        if (!content?.qualifier) continue;
        qualifiers++;
        expect(content.qualifier, `${name}: ${JSON.stringify(anchor)}`).not.toMatch(/\bcut\b/i);
      }
    }
    expect(qualifiers).toBeGreaterThan(0);
  });
});
