// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { fleetLines, todayCounts, ViewSnapshotSchema } from "@spi-code/contracts";
import { APPENDIX_A_TOOLS } from "@spi-code/host";
import { expect, it } from "vitest";
import { readGenerated } from "../../../scripts/watch-generated.mjs";
import type { SmokeGeometry } from "./smoke-geometry.js";
import {
  assertMorningEvidence,
  expectedSidebarCount,
  lineMembersText,
  MORNING_FIXTURES,
  MORNING_SURFACES,
  type MorningEvidence,
  type MorningSurface,
  morningSections,
  snapshotTodayCount,
} from "./smoke-mornings.js";
import {
  assertSmokeReport,
  assertSmokeShot,
  assertSmokeViews,
  geometryRules,
  type SmokeReport,
  smokeSections,
  VIEW_SURFACES,
  VIEW_WIDTHS,
} from "./smoke-report.js";
import { smokeScheduledSweep, smokeSweepProgress } from "./smoke-sweep.js";

const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const firstSweepQualifiers: Record<string, string[]> = {
  "first-sweep-running": [
    "First sweep · 9 of 12 sources done",
    "First sweep is reading the program. 6 run lists cut short; rest read. 3 reads failed. Reads failed for 3 services: unit, crs-catalog, crs-conversion. waits for GitHub budget · after 09:10. glab is not signed in. Open Settings",
  ],
  "first-sweep-throttled": [
    "First sweep · 9 of 12 sources done",
    "GitHub asked SPI Code to slow down. Resumes at 09:10.",
  ],
  "first-sweep-stopped": [
    "First sweep stopped",
    "The first sweep stopped. It stopped while reading Workflow runs: GitHub did not answer in time. SPI Code tries again at 09:07. Try again",
  ],
  "first-sweep-stopped-saving": [
    "First sweep stopped",
    "The first sweep stopped. It stopped while saving: The disk is full. Try again",
  ],
  "first-sweep-place": [
    "First sweep · 9 of 12 sources done",
    "Security opens after the first sweep. It is read 11th of 12.",
  ],
  "first-sweep-evidence": [
    "Last read 08:02 · 1 failed",
    "The sweep Sources 7 of 13 read. 3 reads failed. Read failed: unit, crs-catalog, crs-conversion. waits for GitHub budget · after 09:10. glab is not signed in. Open Settings",
  ],
  "first-sweep-refresh": [
    "Last read 08:02 · sweeping, 4 of 12 sources done",
    "GitLab reads failed.",
  ],
};
const acknowledgedSnapshot = ViewSnapshotSchema.parse(
  JSON.parse(
    readFileSync(new URL("../../../fixtures/watch/snapshot-1106.json", import.meta.url), "utf8"),
  ),
);
const acknowledgedExpectedCount = snapshotTodayCount(acknowledgedSnapshot.briefing.lines);
const acknowledgedSidebarCount = expectedSidebarCount(acknowledgedExpectedCount, true);
const acknowledgedQualifiers = [
  "last read 08:02 · 1 failed",
  "Upstream radar read failed; items may be missing.",
  "",
  acknowledgedSidebarCount,
  "blocked · waiting rollout",
  "blocked · waiting rollout",
  "acknowledged 1 · seen 1 · since 0",
  String(acknowledgedExpectedCount),
  String(acknowledgedExpectedCount),
];
const scheduledQualifiers: Record<string, string[]> = {
  "settings-sweep-idle": [
    "Last read 08:02",
    "Schedule Read again Last sweep 08:02 1 source failed Next sweep 08:07 GitHub budget 4,865 points · resets 09:36 Sources Every 5 min Sign-in · Fleet membership",
  ],
  "settings-sweep-healthy": [
    "Last read 08:02",
    "Schedule Sweep now Last sweep 08:02 Next sweep 08:07 GitHub budget 4,865 points · resets 09:36 Sources Every 5 min Sign-in · Fleet membership",
  ],
  "settings-sweep-sweeping": [
    "Last read 08:02 · sweeping, 4 of 12 sources done",
    "Schedule View live sweep → Sweeping Last sweep 08:02 1 source failed GitHub budget 4,865 points · resets 09:36 Sources Every 5 min Sign-in · Fleet membership",
  ],
  "settings-sweep-saved-failure": [
    "Last read 09:04",
    "Schedule Read again Last sweep 09:04 1 source failed Next sweep 09:09 GitHub budget 4,865 points · resets 09:36 Sources Every 5 min Sign-in · Fleet membership",
  ],
  "settings-sweep-not-ready": [
    "Last read 08:02",
    "Schedule Open Readiness → Sweep now Last sweep 08:02 1 source failed GitHub budget 4,865 points · resets 09:36 Sources Every 5 min Sign-in · Fleet membership",
  ],
  "evidence-header-idle": ["Last read 08:02", "Swept 08:02 · next sweep 08:07 Read again"],
  "evidence-header-sweeping": [
    "Last read 08:02 · sweeping, 4 of 12 sources done",
    "The sweep Sweeping since 08:07",
  ],
};

it("pins scheduled fixtures before their promises and commits exactly one failed source", () => {
  const snapshot = ViewSnapshotSchema.parse(
    JSON.parse(
      readFileSync(new URL("../../../fixtures/watch/snapshot-1106.json", import.meta.url), "utf8"),
    ),
  );
  for (const state of ["idle", "healthy", "sweeping", "saved-failure", "not-ready"] as const) {
    const fixture = smokeScheduledSweep(snapshot, state);
    expect(Date.parse(fixture.status.resetAt ?? "")).toBeGreaterThan(fixture.now);
    if (fixture.status.nextSweepAt)
      expect(Date.parse(fixture.status.nextSweepAt)).toBeGreaterThan(fixture.now);
    expect(fixture.progress.sources).toHaveLength(12);
    expect(fixture.progress.sources.filter(({ state }) => state === "read")).toHaveLength(
      state === "sweeping" ? 4 : state === "saved-failure" || state === "healthy" ? 11 : 10,
    );
    if (state === "saved-failure") {
      expect(fixture.progress.sources.filter(({ state }) => state === "failed")).toHaveLength(1);
      expect(Date.parse(fixture.snapshot.sweptAt)).toBeGreaterThanOrEqual(
        Date.parse(fixture.progress.startedAt),
      );
      expect(fixture.status.lastSweep?.requested).toBe(true);
    }
  }
});

