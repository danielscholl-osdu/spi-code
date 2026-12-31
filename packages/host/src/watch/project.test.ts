// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { ViewSnapshotSchema } from "@spi-code/contracts";
import {
  buildBriefing,
  buildModel,
  detectCampaigns,
  emptyCache,
  type ReadRecord,
} from "@spi-code/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import {
  appStyle,
  fixtureInput,
  mixedFixtureInput,
  mixedSnapshotPath,
  oracle,
  recordedInput,
  recordedSnapshotPath,
  snapshotPath,
} from "../../test/watch/snapshot-fixture.js";
import * as attention from "./attention.js";
import { projectWatch, type WatchInput } from "./project.js";
import { readingFor } from "./readings.js";
import * as seen from "./seen.js";

process.env.TZ = "UTC";

// The rib reaches a code finding that names no file as shipped code; SPI Code reaches it as
// repository settings, so osdu-spi's Branch-Protection and Code-Review leave the shipped tallies.
function settingsReach(briefing: unknown): unknown {
  const text = JSON.stringify(briefing)
    .replace("and 13 high code-scanning alerts.", "and 11 high code-scanning alerts.")
    .replace(
      "critical or high in shipped code · 3 rules",
      "critical or high in shipped code · 1 rule",
    )
    .replace(
      "1 alert in SPI-owned shipped code at repository settings, found by Scorecard.",
      "1 alert in SPI-owned repository settings, found by Scorecard.",
    )
    .replaceAll("SPI · shipped · repository settings", "SPI · repository settings")
    // legal's open sync PR already holds all its queued commits, so the next sync opens and updates none.
    .replace(
      "Upstream sync at 10-22 00:00 opens 1 PR (entitlements halts instead) that share these lanes.",
      "Upstream sync at 10-22 00:00 opens no PR (entitlements halts instead).",
    )
    .replace(
      "Sync Upstream updates 1 prepared PR in place.",
      "Sync Upstream has nothing new to open or update.",
    );
  const out = JSON.parse(text);
  const fact = out.repositories.facts.find(
    (f: { label: string }) => f.label === "Code scanning · ours",
  );
  fact.figure = "11";
  const row = out.repositories.rows.find((r: { id: string }) => r.id === "repo:osdu-spi");
  row.cells.codeScanning = { ...row.cells.codeScanning, text: "0", tone: "neutral" };
  return out;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Watch projection", () => {
  it("projects window defaults for every queue item and place anchor", () => {
    const snapshot = projectWatch(fixtureInput());
    const items = [...snapshot.briefing.focus, ...snapshot.briefing.rest];
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item).toMatchObject({
        attention: item.rung === 0 ? "interrupt" : "surface",
        owned: false,
      });
    }
    expect(Object.fromEntries(items.filter((i) => i.due).map((i) => [i.id, i.due]))).toEqual({
      "halt:entitlements": { at: snapshot.briefing.nextSyncAt, before: "next sync" },
    });
    const input = fixtureInput();
    expect(snapshot.campaigns).toEqual(
      detectCampaigns(buildModel(input.facts, input.context.clock.now(), {}, input.context)),
    );
    expect(snapshot.seen).toEqual({ cursor: null, since: [] });
    expect(snapshot.readings.map(({ anchor }) => anchor)).toEqual([
      ...["program", "environment", "engineering", "releases"].map((kind) => ({ kind })),
      ...snapshot.stations.map(({ service }) => ({ kind: "service", id: service })),
      ...snapshot.releases.lines.map(({ month }) => ({ kind: "release-month", month })),
      ...snapshot.campaigns.map(({ id }) => ({ kind: "campaign", id })),
    ]);
    for (const { anchor, content } of snapshot.readings) {
      if (
        anchor.kind === "program" ||
        anchor.kind === "environment" ||
        anchor.kind === "service" ||
        anchor.kind === "releases" ||
        anchor.kind === "release-month" ||
        anchor.kind === "engineering"
      ) {
        expect(content?.tiles).toHaveLength(anchor.kind === "environment" ? 1 : 3);
        expect(content?.items.length).toBeLessThanOrEqual(5);
      } else expect(content).toBeNull();
    }
  });

  it("passes settings, previous states, baseline and projected tiers through the feature seams", () => {
    const previous = projectWatch(fixtureInput()).briefing;
    const items = [...previous.focus, ...previous.rest];
    const first = items[0];
    if (!first) throw new Error("Missing fixture item");
    const input: WatchInput = {
      ...fixtureInput(),
      cursor: 20,
      attention: { leadTimeMs: 60_000, previous: items },
      baseline: { cursor: 3, items },
    };
    const tier = vi
      .spyOn(attention, "itemAttention")
      .mockReturnValue({ attention: "interrupt", owned: false });
    const baseline = vi.spyOn(seen, "seenState").mockReturnValue({ cursor: 3, since: [first.id] });
    const snapshot = projectWatch(input);
    expect(tier).toHaveBeenCalledWith(
      expect.objectContaining({ id: first.id }),
      expect.anything(),
      input,
      input.attention,
    );
    expect(baseline).toHaveBeenCalledWith(expect.anything(), input, snapshot.briefing);
    expect(snapshot.briefing.focus.every((item) => item.attention === "interrupt")).toBe(true);
    expect(snapshot.seen).toEqual({ cursor: 3, since: [first.id] });
  });

  it("matches the frozen briefing, Releases pane, flow rows and six service stations", () => {
    const snapshot = projectWatch(fixtureInput());
    const legacy = withoutAdditions(snapshot);
    // SPI's additive item fields: origin, age, blocks, who moves next, subject, blocker, link kinds.
    const ribItem = ({
      origin: _o,
      age: _a,
      blocks: _b,
      actor: _actor,
      subject: _subject,
      blockedBy: _blockedBy,
      evidence,
      ...item
    }: (typeof legacy.briefing.focus)[number]) => ({
      ...item,
      evidence: evidence.map(({ kind: _kind, ...link }) => link),
    });
    // The rib's 17-word flow headline breaks the 12-word rule; its pilot sentence leads sub instead.
    // SPI retired the rib's Today tiles, n-more count and ready lines.
    const {
      facts: _facts,
      more: _more,
      ready: _ready,
      environment: { note: _note, ...frozenEnvironment },
      ...frozen
    } = settingsReach(oracle("briefing")) as {
      facts: unknown;
      more: unknown;
      ready: unknown;
      summary: string;
      environment: { note?: string };
      flow: { headline: string; sub: string };
      themes: { id: string; next: string }[];
    };
    // The deployable state, the template fact and each row's owner/name are SPI's, not the rib's.
    const { deployable: _deployable, ...environment } = legacy.briefing.environment;
    const { template: _template, ...repositories } = legacy.briefing.repositories;
    const frozenFields = {
      ...legacy.briefing,
      summary: frozen.summary,
      environment,
      repositories: {
        ...repositories,
        rows: repositories.rows.map(({ repo: _repo, ...row }) => row),
      },
      horizon: { headline: legacy.briefing.horizon.headline },
      focus: legacy.briefing.focus.map(ribItem),
      rest: legacy.briefing.rest.filter(({ id }) => id !== "template-pr:248").map(ribItem),
    };
    expect(legacy.briefing.rest.find(({ id }) => id === "template-pr:248")).toMatchObject({
      title: "Release 1.2.1",
      next: "Review the release PR on GitHub; the rollout keeps its target.",
    });
    // Bound time units change typography, not the frozen rib's words.
    const ribBriefing = {
      ...frozenFields,
      themes: legacy.briefing.themes.filter((theme) => !theme.title.startsWith("os-core-common ")),
    };
    expect(
      snapshot.briefing.themes
        .filter((theme) => theme.title.startsWith("os-core-common "))
        .map((theme) => theme.title),
    ).toEqual(["os-core-common 9.2.0", "os-core-common 8.2.0"]);
    expect(JSON.parse(JSON.stringify(ribBriefing).replaceAll("\u00a0", " "))).toEqual({
      ...frozen,
      environment: frozenEnvironment,
      themes: frozen.themes.map((theme) =>
        theme.id === "toolchain:Java 25"
          ? { ...theme, next: "Move one fork's Java pin to 25 and repeat it for the others." }
          : theme,
      ),
      horizon: { headline: "Nothing lands at the next sync; 6 commits won't land." },
      flow: {
        ...frozen.flow,
        headline: "6 upstream commits wait across 2 forks.",
        sub: "2 forks move their toolchain, so start with one pilot. 1 sync PR is prepared. Nothing syncs until you merge one.",
      },
    });
    // The rib's horizon sentence names one theme; the stage sentence replaces it.
    expect(frozen).toMatchObject({
      horizon: { headline: "One filter entry would stop 4 future halts." },
    });
    expect(frozen.flow.headline).toBe(
      "6 upstream commits wait across 2 forks. 2 forks move their toolchain, so start with one pilot.",
    );
    const { today: _today, forming: _forming, next: _next, ...ledger } = snapshot.releases;
    expect(ledger).toEqual(oracle("releases"));
    const lines = oracle("lines");
    expect({
      columns: ["Sync PR", "Cascade", "Sync to Main", "Main run"],
      flow: snapshot.briefing.flow.rows.map(({ fork, line }) => ({ fork, line })),
      services: legacy.stations.map(({ service, stations }) => ({ fork: service, stations })),
    }).toEqual(lines);
  });

  it("adds only host metadata, preserving the core briefing and every station field", () => {
    const input = fixtureInput();
    const now = input.context.clock.now();
    const model = buildModel(input.facts, now, {}, input.context);
    const original = JSON.stringify(buildBriefing(model, input.doctor, now, input.context));
    const snapshot = projectWatch(input);
    expect(withoutAdditions(snapshot).briefing).toEqual(JSON.parse(original));
    expect(withoutAdditions(snapshot).stations).toEqual(
      model.lines.map((line) => ({ service: line.fork.id, stations: line.stations })),
    );
    expect(snapshot.stations.every((row) => row.stations.every((s) => !!s.inspect))).toBe(true);
  });

  it("keeps a fresh red Main in Yours and removes rerunning wording when its runs read failed", () => {
    const input = fixtureInput();
    const fork = input.context.fleet.forks[0];
    const lanes = fork && input.facts.runs.data?.[fork.repo];
    const head = lanes?.main[0];
    const jobs = lanes && Object.values(lanes.mainRunJobs ?? {})[0];
    if (!fork || !lanes || !head || !jobs) throw new Error("Fixture must have a Main run");
    const deploy = jobs.find(({ name }) => name === "Deploy and Test");
    const summary = jobs.find(({ name }) => name === "Validation Summary");
    if (!deploy || !summary) throw new Error("Fixture must have Main validation jobs");
    Object.assign(deploy, {
      conclusion: "failure",
      failedStep: "Prove",
      environment: ["environment timeout"],
    });
    summary.conclusion = "failure";
    const { conclusion: _conclusion, ...rerun } = head;
    lanes.main = [{ ...rerun, status: "in_progress", attempt: 2 }, ...lanes.main.slice(1)];
    lanes.mainRunJobs = { [`${head.id}#1`]: jobs };

    const fresh = projectWatch(input);
    expect(
      (fresh.briefing.lines ?? [])
        .flatMap(({ members }) => members)
        .some(({ id }) => id === `main:${fork.id}`),
    ).toBe(true);
    expect(
      (fresh.services ?? [])
        .find(({ service }) => service === fork.id)
        ?.home?.overview.find(({ id }) => id === `main:${fork.id}`),
    ).toMatchObject({ rerunning: true });

    input.reads.runs = [
      ...(input.reads.runs ?? []),
      {
        source: fork.repo,
        object: "fork-runs",
        observedAt: input.context.clock.now().toISOString(),
        completeness: { kind: "complete" },
        failure: "runs unavailable",
      },
    ];
    const retained = projectWatch(input);
    expect(
      (retained.briefing.lines ?? [])
        .flatMap(({ members }) => members)
        .some(({ id }) => id === `main:${fork.id}`),
    ).toBe(true);
    const home = (retained.services ?? []).find(({ service }) => service === fork.id)?.home;
    const row = home?.overview.find(({ id }) => id === `main:${fork.id}`);
    expect(row).not.toHaveProperty("rerunning");
    expect(row?.next).not.toMatch(/re-run in flight/i);
    expect(row?.steps.join(" ")).not.toMatch(/re-run in flight/i);
    expect(home?.stations.find(({ id }) => id === "main")).toMatchObject({
      state: "unread",
      word: "Not read",
    });
  });

  it.each([
    ["recorded", fixtureInput],
    ["mixed", mixedFixtureInput],
  ])("identifies every repository line and service run on the %s fixture", (_, input) => {
    const snapshot = projectWatch(input());
    const lines = snapshot.briefing.repositories.rows.flatMap((r) =>
      r.sections.flatMap((s) => s.lines),
    );
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((line) => !line.id || !line.url)).toEqual([]);
    const runs = (snapshot.services ?? []).flatMap((s, i) =>
      s.runs.map((_, k) => `/services/${i}/runs/${k}`),
    );
    expect(runs.length).toBeGreaterThan(0);
    const paths = new Set(snapshot.provenance.map(({ path }) => path));
    expect(runs.filter((path) => !paths.has(path))).toEqual([]);
  });

  it("rejects nested tampering of the projected snapshot", () => {
    const snapshot = projectWatch(fixtureInput());
    expect(
      ViewSnapshotSchema.safeParse({
        ...snapshot,
        briefing: {
          ...snapshot.briefing,
          environment: {
            ...snapshot.briefing.environment,
            lanes: [{ id: "upgrade", label: "Upgrade", events: [{ unexpected: true }] }],
          },
        },
      }).success,
    ).toBe(false);
    expect(
      ViewSnapshotSchema.safeParse({
        ...snapshot,
        stations: [{ service: "partition", stations: [] }],
      }).success,
    ).toBe(false);
  });

  it("rebuilds Today outcomes with the stored sweep when a seen cursor changes the window", () => {
    const input = appStyle(recordedInput());
    const view = projectWatch(input);
    const baseline = { cursor: 1, at: "2026-11-06T14:02:00.133Z", items: [] };
    const replayed = seen.seenBriefing(view.briefing, baseline, (at) =>
      seen.sinceFromSweep(
        view,
        { facts: input.facts, cache: emptyCache(), reads: input.reads },
        input.context,
        at,
      ),
    );
    expect(view.briefing.today?.history.basis).toBe("fallback");
    expect(replayed.today?.history).toMatchObject({ basis: "seen", from: baseline.at });
    expect(replayed.since).not.toHaveProperty("todayHistory");
  });

  function withoutAdditions(snapshot: ReturnType<typeof projectWatch>) {
    const { services: _services, ...legacy } = snapshot;
    const {
      lines: _lines,
      today: _today,
      since: _since,
      places: _places,
      decisions: _decisions,
      ambient: _ambient,
      canWait: _canWait,
      verdict: _verdict,
      ...briefing
    } = snapshot.briefing;
    const { cards: _cards, counts: _counts, owed, ...restHorizon } = snapshot.briefing.horizon;
    const { itemIds: _owedItems, ...owedFacts } = owed ?? {};
    const horizon = { ...restHorizon, ...(owed ? { owed: owedFacts } : {}) };
    return {
      ...legacy,
      briefing: {
        ...briefing,
        horizon,
        focus: snapshot.briefing.focus.map(
          ({ attention: _a, due: _d, owned: _o, ...item }) => item,
        ),
        rest: snapshot.briefing.rest.map(({ attention: _a, due: _d, owned: _o, ...item }) => item),
        repositories: {
          ...snapshot.briefing.repositories,
          rows: snapshot.briefing.repositories.rows.map((row) => ({
            ...row,
            sections: row.sections.map((section) => ({
              ...section,
              lines: section.lines.map(
                ({ id: _id, url: _url, onToday: _onToday, ...line }) => line,
              ),
            })),
          })),
        },
      },
      stations: snapshot.stations.map(({ service, stations }) => ({
        service,
        stations: stations.map(({ inspect: _inspect, substate: _substate, ...station }) => station),
      })),
    };
  }

  it("fails when the committed snapshot differs from a fresh projection", () => {
    expect(projectWatch(appStyle(fixtureInput()))).toEqual(JSON.parse(readFixture(snapshotPath)));
    expect(projectWatch(appStyle(mixedFixtureInput()))).toEqual(
      JSON.parse(readFixture(mixedSnapshotPath)),
    );
  });

  it("preserves every read, including retained failures, cuts and inferred provenance", () => {
    const input = fixtureInput();
    const at = input.context.clock.now().toISOString();
    input.reads.github = [
      {
        source: "GitHub",
        object: "repositories",
        observedAt: at,
        retainedFrom: "2026-10-12T21:58:23.086Z",
        failure: "offline",
        completeness: { kind: "cut", reason: "page limit", read: 1, total: 3 },
        inferred: true,
      },
    ];
    const object = "projects/osdu%2Fpartition/repository/compare?from=a&to=b";
    const completeness = { kind: "complete" as const };
    const read = { source: "sync-range", object, observedAt: at, completeness, failure: "offline" };
    input.facts.syncRanges = {
      partition: [{ pr: 1, mergedAt: at, fromSha: "a", toSha: "b", read }],
    };
    const snapshot = projectWatch(input);
    expect(snapshot.reads).toContainEqual({ ...input.reads.github[0], area: "github" });
    expect(snapshot.reads).toContainEqual(read);
    expect(snapshot.tree.filter(({ id }) => id.startsWith("service:"))).toHaveLength(
      input.context.fleet.forks.length,
    );
  });

  it("keeps the glab auth failure in evidence while gh decides the saved Sign-in state", () => {
    const { envelopeReads: _, ...input } = fixtureInput();
    const observedAt = input.context.clock.now().toISOString();
    const gh = {
      source: "gh",
      object: "auth",
      observedAt,
      completeness: { kind: "complete" as const },
    };
    const glab = { ...gh, source: "glab", failure: "signed out" };
    input.reads.auth = [gh, glab];
    const snapshot = projectWatch(input);
    expect(snapshot.reads).toContainEqual({ ...glab, area: "auth" });
    expect(snapshot.areas.find(({ area }) => area === "auth")?.envelope.state).toBe("fresh");
    input.reads.auth = [{ ...gh, failure: "signed out" }, glab];
    expect(projectWatch(input).areas.find(({ area }) => area === "auth")?.envelope.state).toBe(
      "failed",
    );
  });

  it("names the scanner whose alert list was held or cut, in the reads and the area", () => {
    const input = fixtureInput();
    const repo = input.context.fleet.forks[0]?.repo ?? "";
    const at = input.context.clock.now().toISOString();
    const combined = {
      source: repo,
      object: "security",
      observedAt: at,
      completeness: { kind: "complete" as const },
    };
    const dependabot = { ...combined, object: "dependabot alerts" };
    const code = { ...combined, object: "code scanning alerts" };
    const cut = { kind: "cut" as const, reason: "malformed alerts", read: 1, total: 2 };
    const held = { ...code, failure: "HTTP 502", retainedFrom: at };
    const shown = (own: ReadRecord, whole: ReadRecord, envelope: boolean) => {
      input.facts.securitySources = {
        [repo]: { dependabot: { read: dependabot, rows: [] }, code: { read: own, rows: [] } },
      };
      input.reads.security = [whole];
      const { envelopeReads: _, ...rest } = input;
      const snapshot = projectWatch(
        envelope ? { ...rest, envelopeReads: { ...input.reads } } : rest,
      );
      const area = snapshot.areas.find((entry) => entry.area === "security");
      return {
        reads: snapshot.reads.filter(
          ({ source, object }) => source === repo && /security|alerts/.test(object),
        ),
        state: area?.envelope.state,
      };
    };
    for (const envelope of [false, true]) {
      expect(shown(held, { ...held, object: "security" }, envelope)).toEqual({
        reads: [dependabot, { ...held, area: "security" }],
        state: "failed",
      });
      const partial = { ...code, completeness: cut };
      expect(shown(partial, combined, envelope)).toEqual({
        reads: [dependabot, partial],
        state: "incomplete",
      });
    }
  });

  it("leaves the caller's timezone unchanged when loading fixtures", () => {
    vi.stubEnv("TZ", "America/New_York");
    fixtureInput();
    expect(process.env.TZ).toBe("America/New_York");
  });

  it("uses projection time before the first sweep without inventing a Briefing sweep time", () => {
    const input = fixtureInput();
    delete input.facts.sweep;
    const snapshot = projectWatch(input);
    expect(snapshot.sweptAt).toBe(input.context.clock.now().toISOString());
    expect(snapshot.briefing.sweptAt).toBeUndefined();
  });

  it("reads the clock once for the projection, then per item and per reading, in that order", () => {
    const input = recordedInput();
    const start = input.context.clock.now().getTime();
    const reads: string[] = [];
    let reader: string | undefined;
    const within =
      <A extends unknown[], R>(label: (...args: A) => string, fn: (...args: A) => R) =>
      (...args: A): R => {
        reader = label(...args);
        try {
          return fn(...args);
        } finally {
          reader = undefined;
        }
      };
    const realAttention = attention.itemAttention;
    vi.spyOn(attention, "itemAttention").mockImplementation(
      within((item) => `item ${item.id}`, realAttention),
    );
    for (const kind of ["environment", "service"] as const) {
      const real = readingFor[kind];
      vi.spyOn(readingFor, kind).mockImplementation(
        within((anchor) => (anchor.kind === "service" ? `service ${anchor.id}` : kind), real),
      );
    }
    const now = () => {
      const caller = /^\s*at (\S+)/.exec(new Error().stack?.split("\n")[2] ?? "")?.[1];
      reads.push(`+${reads.length}s ${reader ?? caller}`);
      return new Date(start + 1000 * (reads.length - 1));
    };
    const snapshot = projectWatch(
      appStyle({ ...input, context: { ...input.context, clock: { now } } }),
    );
    expect(snapshot).toEqual(JSON.parse(readFileSync(recordedSnapshotPath, "utf8")));
    expect(reads).toEqual([
      "+0s projectWatch",
      "+1s item conflict:entitlements:121",
      "+2s item rollout",
      "+3s item release-red:Azure/osdu-spi-entitlements#89",
      "+4s item radar:indexer",
      "+5s item radar:legal",
      "+6s item radar:schema",
      "+7s item radar:partition",
      "+8s item radar:unit",
      "+9s item radar:workflow",
      "+10s item radar:search",
      "+11s item radar:file",
      "+12s item radar:crs-conversion",
      "+13s item gate1:indexer",
      "+14s item gate1:storage",
      "+15s item gate1:indexer-queue",
      "+16s item template-pr:263",
      "+17s item port:unit",
      "+18s environment",
      "+19s service partition",
      "+20s service entitlements",
      "+21s service legal",
      "+22s service schema",
      "+23s service file",
      "+24s service storage",
      "+25s service indexer",
      "+26s service search",
      "+27s service workflow",
      "+28s service indexer-queue",
      "+29s service unit",
      "+30s service crs-catalog",
      "+31s service crs-conversion",
    ]);
  });
});