it.each(["idle", "healthy", "sweeping", "saved-failure", "not-ready"] as const)(
  "keeps progress, committed areas, read records and provenance consistent in %s",
  (state) => {
    const snapshot = ViewSnapshotSchema.parse(
      JSON.parse(
        readFileSync(
          new URL("../../../fixtures/watch/snapshot-1106.json", import.meta.url),
          "utf8",
        ),
      ),
    );
    const fixture = smokeScheduledSweep(snapshot, state);
    const completed =
      fixture.progress.outcome === "committed" ? fixture.progress : fixture.completed;
    expect(completed.outcome).toBe("committed");
    expect(fixture.status.lastSweep).toMatchObject({
      sweep: completed.sweep,
      startedAt: completed.startedAt,
      endedAt: fixture.snapshot.sweptAt,
    });
    const envelopes = [
      ...fixture.snapshot.areas.map(({ envelope }) => envelope),
      ...fixture.snapshot.provenance.flatMap(({ envelope }) => (envelope ? [envelope] : [])),
    ];
    expect([...new Set(envelopes.map(({ source }) => source))].sort()).toEqual(
      completed.sources.map(({ source }) => source).sort(),
    );
    expect(fixture.snapshot.reads).toHaveLength(completed.sources.length);
    for (const source of completed.sources) {
      const observed = envelopes.filter(({ source: name }) => name === source.source);
      expect(observed.length, source.source).toBeGreaterThan(0);
      const record = fixture.snapshot.reads.find(({ source: name }) => name === source.source);
      expect(record, source.source).toBeDefined();
      for (const envelope of observed) {
        expect(envelope.state, source.source).toBe(source.state === "failed" ? "failed" : "fresh");
        if (envelope.state === "unread") throw new Error(`Missing read: ${source.source}`);
        if (source.state === "read") {
          expect(envelope.observedAt, source.source).toBe(source.endedAt);
          expect(record?.observedAt).toBe(source.endedAt);
          expect(record?.failure).toBeUndefined();
        } else {
          expect(source.state).toMatch(/failed|skipped/);
          expect(Date.parse(envelope.observedAt ?? "")).toBeLessThan(
            Date.parse(completed.startedAt),
          );
          if (source.state === "failed") {
            expect(record?.observedAt).toBe(source.endedAt);
            expect(record?.failure).toBe(source.reason);
            expect(record?.retainedFrom).toBe(envelope.observedAt);
          } else {
            expect(record?.observedAt).toBe(envelope.observedAt);
            expect(record?.failure).toBeUndefined();
          }
        }
      }
    }
    const failed = completed.sources.filter(({ state }) => state === "failed");
    expect(failed).toHaveLength(state === "healthy" ? 0 : 1);
    expect(
      fixture.snapshot.areas
        .filter(({ envelope }) => envelope.state === "failed")
        .map(({ area }) => area),
    ).toEqual(failed.map(({ source }) => source));
    if (state === "sweeping") {
      expect(fixture.progress.outcome).toBe("running");
      expect(Date.parse(fixture.snapshot.sweptAt)).toBeLessThan(
        Date.parse(fixture.progress.startedAt),
      );
      for (const source of fixture.progress.sources) {
        if (source.state !== "read") continue;
        expect(Date.parse(source.endedAt ?? "")).toBeGreaterThan(
          Date.parse(fixture.snapshot.sweptAt),
        );
        expect(
          fixture.snapshot.areas.find(({ area }) => area === source.source)?.envelope,
        ).not.toMatchObject({
          observedAt: source.endedAt,
        });
      }
    } else {
      expect(fixture.completed).toEqual(fixture.progress);
    }
    expect(snapshot.sweptAt).toBe("2026-11-06T14:02:00.133Z");
  },
);

it("keeps the retained first-sweep failure line consistent with the snapshot's failed services", () => {
  const snapshot = ViewSnapshotSchema.parse(
    JSON.parse(
      readFileSync(new URL("../../../fixtures/watch/snapshot-1106.json", import.meta.url), "utf8"),
    ),
  );
  const services = [
    ...new Set(
      snapshot.reads
        .filter((record) => record.failure !== undefined)
        .map(({ source }) => (source.split("/").at(-1) ?? source).replace(/^osdu-spi-/, "")),
    ),
  ];
  expect(
    smokeSweepProgress().committed.sources.find(({ source }) => source === "template"),
  ).toMatchObject({
    state: "cut",
    incomplete: { failed: services.length },
    failure: `Reads failed for ${services.length} services: ${services.join(", ")}.`,
  });
});

function geometry(surface: string, width: number): SmokeGeometry[] {
  return geometryRules(surface, width).map((rule) => {
    switch (rule) {
      case "sweep-visible":
        return {
          rule,
          viewport: rect(0, 0, width, 800),
          panel: rect(24, 120, width - 48, 560),
          elements: [rect(42, 130, 300, 44), rect(42, 190, 300, 44), rect(400, 130, 200, 30)],
        };
      case "sweep-reads":
        return {
          rule,
          width,
          picker: width === 740 ? "Sweep" : null,
          card: rect(42, 300, 656, 180),
          rows: [8, 3, 1].map((count, index) => ({
            cadence: rect(57, 310 + index * 60, 96, 20),
            sources: Array.from({ length: count }, (_, at) =>
              rect(165 + (at % 4) * 120, 310 + index * 60, 110, 20),
            ),
          })),
        };
      case "window":
        return {
          rule,
          rightPanels: 0,
          panelToggles: 0,
          viewport: rect(0, 0, width, 800),
          scroll: { width, height: 800 },
          panes: [rect(0, 0, width, 800)],
        };
      case "settings":
        return {
          rule,
          viewport: rect(0, 0, width, 800),
          dialog: rect(
            (width - Math.min(820, width - 48)) / 2,
            120,
            Math.min(820, width - 48),
            560,
          ),
        };
      case "overlay-drag": {
        const settings = surface.startsWith("settings-sweep-");
        const backdrop = settings ? rect(0, 0, width, 800) : undefined;
        return {
          rule,
          overlay: settings ? "[role=dialog].settings" : "[data-evidence-page]",
          viewport: rect(0, 0, width, 800),
          regions: [
            { appRegion: "drag", rect: rect(0, 0, width, 44) },
            { appRegion: "no-drag", rect: rect(24, 120, width - 48, 560) },
            ...(backdrop ? [{ appRegion: "no-drag" as const, rect: backdrop }] : []),
          ],
          targets: [{ label: "Sweep now", rect: rect(width - 240, 130, 180, 30) }],
          ...(backdrop ? { backdrop } : {}),
        };
      }
      case "headers":
        return {
          rule,
          panes: [rect(0, 0, 231, 800), rect(232, 0, 848, 800), rect(1081, 0, 359, 800)],
          headers: [rect(0, 0, 231, 44), rect(232, 0, 848, 44), rect(1081, 0, 359, 44)].map(
            (header, index) => ({ rect: header, rule: index === 0 ? 0 : 1 }),
          ),
        };
      case "failed-reads":
        return {
          rule,
          section: rect(width - 360, 650, 360, 52),
          panel: rect(width - 360, 88, 360, 712),
          rows: [
            {
              source: "GitHub issues and PRs",
              outcome: "access denied · legal",
            },
          ],
        };
      case "drag":
        return {
          rule,
          services: 20,
          controls: "inset",
          clear: rect(0, 0, width, 44),
          viewport: rect(0, 0, width, 800),
          centre: rect(0, 0, width, 44),
          regions: [
            { appRegion: "drag", rect: rect(0, 0, width, 44) },
            { appRegion: "no-drag", rect: rect(76, 8, 28, 28) },
            { appRegion: "no-drag", rect: rect(width - 40, 8, 28, 28) },
          ],
          targets: [{ label: "Toggle sidebar", rect: rect(76, 8, 28, 28) }],
        };
    }
    throw new Error(`Unknown geometry rule: ${rule}`);
  });
}

const rejected: Record<string, string> = {
  "strip-20/740": "Toggle sidebar at 76,8 28x28 lies in a drag rectangle",
};

const morningLines = (morning: MorningSurface["morning"]) =>
  ViewSnapshotSchema.parse(JSON.parse(readGenerated(MORNING_FIXTURES[morning]))).briefing.lines ??
  [];
const lineMembers = Object.fromEntries(
  (["calm", "busy", "bad"] as const).map((morning) => [
    morning,
    lineMembersText(morningLines(morning)),
  ]),
) as Record<MorningSurface["morning"], string>;
const syncMembers = lineMembersText(fleetLines(morningLines("busy"), "sync"));

const morningBlocks: Record<MorningSurface["morning"], MorningEvidence["blocks"]> = {
  calm: [
    { name: "flow", top: 108, height: 180 },
    { name: "waiting", top: 340, height: 77 },
    { name: "moving", top: 439, height: 108 },
    { name: "history", top: 569, height: 108 },
  ],
  busy: [
    { name: "flow", top: 108, height: 180 },
    { name: "blocked", top: 340, height: 150 },
    { name: "waiting", top: 512, height: 219 },
    { name: "moving", top: 753, height: 108 },
    { name: "can-wait", top: 883, height: 140 },
    { name: "history", top: 1045, height: 108 },
  ],
  bad: [
    { name: "flow", top: 161, height: 180 },
    { name: "blocked", top: 393, height: 150 },
    { name: "waiting", top: 565, height: 246 },
    { name: "moving", top: 833, height: 108 },
    { name: "can-wait", top: 963, height: 140 },
    { name: "history", top: 1125, height: 108 },
  ],
};
const viewBlocks: Record<"sync", MorningEvidence["blocks"]> = {
  sync: [
    { name: "flow", top: 108, height: 180 },
    { name: "waiting", top: 380, height: 150 },
  ],
};

function morningShot(
  surface: MorningSurface,
  viewportWidth: number,
  appearance: "light" | "dark",
): SmokeReport["views"][number] {
  const pageHeight = 1702;
  const expectedCount = snapshotTodayCount(morningLines(surface.morning));
  return {
    surface: surface.id,
    appearance,
    viewportWidth,
    file: `views/${surface.id}-${viewportWidth}-${appearance}.png`,
    width: viewportWidth * 2,
    height: pageHeight * 2,
    bytes: 200000,
    dominantFraction: 0.6,
    qualifiers: [
      "Last read 08:02",
      surface.morning === "bad" ? "Not read: partition's pull requests" : "",
    ],
    geometry: geometry("strip", viewportWidth),
    morning: {
      morning: surface.morning,
      fixture: MORNING_FIXTURES[surface.morning],
      open: surface.open,
      view: surface.view,
      sections: morningSections(surface.morning, surface.open, viewportWidth, surface.view),
      headline: "",
      members: surface.view === "sync" ? syncMembers : lineMembers[surface.morning],
      lineMembers: lineMembers[surface.morning],
      ...(surface.view === "sync" ? { filtered: syncMembers } : {}),
      tab: "yours",
      pressed: surface.view === "sync" ? "sync" : "",
      todayCount: expectedSidebarCount(expectedCount, surface.morning === "bad"),
      coreTodayCount: todayCounts({ lines: morningLines(surface.morning) }).total,
      expectedTodayCount: expectedCount,
      viewportHeight: 800,
      scrollHeight: 1594,
      clientHeight: 692,
      pageHeight,
      blocks: surface.view === "yours" ? morningBlocks[surface.morning] : viewBlocks[surface.view],
      ...(surface.open ? { opened: "Sync PR failing checks" } : {}),
    },
  };
}

const report: SmokeReport = {
  version: "0.1.0",
  commit: "abcdef0",
  updates: {
    state: { status: "disabled", reason: "smoke" },
    updaterFromAsar: true,
    menuRoles: "passed",
  },
  mainPid: 101,
  hostPid: 102,
  restartedHostPid: 103,
  rendererPids: [110],
  mainNodeVersion: "24.15.0",
  hostNodeVersion: "24.15.0",
  sqliteIsTransaction: true,
  tray: true,
  rendererRoundTrip: true,
  reloadRoundTrip: true,
  permissionDenied: true,
  permissionQueryDenied: true,
  malformed: "rejected",
  rowSurvived: true,
  listeners: [],
  tools: APPENDIX_A_TOOLS.map(({ name, tier }) => ({
    name,
    outcome: tier === "Read" ? "completed" : "refused",
  })),
  deniedBuiltIn: { name: "builtin:shell", outcome: "refused" },
  views: [
    ...VIEW_SURFACES.flatMap(({ id }) =>
      VIEW_WIDTHS.flatMap((viewportWidth) =>
        (["light", "dark"] as const).map((appearance) => ({
          surface: id,
          appearance,
          viewportWidth,
          file: `views/${id}-${viewportWidth}-${appearance}.png`,
          width: viewportWidth,
          height: 800,
          bytes: 20000,
          dominantFraction: 0.6,
          qualifiers: scheduledQualifiers[id] ??
            firstSweepQualifiers[id] ??
            (id === "today-acknowledged" ? acknowledgedQualifiers : undefined) ?? [
              "Last read 08:02 · 1 failed",
              "GitLab reads failed; items may be missing.",
            ],
          geometry: geometry(id, viewportWidth),
          ...(appearance === "light" && rejected[`${id}/${viewportWidth}`]
            ? { rejectedGeometry: rejected[`${id}/${viewportWidth}`] }
            : {}),
        })),
      ),
    ),
    ...MORNING_SURFACES.flatMap((surface) =>
      surface.widths.flatMap((viewportWidth) =>
        (["light", "dark"] as const).map((appearance) =>
          morningShot(surface, viewportWidth, appearance),
        ),
      ),
    ),
  ],
  supervision: {
    signal: "SIGKILL",
    hostPids: [102, 103, 104, 105, 106, 107, 108, 109],
    channelTransfers: 9,
    fromCursor: 1,
    resumedCursor: 2,
    persistedCursors: [2],
    sameRenderer: true,
    freshChannel: true,
    giveUpAcrossReload: true,
    reloadExactlyOnce: true,
    lateSubframeNoReconnect: true,
    canceledNavigationNoReconnect: true,
  },
};

it("accepts the terminal smoke report", () => {
  expect(() => assertSmokeReport(JSON.parse(JSON.stringify(report)))).not.toThrow();
});

it("accepts Sweep headings transformed to uppercase by the rendered stylesheet", () => {
  expect(() =>
    assertSmokeViews(
      report.views.map((shot) =>
        shot.surface.startsWith("settings-sweep-")
          ? {
              ...shot,
              qualifiers: shot.qualifiers.map((text) =>
                text.replace(/Schedule|Sources/g, (heading) => heading.toUpperCase()),
              ),
            }
          : shot,
      ),
    ),
  ).not.toThrow();
});

it.each([
  { version: "v0.1.0" },
  { version: undefined },
  { commit: "abc" },
  { commit: undefined },
  { updates: undefined },
  { updates: { ...report.updates, state: { status: "disabled", reason: "dev" } } },
  { hostPid: 101 },
  { restartedHostPid: 102 },
  { rendererPids: undefined },
  { rendererPids: [] },
  { rendererPids: [101] },
  { rendererPids: [-1] },
  { hostPid: -1 },
  { malformed: "accepted" },
  { rowSurvived: false },
  { listeners: ["TCP *:1234 (LISTEN)"] },
  { sqliteIsTransaction: false },
  { tray: false },
  { tray: undefined },
  { rendererRoundTrip: false },
  { reloadRoundTrip: false },
  { permissionDenied: false },
  { permissionQueryDenied: false },
  { hostNodeVersion: "22.15.0" },
  { mainNodeVersion: "invalid" },
  { tools: report.tools.slice(1) },
  { tools: [...report.tools, report.tools[0]] },
  { tools: report.tools.map((tool) => ({ ...tool, outcome: "completed" })) },
  { deniedBuiltIn: { name: "builtin:shell", outcome: "completed" } },
  { deniedBuiltIn: undefined },
  { supervision: undefined },
  { views: undefined },
])("rejects a failed smoke check: %j", (failure) => {
  expect(() => assertSmokeReport(JSON.parse(JSON.stringify({ ...report, ...failure })))).toThrow();
});

function syntheticImage(background: number, inkPixels: number) {
  const width = 640;
  const height = 400;
  const bitmap = Buffer.alloc(width * height * 4, background);
  for (let offset = 0; offset < bitmap.length; offset += 4) {
    bitmap[offset + 3] = 255;
    if (offset / 4 < inkPixels) {
      bitmap[offset] = 255 - background;
      bitmap[offset + 1] = 255 - background;
      bitmap[offset + 2] = 255 - background;
    }
  }
  return { width, height, bitmap, bytes: 20000 };
}

const qualifiers = [
  "last read 08:02 · 1 failed",
  "GitLab reads failed; items may be missing.",
] as const;

it.each([24, 240])("accepts a synthetic populated light/dark image (%s)", (background) => {
  expect(assertSmokeShot("today", syntheticImage(background, 20000), qualifiers)).toMatchObject({
    width: 640,
    height: 400,
    dominantFraction: 236000 / 256000,
  });
});

it("fails on a missing shot, including a missing appearance or duplicate surface", () => {
  expect(() => assertSmokeShot("today", undefined, qualifiers)).toThrow("Missing screenshot");
  expect(() => assertSmokeViews(report.views.slice(1))).toThrow("Missing screenshot");
  const duplicate = [...report.views];
  const replacement = duplicate[1];
  if (!replacement) throw new Error("Missing populated screenshot fixture");
  duplicate[0] = { ...replacement };
  expect(() => assertSmokeViews(duplicate)).toThrow("Missing or duplicate screenshot");
});

it("rejects a missing dark appearance even when the screenshot count is unchanged", () => {
  const mutation = report.views.map((shot) =>
    shot.surface === "security" && shot.appearance === "dark"
      ? { ...shot, appearance: "system" }
      : shot,
  );
  expect(() => assertSmokeViews(mutation)).toThrow("security/1440/dark");
});

it.each(Object.keys(scheduledQualifiers))(
  "requires every scheduled capture and its visible state: %s",
  (surface) => {
    for (const width of VIEW_WIDTHS) {
      for (const appearance of ["light", "dark"]) {
        const matches = (shot: SmokeReport["views"][number]) =>
          shot.surface === surface &&
          shot.viewportWidth === width &&
          shot.appearance === appearance;
        expect(report.views.some(matches)).toBe(true);
        expect(() => assertSmokeViews(report.views.filter((shot) => !matches(shot)))).toThrow(
          "Missing screenshot",
        );
        for (const mutation of [
          { qualifiers: ["Last read 08:02", ""] },
          { geometry: geometry(surface, width).filter(({ rule }) => rule !== "sweep-visible") },
        ]) {
          expect(() =>
            assertSmokeViews(
              report.views.map((shot) => (matches(shot) ? { ...shot, ...mutation } : shot)),
            ),
          ).toThrow();
        }
      }
    }
  },
);

it.each([
  ["settings-sweep-idle", "Next sweep 08:07", "Next sweep 08:08"],
  ["settings-sweep-idle", "4,865 points · resets 09:36", "4,864 points · resets 09:36"],
  ["settings-sweep-idle", "1 source failed", "0 sources failed"],
  ["settings-sweep-idle", "Read again", "Sweep unavailable"],
  ["settings-sweep-healthy", "Sweep now Last", "Read again Last"],
  ["settings-sweep-healthy", "Next sweep 08:07", "Next sweep 08:08"],
  ["settings-sweep-sweeping", "→ Sweeping Last", "→ Sweeping · 4 of 12 Last"],
  ["settings-sweep-sweeping", "View live sweep →", "View sweep →"],
  ["settings-sweep-saved-failure", "1 source failed", "0 sources failed"],
  ["settings-sweep-saved-failure", "Next sweep 09:09", "Next sweep 09:08"],
  ["settings-sweep-saved-failure", "Read again", "Sweep unavailable"],
  ["settings-sweep-not-ready", "Open Readiness →", "Watch is not ready."],
  ["settings-sweep-not-ready", "→ Sweep now", "→ Read again"],
  ["evidence-header-idle", "next sweep 08:07", "next sweep 08:08"],
  ["evidence-header-idle", "Read again", "Sweep unavailable"],
  ["evidence-header-sweeping", "Sweeping since 08:07", "Sweeping since 08:06"],
  ["evidence-header-sweeping", "Sweeping since 08:07", "Sweeping since 08:07 · 4 of 12"],
  [
    "evidence-header-sweeping",
    "Sweeping since 08:07",
    "Sweeping since 08:07 Sweeping · 4 of 12 Sweep now",
  ],
])("requires the scheduled state text in %s: %s", (surface, before, after) => {
  expect(() =>
    assertSmokeViews(
      report.views.map((shot) =>
        shot.surface === surface
          ? {
              ...shot,
              qualifiers: [shot.qualifiers[0], shot.qualifiers[1]?.replace(before, after)],
            }
          : shot,
      ),
    ),
  ).toThrow("Missing state qualifier");
});

it.each(["1 source failed", "Read again", "Open Readiness →"])(
  "rejects a healthy Sweep that shows a problem: %s",
  (problem) => {
    expect(() =>
      assertSmokeViews(
        report.views.map((shot) =>
          shot.surface === "settings-sweep-healthy"
            ? {
                ...shot,
                qualifiers: [
                  shot.qualifiers[0],
                  shot.qualifiers[1]?.replace("Sources", `${problem} Sources`),
                ],
              }
            : shot,
        ),
      ),
    ).toThrow("Healthy Sweep shows a problem");
  },
);

it.each(["Schedule", "Last sweep", "GitHub budget", "Sources", "Every 5 min"])(
  "requires the Sweep section text: %s",
  (heading) => {
    expect(() =>
      assertSmokeViews(
        report.views.map((shot) =>
          shot.surface.startsWith("settings-sweep-")
            ? {
                ...shot,
                qualifiers: [shot.qualifiers[0], shot.qualifiers[1]?.replace(heading, "Omitted")],
              }
            : shot,
        ),
      ),
    ).toThrow("Missing Sweep section qualifier");
  },
);

it.each(["picker", "clipped"] as const)(
  "uses the shot's 740 px width for the Sweep %s check despite a different measured width",
  (field) => {
    expect(() =>
      assertSmokeViews(
        report.views.map((shot) =>
          shot.surface === "settings-sweep-idle" && shot.viewportWidth === 740
            ? {
                ...shot,
                geometry: shot.geometry.map((geometry) =>
                  geometry.rule === "sweep-reads"
                    ? {
                        ...geometry,
                        width: 900,
                        picker: field === "picker" ? "Readiness" : geometry.picker,
                        rows: geometry.rows.map((row) => ({
                          ...row,
                          sources:
                            field === "clipped"
                              ? row.sources.map((source) => ({
                                  ...source,
                                  x: geometry.card.x + geometry.card.width,
                                }))
                              : row.sources,
                        })),
                      }
                    : geometry,
                ),
              }
            : shot,
        ),
      ),
    ).toThrow(field === "picker" ? "Sweep picker" : "Sweep source clipped");
  },
);

it("rejects a measured Sweep width that differs from its shot with valid picker and folded rows", () => {
  expect(() =>
    assertSmokeViews(
      report.views.map((shot) =>
        shot.surface === "settings-sweep-idle" && shot.viewportWidth === 740
          ? {
              ...shot,
              geometry: shot.geometry.map((geometry) =>
                geometry.rule === "sweep-reads" ? { ...geometry, width: 900 } : geometry,
              ),
            }
          : shot,
      ),
    ),
  ).toThrow("Sweep measured width differs from shot");
});

it.each(Object.keys(scheduledQualifiers))(
  "requires overlay drag geometry on every scheduled capture: %s",
  (surface) => {
    for (const width of VIEW_WIDTHS) {
      for (const appearance of ["light", "dark"]) {
        expect(() =>
          assertSmokeViews(
            report.views.map((shot) =>
              shot.surface === surface &&
              shot.viewportWidth === width &&
              shot.appearance === appearance
                ? {
                    ...shot,
                    geometry: shot.geometry.filter(({ rule }) => rule !== "overlay-drag"),
                  }
                : shot,
            ),
          ),
        ).toThrow("Missing geometry rules");
      }
    }
  },
);

it.each(Object.keys(scheduledQualifiers).filter((surface) => surface.startsWith("settings-")))(
  "rejects a missing or draggable Sweep Settings backdrop: %s",
  (surface) => {
    for (const width of VIEW_WIDTHS) {
      for (const appearance of ["light", "dark"]) {
        for (const missing of [true, false]) {
          expect(() =>
            assertSmokeViews(
              report.views.map((shot) =>
                shot.surface === surface &&
                shot.viewportWidth === width &&
                shot.appearance === appearance
                  ? {
                      ...shot,
                      geometry: shot.geometry.map((geometry) =>
                        geometry.rule === "overlay-drag"
                          ? missing
                            ? { ...geometry, backdrop: undefined }
                            : {
                                ...geometry,
                                regions: geometry.regions.filter(
                                  ({ appRegion }) => appRegion === "drag",
                                ),
                              }
                          : geometry,
                      ),
                    }
                  : shot,
              ),
            ),
          ).toThrow(/backdrop/);
        }
      }
    }
  },
);

it("fails when a single surface/width/appearance combination is dropped or replaced", () => {
  const missing = report.views.filter(
    (shot) =>
      !(
        shot.surface === "settings-failed" &&
        shot.viewportWidth === 740 &&
        shot.appearance === "dark"
      ),
  );
  expect(() => assertSmokeViews(missing)).toThrow("Missing screenshot");
  const disguised = report.views.map((shot) =>
    shot.surface === "settings-failed" && shot.viewportWidth === 740 && shot.appearance === "dark"
      ? { ...shot, viewportWidth: 900 }
      : shot,
  );
  expect(() => assertSmokeViews(disguised)).toThrow(/settings-failed\/900\/dark/);
});

it.each(Object.keys(firstSweepQualifiers))(
  "requires every width and appearance and the state evidence for %s",
  (surface) => {
    for (const width of VIEW_WIDTHS) {
      for (const appearance of ["light", "dark"]) {
        const matches = (shot: SmokeReport["views"][number]) =>
          shot.surface === surface &&
          shot.viewportWidth === width &&
          shot.appearance === appearance;
        expect(report.views.some(matches)).toBe(true);
        expect(() => assertSmokeViews(report.views.filter((shot) => !matches(shot)))).toThrow(
          "Missing screenshot",
        );
        expect(() =>
          assertSmokeViews(
            report.views.map((shot) => (matches(shot) ? { ...shot, qualifiers: ["", ""] } : shot)),
          ),
        ).toThrow(/qualifier/);
        expect(() =>
          assertSmokeViews(
            report.views.map((shot) =>
              matches(shot) ? { ...shot, qualifiers: [shot.qualifiers[0], ""] } : shot,
            ),
          ),
        ).toThrow(/qualifier/);
        expect(() =>
          assertSmokeViews(
            report.views.map((shot) =>
              matches(shot)
                ? { ...shot, geometry: shot.geometry.filter((check) => check.rule !== "headers") }
                : shot,
            ),
          ),
        ).toThrow("Missing geometry rules");
      }
    }
  },
);

it("requires Today after acknowledgement at every width and appearance", () => {
  for (const width of VIEW_WIDTHS)
    for (const appearance of ["light", "dark"]) {
      const matches = (shot: SmokeReport["views"][number]) =>
        shot.surface === "today-acknowledged" &&
        shot.viewportWidth === width &&
        shot.appearance === appearance;
      expect(report.views.filter(matches)).toHaveLength(1);
      expect(() => assertSmokeViews(report.views.filter((shot) => !matches(shot)))).toThrow(
        "Missing screenshot",
      );
    }
});

it.each([
  [2, "Nothing is yours to move today.", "says nothing is yours above its rows"],
  [3, "one", "Missing Today count"],
  [3, "3", `Sidebar Today count 3 differs from snapshot Status ${acknowledgedSidebarCount}`],
  [4, "blocked conflict:entitlements:121 · waiting", 'Today draws "blocked conflict'],
  [4, "blocked · waiting conflict:entitlements:121 rollout", "Today draws"],
  [5, "blocked · waiting", "Missing line members"],
  [7, "", "Missing core Today count"],
  [
    7,
    String(acknowledgedExpectedCount + 1),
    `Core Today count ${acknowledgedExpectedCount + 1} differs from snapshot Status ${acknowledgedExpectedCount}`,
  ],
  [8, "", "Missing expected Today count"],
  [6, "acknowledged 1 · seen 1 · since 1", "not after an acknowledgement"],
  [6, "acknowledged 1 · seen 2 · since 0", "not after an acknowledgement"],
  [6, "", "not after an acknowledgement"],
] as const)("rejects acknowledged Today with qualifier %i as %j", (index, text, message) => {
  const qualifiers = [...acknowledgedQualifiers];
  qualifiers[index] = text;
  expect(() =>
    assertSmokeShot("today-acknowledged", syntheticImage(24, 20000), qualifiers),
  ).toThrow(message);
  expect(() =>
    assertSmokeViews(
      report.views.map((shot) =>
        shot.surface === "today-acknowledged" && shot.viewportWidth === 740
          ? { ...shot, qualifiers }
          : shot,
      ),
    ),
  ).toThrow(message);
});

it.each(["first-sweep-stopped", "first-sweep-stopped-saving"])(
  "rejects stale stopped capture qualifiers: %s",
  (surface) => {
    const mutate = (qualifiers: (text: readonly string[]) => string[]) =>
      report.views.map((shot) =>
        shot.surface === surface ? { ...shot, qualifiers: qualifiers(shot.qualifiers) } : shot,
      );
    expect(() =>
      assertSmokeViews(mutate((text) => ["Waiting for the first sweep", text[1] ?? ""])),
    ).toThrow("Missing stopped qualifier");
    if (surface === "first-sweep-stopped") {
      expect(() =>
        assertSmokeViews(mutate((text) => [text[0] ?? "", `${text[1]} Open Settings`])),
      ).toThrow("Unfixable stop offers Settings");
    }
  },
);

it.each([24, 240])("fails uniform and nearly one-colour images (%s)", (background) => {
  for (const inkPixels of [0, 1, 1280]) {
    expect(() =>
      assertSmokeShot("today", syntheticImage(background, inkPixels), qualifiers),
    ).toThrow("Blank screenshot");
  }
  expect(() =>
    assertSmokeShot("today", syntheticImage(background, 1281), qualifiers),
  ).not.toThrow();
});

it("fails missing or broken renderer geometry in the terminal report", () => {
  for (const geometry of [[], [{ rule: "drag", services: 13 }]]) {
    expect(() =>
      assertSmokeViews(
        report.views.map((shot) =>
          shot.surface === "strip-20" && shot.viewportWidth === 740 ? { ...shot, geometry } : shot,
        ),
      ),
    ).toThrow();
  }
  for (const proof of Object.keys(rejected))
    expect(() =>
      assertSmokeViews(
        report.views.map((shot) =>
          `${shot.surface}/${shot.viewportWidth}` === proof
            ? { ...shot, rejectedGeometry: undefined }
            : shot,
        ),
      ),
    ).toThrow(`Missing packaged broken-rule proof: ${proof}`);
  expect(() =>
    assertSmokeViews(
      report.views.map((shot) => ({
        ...shot,
        geometry: shot.geometry.map((check) =>
          shot.surface === "strip-20" && check.rule === "drag" ? { ...check, services: 13 } : check,
        ),
      })),
    ),
  ).toThrow("Drag probe requires 20 services");
});

it("requires the window edge and page scroll proof on every surface, width and appearance", () => {
  for (const shot of report.views) {
    expect(() =>
      assertSmokeViews(
        report.views.map((item) =>
          item === shot
            ? {
                ...item,
                geometry: item.geometry.filter((check) => check.rule !== "window"),
              }
            : item,
        ),
      ),
    ).toThrow();
    expect(() =>
      assertSmokeViews(
        report.views.map((item) =>
          item === shot
            ? {
                ...item,
                geometry: item.geometry.map((check) =>
                  check.rule === "window"
                    ? {
                        ...check,
                        scroll: { width: shot.viewportWidth, height: 1057 },
                      }
                    : check,
                ),
              }
            : item,
        ),
      ),
    ).toThrow(/Page scroll/);
  }
});
it("fails undersized or truncated images", () => {
  const image = syntheticImage(24, 20000);
  for (const mutation of [{ width: 639 }, { height: 399 }, { bytes: 1023 }]) {
    expect(() => assertSmokeShot("today", { ...image, ...mutation }, qualifiers)).toThrow(
      "Screenshot too small",
    );
  }
  expect(() =>
    assertSmokeShot("today", { ...image, bitmap: image.bitmap.subarray(4) }, qualifiers),
  ).toThrow("Invalid bitmap");
});

it.each(["today", "upstream", "upstream-row"])(
  "fails when %s lacks its envelope qualifier at capture time",
  (surface) => {
    const image = syntheticImage(24, 20000);
    expect(() => assertSmokeShot(surface, image, ["Last read 08:02", ""])).toThrow(
      "Missing envelope qualifier",
    );
    expect(() => assertSmokeShot(surface, image, ["", qualifiers[1]])).toThrow(
      "Missing sweep qualifier",
    );
    const mutation = report.views.map((shot) =>
      shot.surface === surface ? { ...shot, qualifiers: ["last read 08:02", ""] } : shot,
    );
    expect(() => assertSmokeViews(mutation)).toThrow("Missing envelope qualifier");
  },
);

it("rejects a blank image recorded in the terminal manifest", () => {
  expect(() =>
    assertSmokeViews(
      report.views.map((shot, index) =>
        index === 0 ? { ...shot, dominantFraction: 0.995 } : shot,
      ),
    ),
  ).toThrow("Blank screenshot");
});

it.each([
  { signal: "SIGTERM" },
  { hostPids: [102, 103] },
  { hostPids: [102, 103, 104, 105, 106, 107, 108, 108] },
  { channelTransfers: 8 },
  { fromCursor: 0 },
  { resumedCursor: 1 },
  { persistedCursors: [1, 2] },
  { sameRenderer: false },
  { freshChannel: false },
  { giveUpAcrossReload: false },
  { reloadExactlyOnce: false },
  { lateSubframeNoReconnect: false },
  { canceledNavigationNoReconnect: false },
])("rejects incomplete supervision evidence: %j", (failure) => {
  expect(() =>
    assertSmokeReport({ ...report, supervision: { ...report.supervision, ...failure } }),
  ).toThrow();
});

const mornings = report.views.filter((shot) => shot.morning);
const withMorning = (
  match: (shot: SmokeReport["views"][number]) => boolean,
  change: (shot: SmokeReport["views"][number]) => Partial<SmokeReport["views"][number]>,
) =>
  JSON.parse(
    JSON.stringify(report.views.map((shot) => (match(shot) ? { ...shot, ...change(shot) } : shot))),
  );
const evidence = (
  shot: SmokeReport["views"][number],
  change: { [K in keyof MorningEvidence]?: MorningEvidence[K] | undefined },
) => ({ morning: { ...shot.morning, ...change } as MorningEvidence });

it("lists Today on calm, busy and bad at 1440 and 740, busy also at 1000, a row card pinned at 1440, and busy with Sync PR pressed at 1440 and 752, in both appearances", () => {
  expect(
    mornings.map(
      ({ surface, viewportWidth, appearance }) => `${surface}/${viewportWidth}/${appearance}`,
    ),
  ).toHaveLength(26);
  const surfaces: [string, number[]][] = [
    ...["calm", "busy", "bad"].flatMap((morning): [string, number[]][] => [
      [`today-${morning}`, morning === "busy" ? [1440, 1000, 740] : [1440, 740]],
      [`today-${morning}-open`, [1440]],
    ]),
    ["today-busy-centre", [752]],
    ["today-busy-sync", [1440, 752]],
  ];
  for (const [id, widths] of surfaces)
    for (const appearance of ["light", "dark"]) {
      for (const viewportWidth of widths) {
        const matches = (shot: SmokeReport["views"][number]) =>
          shot.surface === id &&
          shot.viewportWidth === viewportWidth &&
          shot.appearance === appearance;
        expect(report.views.filter(matches)).toHaveLength(1);
        expect(() => assertSmokeViews(report.views.filter((shot) => !matches(shot)))).toThrow(
          "Missing screenshot",
        );
        expect(() =>
          assertSmokeViews(
            report.views.map((shot) =>
              matches(shot)
                ? { ...shot, appearance: appearance === "light" ? "dark" : "light" }
                : shot,
            ),
          ),
        ).toThrow(`Missing or duplicate screenshot: ${id}/${viewportWidth}/`);
      }
    }
});

it("fails the bad morning without its not-read chip, and a calm or busy one with a chip", () => {
  expect(() =>
    assertSmokeViews(
      withMorning(
        (shot) => shot.surface === "today-bad" && shot.viewportWidth === 740,
        () => ({ qualifiers: ["Last read 08:02", ""] }),
      ),
    ),
  ).toThrow("Missing not-read chip qualifier: today-bad/740");
  expect(() =>
    assertSmokeViews(
      withMorning(
        (shot) => shot.surface === "today-bad-open",
        () => ({
          qualifiers: ["Last read 08:02", "GitLab merge requests read failed · opens Evidence"],
        }),
      ),
    ),
  ).toThrow("Missing not-read chip qualifier: today-bad-open/1440");
  for (const surface of ["today-calm", "today-busy-open"])
    expect(() =>
      assertSmokeViews(
        withMorning(
          (shot) => shot.surface === surface,
          () => ({
            qualifiers: ["Last read 08:02", "Not read: partition's pull requests"],
          }),
        ),
      ),
    ).toThrow(`Unexpected not-read chip: ${surface}/`);
});

it("fails a capture that stops at window height or leaves a block outside the image", () => {
  const atWindow = withMorning(
    (shot) => shot.surface === "today-busy" && shot.viewportWidth === 1440,
    (shot) => ({ height: 1600, ...evidence(shot, { pageHeight: 800 }) }),
  );
  expect(() => assertSmokeViews(atWindow)).toThrow("Capture stops above the fold: today-busy/1440");
  const cropped = withMorning(
    (shot) => shot.surface === "today-calm" && shot.viewportWidth === 740,
    () => ({ height: 1000 * 2 }),
  );
  expect(() => assertSmokeViews(cropped)).toThrow("Image is not the full page: today-calm/740");
  const below = withMorning(
    (shot) => shot.surface === "today-bad-open",
    (shot) =>
      evidence(shot, {
        blocks: morningBlocks.bad.map((block) =>
          block.name === "can-wait" ? { ...block, top: 1600 } : block,
        ),
      }),
  );
  expect(() => assertSmokeViews(below)).toThrow(
    "Block can-wait outside the capture: today-bad-open/1440",
  );
  const noCanWait = withMorning(
    (shot) => shot.surface === "today-busy",
    (shot) =>
      evidence(shot, {
        blocks: morningBlocks.busy.filter(({ name }) => name !== "can-wait"),
      }),
  );
  expect(() => assertSmokeViews(noCanWait)).toThrow("Missing block can-wait: today-busy/1440");
  const calmCanWait = withMorning(
    (shot) => shot.surface === "today-calm",
    (shot) =>
      evidence(shot, {
        blocks: [
          ...morningBlocks.calm.slice(0, 3),
          { name: "can-wait", top: 560, height: 4 },
          ...morningBlocks.calm.slice(3),
        ],
      }),
  );
  expect(() => assertSmokeViews(calmCanWait)).toThrow("Unexpected block can-wait: today-calm/1440");
  const reordered = withMorning(
    (shot) => shot.surface === "today-busy",
    (shot) => evidence(shot, { blocks: [...morningBlocks.busy].reverse() }),
  );
  expect(() => assertSmokeViews(reordered)).toThrow("Blocks out of order: today-busy/1440");
});

it.each(["calm", "busy", "bad"] as const)(
  "fails the %s morning's Yours without the flow, its Backlog, Automation or Activity",
  (morning) => {
    for (const name of [
      ...(morning === "calm" ? ["flow", "waiting"] : ["flow", "can-wait"]),
      "moving",
      "history",
    ])
      expect(() =>
        assertSmokeViews(
          withMorning(
            (shot) => shot.surface === `today-${morning}` && shot.viewportWidth === 740,
            (shot) =>
              evidence(shot, {
                blocks: morningBlocks[morning].filter((block) => block.name !== name),
              }),
          ),
        ),
      ).toThrow(`Missing block ${name}: today-${morning}/740`);
    expect(() =>
      assertSmokeViews(
        withMorning(
          (shot) => shot.surface === `today-${morning}` && shot.viewportWidth === 740,
          (shot) =>
            evidence(shot, {
              blocks: [
                ...morningBlocks[morning].slice(0, 1),
                { name: "calm", top: 300, height: 20 },
                ...morningBlocks[morning].slice(1),
              ],
            }),
        ),
      ),
    ).toThrow(`Unexpected block calm: today-${morning}/740`);
  },
);

it("fails Sync PR pressed unless it draws only Sync PR members, with the station pressed on Yours", () => {
  const cases: [Parameters<typeof evidence>[1], string][] = [
    [{ pressed: "" }, "Wrong pressed"],
    [{ pressed: "sync template" }, "Wrong pressed"],
    [{ tab: "forks" }, "Wrong tab selected"],
    [{ members: lineMembers.busy }, "not core's"],
    [{ filtered: lineMembers.busy, members: lineMembers.busy }, "Filter keeps every row"],
    [{ filtered: undefined }, "Missing line members"],
    [
      { blocks: [...viewBlocks.sync, { name: "can-wait", top: 600, height: 140 }] },
      "Unexpected block can-wait",
    ],
    [{ view: "yours" }, "Wrong view"],
  ];
  for (const [change, message] of cases)
    expect(() =>
      assertSmokeViews(
        withMorning(
          (shot) => shot.surface === "today-busy-sync",
          (shot) => evidence(shot, change),
        ),
      ),
    ).toThrow(message);
});

it("fails busy without Blocked, and a morning with lines that says nothing is yours", () => {
  expect(() =>
    assertSmokeViews(
      withMorning(
        (shot) => shot.surface === "today-busy",
        (shot) =>
          evidence(shot, { blocks: morningBlocks.busy.filter(({ name }) => name !== "blocked") }),
      ),
    ),
  ).toThrow("Missing block blocked: today-busy/1440");
  expect(() =>
    assertSmokeViews(
      withMorning(
        (shot) => shot.surface === "today-calm",
        (shot) =>
          evidence(shot, {
            blocks: [
              ...morningBlocks.calm.slice(0, 1),
              { name: "calm", top: 300, height: 30 },
              ...morningBlocks.calm.slice(1),
            ],
          }),
      ),
    ),
  ).toThrow("Unexpected block calm: today-calm/1440");
});

it("fails a morning without its fixture, design sections, headline, pinned row card or geometry", () => {
  const cases: [string, (shot: SmokeReport["views"][number]) => object, string][] = [
    ["today-calm", () => ({ morning: undefined }), "Missing morning evidence"],
    ["today-busy", (shot) => evidence(shot, { fixture: "snapshot-1106.json" }), "Wrong fixture"],
    [
      "today-bad",
      (shot) => evidence(shot, { sections: morningSections("bad", false, 1440) }),
      "Wrong decision sections: today-bad/740",
    ],
    [
      "today-calm",
      (shot) => evidence(shot, { headline: "Nothing is yours to move today." }),
      "Wrong headline",
    ],
    [
      "today-busy",
      (shot) => evidence(shot, { headline: "1 thing needs you; 2 forks are stopped." }),
      "Wrong headline",
    ],
    [
      "today-busy",
      (shot) =>
        evidence(shot, {
          members: lineMembers.busy.replace("gate1:workflow gate1:unit", "gate1:workflow"),
        }),
      "not core's",
    ],
    [
      "today-busy",
      (shot) =>
        evidence(shot, {
          members: lineMembers.busy
            .replace(" gate1:unit", "")
            .replace("blocked sync-run:storage", "blocked sync-run:storage gate1:unit"),
        }),
      "not core's",
    ],
    [
      "today-bad",
      (shot) => evidence(shot, { lineMembers: "blocked · waiting" }),
      "Missing line members",
    ],
    ["today-calm", (shot) => evidence(shot, { todayCount: undefined }), "Missing Today count"],
    [
      "today-calm",
      (shot) => evidence(shot, { expectedTodayCount: undefined }),
      "Missing expected Today count",
    ],
    [
      "today-calm",
      (shot) => evidence(shot, { coreTodayCount: undefined }),
      "Missing core Today count",
    ],
    ["today-busy-open", (shot) => evidence(shot, { opened: undefined }), "Missing pinned row card"],
    ["today-calm-open", (shot) => evidence(shot, { opened: "" }), "Missing pinned row card"],
    [
      "today-busy",
      (shot) => evidence(shot, { opened: "Line › storage › Sync PR ›" }),
      "Unexpected opened row",
    ],
    ["today-bad", () => ({ geometry: [] }), "Missing geometry"],
    [
      "today-busy",
      (shot) => ({ geometry: [...shot.geometry, ...shot.geometry] }),
      "Missing geometry",
    ],
  ];
  for (const [surface, change, message] of cases)
    expect(() =>
      assertSmokeViews(
        withMorning(
          (shot) =>
            shot.surface === surface && (surface !== "today-bad" || shot.viewportWidth === 740),
          change,
        ),
      ),
    ).toThrow(message);
});

it("compares the sidebar with core membership when a morning regroups", () => {
  const surface = MORNING_SURFACES.find(({ id }) => id === "today-busy");
  const shot = mornings.find(({ surface }) => surface === "today-busy");
  if (!surface || !shot) throw new Error("Missing busy capture");
  const members = "blocked conflict:entitlements:121 · waiting rollout";
  const busyExpected = snapshotTodayCount(morningLines("busy"));
  const regrouped = {
    ...shot,
    ...evidence(shot, {
      members,
      lineMembers: members,
      todayCount: expectedSidebarCount(busyExpected, false),
      coreTodayCount: busyExpected,
      expectedTodayCount: busyExpected,
    }),
  };
  expect(() => assertMorningEvidence(surface, regrouped)).not.toThrow();
  expect(() =>
    assertMorningEvidence(surface, {
      ...regrouped,
      ...evidence(regrouped, { todayCount: "3" }),
    }),
  ).toThrow("Sidebar Today count differs from snapshot Status");
  expect(() =>
    assertMorningEvidence(surface, {
      ...regrouped,
      ...evidence(regrouped, { coreTodayCount: busyExpected + 1 }),
    }),
  ).toThrow("Core Today count differs from snapshot Status");
});

it("names the settled Today design's rulings per morning, width and pinned row card", () => {
  expect(morningSections("calm", false, 1440)).toEqual([
    "Today, Fleet flow and D6: Upstream, Sync PR, Integration and Main with the four doors and Environment",
    "Today, Yours: Blocked, To do, pending, Automation, Backlog and Activity, in the shared six-column rows; no On Today chip or place link",
    "X4: Today uses icon, Where, What, Status, Open and When",
  ]);
  expect(morningSections("busy", false, 1440, "sync")).toContain(
    "Today, Filter: Sync PR pressed keeps its rows and group members in Yours, names its scope and count on the tab row, and hides every other section",
  );
  expect(morningSections("bad", false, 740)).toEqual(
    expect.arrayContaining([
      "Z4: what the sweep did not read opens Evidence",
      "Today's six-column rows at a narrow centre",
    ]),
  );
  expect(morningSections("busy", true, 1440)).toContain(
    "Today, Yours: a row's What or Where opens its card; no row opens in place",
  );
});

it("logs each smoke section's own seconds and the run's seconds since launch", () => {
  const lines: string[] = [];
  const times = [2_200, 61_000, 61_000];
  const section = smokeSections(
    () => times.shift() ?? Number.NaN,
    (line) => lines.push(line),
  );
  section("launch");
  section("captures 1440/light");
  section("empty");
  expect(lines).toEqual([
    "Packaged smoke launch: 2.2 s, 2.2 of 480.0 s since launch",
    "Packaged smoke captures 1440/light: 58.8 s, 61.0 of 480.0 s since launch",
    "Packaged smoke empty: 0.0 s, 61.0 of 480.0 s since launch",
  ]);
});
