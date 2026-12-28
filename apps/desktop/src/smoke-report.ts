// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { APPENDIX_A_TOOLS } from "@spi-code/host";
import { assertSmokeGeometry, type SmokeGeometry } from "./smoke-geometry.js";
import {
  assertDrawnMembers,
  assertMorningEvidence,
  expectedSidebarCount,
  MORNING_SURFACES,
  type MorningEvidence,
} from "./smoke-mornings.js";
import { RUNS_FAILURE, RUNS_ROUTE } from "./smoke-service-runs.js";
import type { SupervisionReport } from "./smoke-supervision.js";

export const VIEW_WIDTHS = [1440, 900, 740] as const;

export function smokeTimeouts(env: NodeJS.ProcessEnv = process.env): {
  total: number;
  hostMessage: number;
} {
  const raw = env.SPI_CODE_PACKAGE_TIME_SCALE;
  const value = raw === undefined ? 1 : Number(raw.trim());
  assert(
    raw === undefined || (raw.trim() !== "" && Number.isFinite(value) && value >= 1 && value <= 10),
    "SPI_CODE_PACKAGE_TIME_SCALE must be a number from 1 to 10",
  );
  return {
    total: Math.ceil(480_000 * value),
    hostMessage: Math.ceil(10_000 * value),
  };
}

const timeouts = smokeTimeouts();
export const SMOKE_TIMEOUT_MS = timeouts.total;
export const SMOKE_HOST_MESSAGE_TIMEOUT_MS = timeouts.hostMessage;

const seconds = (ms: number) => (ms / 1000).toFixed(1);

export function smokeElapsed(ms: number): string {
  return `${seconds(ms)} of ${seconds(SMOKE_TIMEOUT_MS)} s`;
}

/** Each call logs the section since the last call and the time since launch. */
export function smokeSections(
  sinceLaunch: () => number = () => process.uptime() * 1000,
  log: (line: string) => void = console.log,
): (section: string) => void {
  let last = 0;
  return (section) => {
    const now = sinceLaunch();
    log(`Packaged smoke ${section}: ${seconds(now - last)} s, ${smokeElapsed(now)} since launch`);
    last = now;
  };
}

export const VIEW_SURFACES = [
  {
    id: "today",
    name: "Today",
    route: "today",
    place: "Today",
    selector: ".today .place-reading",
    designSection: "design/spi-code-today.md / The title row, Overview",
    qualified: true,
  },
  {
    id: "strip",
    name: "Footer sweep",
    route: "today",
    place: "Today",
    selector: "[data-slot=sidebar-footer] [data-sweep-line]",
    designSection: "design/spi-code-window.md / The footer sweep",
    qualified: true,
  },
  {
    id: "upstream",
    name: "Upstream",
    route: "upstream",
    place: "Upstream",
    selector: ".upstream-pane .fleet",
    designSection: "design/spi-code-upstream.md / The place",
    qualified: true,
  },
  {
    id: "environment",
    name: "Environment",
    route: "today/stack",
    place: "Today",
    selector: '.today .environment:has(.env-state[data-state="in-use"]) .env-day .env-borrow',

    designSection: "design/spi-code-window.md / Panes and width",
    qualified: false,
  },
  {
    id: "engineering-system",
    name: "Template",
    route: "today/template",
    place: "Today",
    selector: ".today .place-in-tab[data-place-name=Template] .place-reading",
    designSection: "design/spi-code-window.md / Panes and width",
    qualified: false,
  },
  {
    id: "releases",
    name: "Releases",
    route: "today/releases",
    place: "Today",
    selector: ".today .place-in-tab[data-place-name=Releases] .place-reading",
    designSection: "design/spi-code-window.md / Panes and width",
    qualified: false,
  },
  {
    id: "security",
    name: "Security",
    route: "today/security",
    place: "Today",
    selector: ".today .security-pane .security-headline",
    designSection: "design/spi-code-window.md / Panes and width",
    qualified: false,
  },
  {
    id: "service",
    name: "Service home: entitlements, Blocked and To do",
    route: "service/entitlements",
    place: "entitlements",
    selector: ".service-page[aria-label=entitlements] [data-section=blocked]",
    designSection: "design/spi-code-service-views.md / Flow, Overview",
    qualified: false,
  },
  {
    id: "service-runs",
    name: "Service home: search, Runs",
    route: RUNS_ROUTE,
    place: "search",
    selector: RUNS_FAILURE,
    designSection: "design/spi-code-service-views.md / Runs",
    qualified: false,
  },
  {
    id: "service-calm",
    name: "Service home: crs-catalog, calm and partly not read",
    route: "service/crs-catalog",
    place: "crs-catalog",
    selector: ".service-page[aria-label=crs-catalog] .today-calm",
    designSection: "design/spi-code-service-views.md / Overview, Not read",
    qualified: false,
  },
  {
    id: "service-upstream",
    name: "Service home: storage, Upstream tab",
    route: "service/storage/upstream",
    place: "storage",
    selector: ".service-page[aria-label=storage] [data-section=open]",
    designSection: "design/spi-code-service-views.md / Upstream",
    qualified: false,
  },
  {
    id: "service-security",
    name: "Service home: storage, Security tab with a grouped row open",
    route: "service/storage/security",
    place: "storage",
    selector: ".service-page[aria-label=storage] .service-security [data-row][data-open]",
    designSection: "design/spi-code-service-views.md / Security, Opened rows",
    qualified: false,
  },
  {
    id: "upstream-row",
    name: "Upstream / An open row",
    route: "upstream",
    place: "Upstream",
    selector: ".upstream-pane [data-open] + .upstream-opened .ask-about",
    designSection: "design/spi-code-upstream.md / Open upstream",
    qualified: true,
  },
  {
    id: "settings",
    name: "Settings / Readiness",
    route: "today",
    place: "Today",
    selector: "[role=dialog] [data-settings-section=readiness] .readiness-tools",
    designSection: "design/spi-code-settings.md / Readiness; PRD PS-08",
    qualified: false,
  },
  {
    id: "settings-first-launch",
    name: "Settings / Readiness on first launch",
    route: "today",
    place: "Today",
    selector: "[role=dialog] .settings-readiness-banner[data-readiness=attention]",
    designSection: "design/spi-code-settings.md / Readiness",
    qualified: false,
  },
  {
    id: "settings-first-launch-ready",
    name: "Settings / Readiness on first launch, Watch ready",
    route: "today",
    place: "Today",
    selector: "[role=dialog] .settings-readiness-banner[data-readiness=ready] button",
    designSection: "design/spi-code-settings.md / Readiness",
    qualified: false,
  },
  {
    id: "settings-failed",
    name: "Settings / Failed glab sign-in",
    route: "today",
    place: "Today",
    selector: "[role=dialog] .readiness-row[aria-label=glab] [role=alert]",
    designSection: "design/spi-code-settings.md / Readiness",
    qualified: false,
  },
  {
    id: "settings-appearance",
    name: "Settings / Appearance",
    route: "today",
    place: "Today",
    selector: "[role=dialog] [data-settings-section=appearance]",
    designSection: "design/spi-code-settings.md / Appearance",
    qualified: false,
  },
  {
    id: "settings-models",
    name: "Settings / Models",
    route: "today",
    place: "Today",
    selector: "[role=dialog] [data-settings-section=models] .models-group [role=switch]",
    designSection: "design/spi-code-settings.md / Models",
    qualified: false,
  },
  {
    id: "strip-20",
    name: "Sidebar / 20 pinned services",
    route: "today",
    place: "Today",
    selector: '[data-sidebar-row="service/smoke-service-20"]',
    designSection: "design/spi-code-window.md / The top row; design/spi-code-today.md / Pins",
    qualified: true,
  },
  {
    id: "sidebar",
    name: "Sidebar open",
    route: "today",
    place: "Today",
    selector: "#app-sidebar[data-state=expanded]",
    designSection: "design/spi-code-window.md / The top row; design/spi-code-today.md / Pins",
    qualified: true,
  },
  {
    id: "sidebar-hidden",
    name: "Sidebar hidden",
    route: "today",
    place: "Today",
    selector: "#app-sidebar[data-state=collapsed] ~ main .centre-row > .toggle-room",
    designSection: "design/spi-code-window.md / The top row, The sidebar's frame",
    qualified: true,
  },
  {
    id: "first-sweep-running",
    name: "First sweep / Failed sign-in and deferred source",
    route: "today",
    place: "Today",
    selector: ".today-first .sweep-row[data-source=upstream] .sweep-why button",
    designSection: "design/spi-code-window.md / The footer sweep; PRD Program shape and views",
    qualified: false,
  },
  {
    id: "first-sweep-throttled",
    name: "First sweep / Throttled",
    route: "today",
    place: "Today",
    selector: ".today-first .sweep-throttled time",
    designSection: "design/spi-code-window.md / The footer sweep; PRD Program shape and views",
    qualified: false,
  },
  {
    id: "first-sweep-stopped",
    name: "First sweep / Stopped while reading",
    route: "today",
    place: "Today",
    selector: ".today-first .today-first-actions",
    designSection: "design/spi-code-window.md / The footer sweep; PRD Program shape and views",
    qualified: false,
  },
  {
    id: "first-sweep-stopped-saving",
    name: "First sweep / Stopped while saving",
    route: "today",
    place: "Today",
    selector: ".today-first .today-first-actions",
    designSection: "design/spi-code-window.md / The footer sweep; PRD Program shape and views",
    qualified: false,
  },
  {
    id: "first-sweep-place",
    name: "Security / Before the first snapshot",
    route: "today/security",
    place: "Today",
    selector: ".today [data-before-sweep] .place-before-sweep",
    designSection: "design/spi-code-security.md / The page; PRD Program shape and views",
    qualified: false,
  },
  {
    id: "first-sweep-evidence",
    name: "Evidence / Retained first-sweep sources after hand-over",
    route: "today",
    place: "Today",
    selector: "[data-evidence=sweep] [data-sweep-list=completed] .sweep-rows",
    designSection: "design/spi-code-window.md / Evidence; PRD Program shape and views",
    qualified: false,
  },
  {
    id: "first-sweep-refresh",
    name: "Top row / Refresh over an older snapshot",
    route: "today",
    place: "Today",
    selector: ".today .place-reading",
    designSection: "design/spi-code-window.md / The top row, The footer sweep",
    qualified: true,
  },
  ...(["idle", "healthy", "sweeping", "saved-failure", "not-ready"] as const).map((state) => ({
    id: `settings-sweep-${state}` as const,
    name: `Settings / Sweep / ${state}`,
    route: "today",
    place: "Today",
    selector: "[role=dialog] [data-settings-section=sweep]",
    designSection: "design/spi-code-settings.md / Sweep; PRD ST-07",
    qualified: false,
  })),
  ...(["idle", "sweeping"] as const).map((state) => ({
    id: `evidence-header-${state}` as const,
    name: `Evidence / Sweep header / ${state}`,
    route: "today",
    place: "Today",
    selector: "[data-evidence=sweep] [data-sweep-header]",
    designSection: "design/spi-code-window.md / Evidence; PRD EV-03",
    qualified: false,
  })),
  {
    id: "today-acknowledged",
    name: "Today / Back after acknowledgement, its rows still drawn",
    route: "today",
    place: "Today",
    selector: ".today [data-section] .yours-row",
    designSection: "design/spi-code-today.md / Not read, The count; PRD PS-03, PS-19, AU-09",
    qualified: true,
  },
] as const;

export const BROKEN_PROOFS: Partial<Record<string, RegExp>> = {
  "strip-20/740": /^Toggle sidebar at .* lies in a drag rectangle$/,
};

export function geometryRules(surface: string, _width: number): SmokeGeometry["rule"][] {
  if (surface.startsWith("settings-sweep-"))
    return ["window", "settings", "sweep-visible", "sweep-reads", "overlay-drag"];
  if (surface.startsWith("evidence-header-"))
    return ["window", "headers", "sweep-visible", "overlay-drag"];
  if (surface === "first-sweep-evidence") return ["window", "headers", "failed-reads"];
  if (surface.startsWith("first-sweep-")) return ["window", "headers"];
  if (surface.startsWith("settings")) return ["window", "settings"];
  if (["today", "upstream-row", "strip-20", "sidebar", "sidebar-hidden"].includes(surface))
    return ["window", "headers", "drag"];
  return ["window"];
}

export interface SmokeShot {
  surface: string;
  appearance: "light" | "dark";
  viewportWidth: number;
  file: string;
  width: number;
  height: number;
  bytes: number;
  dominantFraction: number;
  qualifiers: string[];
  geometry: SmokeGeometry[];
  rejectedGeometry?: string;
  morning?: MorningEvidence;
}

export function assertSmokeShot(
  surfaceId: string,
  image: { width: number; height: number; bitmap: Uint8Array; bytes: number } | undefined,
  qualifiers: readonly string[],
): Pick<SmokeShot, "width" | "height" | "bytes" | "dominantFraction" | "qualifiers"> {
  const checked = assertSmokeImage(surfaceId, image);
  assertSmokeQualifiers(surfaceId, qualifiers);
  return { ...checked, qualifiers: [...qualifiers] };
}

export function assertSmokeImage(
  surfaceId: string,
  image: { width: number; height: number; bitmap: Uint8Array; bytes: number } | undefined,
): Pick<SmokeShot, "width" | "height" | "bytes" | "dominantFraction"> {
  assert(image, `Missing screenshot: ${surfaceId}`);
  const { width, height, bitmap, bytes } = image;
  assert(width >= 640 && height >= 400 && bytes >= 1024, `Screenshot too small: ${surfaceId}`);
  assert.equal(bitmap.length, width * height * 4, `Invalid bitmap: ${surfaceId}`);
  const buckets = new Uint32Array(4096);
  let dominant = 0;
  for (let offset = 0; offset < bitmap.length; offset += 4) {
    const bucket =
      ((bitmap[offset] ?? 0) >> 4) |
      (((bitmap[offset + 1] ?? 0) >> 4) << 4) |
      (((bitmap[offset + 2] ?? 0) >> 4) << 8);
    const count = (buckets[bucket] ?? 0) + 1;
    buckets[bucket] = count;
    dominant = Math.max(dominant, count);
  }
  const dominantFraction = dominant / (width * height);
  assert(dominantFraction < 0.995, `Blank screenshot: ${surfaceId}`);
  return { width, height, bytes, dominantFraction };
}

function assertSmokeQualifiers(surfaceId: string, qualifiers: unknown): void {
  const surface = VIEW_SURFACES.find(({ id }) => id === surfaceId);
  assert(surface, `Unknown surface: ${surfaceId}`);
  assert(Array.isArray(qualifiers) && qualifiers.every((text) => typeof text === "string"));
  const first = surfaceId.startsWith("first-sweep-");
  assert(
    (first ? /first sweep|last read/i : /last read/i).test(qualifiers[0] ?? ""),
    `Missing sweep qualifier: ${surfaceId}`,
  );
  const text = qualifiers[1] ?? "";
  const states: Record<string, RegExp[]> = {
    "settings-sweep-idle": [
      /Last sweep 08:02 1 source failed/,
      /Next sweep 08:07 GitHub budget/,
      /4,865 points · resets 09:36/,
      /Read again Last sweep/,
    ],
    "settings-sweep-healthy": [
      /Sweep now Last sweep 08:02 Next sweep 08:07 GitHub budget/,
      /4,865 points · resets 09:36/,
    ],
    "settings-sweep-sweeping": [/View live sweep → Sweeping Last sweep/],
    "settings-sweep-saved-failure": [
      /Last sweep 09:04 1 source failed/,
      /Next sweep 09:09 GitHub budget/,
      /Read again Last sweep/,
    ],
    "settings-sweep-not-ready": [
      /Open Readiness → Sweep now Last sweep/,
      /1 source failed GitHub budget/,
    ],
    "evidence-header-idle": [/Swept 08:02 · next sweep 08:07/, /Read again/],
    "evidence-header-sweeping": [/^The sweep Sweeping since 08:07$/],
    "first-sweep-running": [
      /First sweep is reading the program/,
      /6 run lists cut short; rest read/,
      /3 reads failed/,
      /Reads failed for 3 services: unit, crs-catalog, crs-conversion\./,
      /waits for GitHub budget.*after 09:10/,
      /glab is not signed in/,
      /Open Settings/,
    ],
    "first-sweep-throttled": [/GitHub asked SPI Code to slow down/, /Resumes at 09:10/],
    "first-sweep-stopped": [
      /The first sweep stopped/,
      /stopped while reading Workflow runs/,
      /tries again at 09:07/,
      /Try again/,
    ],
    "first-sweep-stopped-saving": [
      /The first sweep stopped/,
      /stopped while saving/,
      /The disk is full/,
      /Try again/,
    ],
    "first-sweep-place": [/Security opens after the first sweep/, /It is read 11th of 12/],
    "first-sweep-evidence": [
      /The sweep/,
      /Sources/i,
      /7 of 13 read/,
      /3 reads failed/,
      /Read failed: unit, crs-catalog, crs-conversion\./,
      /waits for GitHub budget.*after 09:10/,
      /glab is not signed in/,
    ],
  };
  if (surfaceId.startsWith("settings-sweep-"))
    for (const pattern of [/Schedule/i, /Last sweep/, /GitHub budget/, /Sources/i, /Every 5 min/])
      assert(pattern.test(text), `Missing Sweep section qualifier: ${surfaceId} (${pattern})`);
  for (const pattern of states[surfaceId] ?? [])
    assert(pattern.test(text), `Missing state qualifier: ${surfaceId} (${pattern})`);
  if (surfaceId === "settings-sweep-healthy")
    assert(!/failed|Read again|Open Readiness/.test(text), "Healthy Sweep shows a problem");
  if (["first-sweep-stopped", "first-sweep-stopped-saving"].includes(surfaceId)) {
    assert(qualifiers[0] === "First sweep stopped", `Missing stopped qualifier: ${surfaceId}`);
  }
  if (surfaceId === "first-sweep-stopped") {
    assert(!/Open Settings/.test(text), `Unfixable stop offers Settings: ${surfaceId}`);
  }
  if (["first-sweep-running", "first-sweep-throttled", "first-sweep-place"].includes(surfaceId))
    assert(
      /First sweep · 9 of 12 sources done/.test(qualifiers[0] ?? ""),
      `Missing progress qualifier: ${surfaceId}`,
    );
  if (surfaceId === "first-sweep-evidence")
    assert(/last read/i.test(qualifiers[0] ?? ""), "Missing hand-over qualifier");
  if (surfaceId === "first-sweep-refresh")
    assert(
      /Last read 08:02.*sweeping, 4 of 12/i.test(qualifiers[0] ?? ""),
      "Missing refresh qualifier",
    );
  if (surface.qualified && surfaceId !== "strip")
    assert(
      /failed|incomplete|truncated|not read|read only in part/i.test(qualifiers[1] ?? ""),
      `Missing envelope qualifier: ${surfaceId}`,
    );
  if (surfaceId === "today-acknowledged") assertAcknowledgedToday(qualifiers);
}

/**
 * Qualifiers 2 to 8: Today's calm sentence, the sidebar's Today count, the member rows Blocked and
 * To do draw, the members of the fixture's lines, "acknowledged <cursor> · seen <cursor> · since
 * <n>" from the acknowledgement and the snapshot, core's count, and the snapshot's independent
 * Status count.
 */
function assertAcknowledgedToday(qualifiers: readonly string[]): void {
  const [
    ,
    ,
    verdict = "",
    pip = "",
    drawn = "",
    members = "",
    seen = "",
    core = "",
    expected = "",
  ] = qualifiers;
  assert(
    /^acknowledged (\d+) · seen \1 · since 0$/.test(seen),
    `Today is not after an acknowledgement with nothing new: ${seen}`,
  );
  assert.equal(verdict, "", `Today says nothing is yours above its rows: ${verdict}`);
  assert(/^(?:\d+\+?)?$/.test(pip), `Missing Today count: ${pip}`);
  assertDrawnMembers(drawn, members, "today-acknowledged");
  assert(/^[1-9]\d*$/.test(core), `Missing core Today count: ${core}`);
  assert(/^[1-9]\d*$/.test(expected), `Missing expected Today count: ${expected}`);
  const drawnCount = expectedSidebarCount(Number(expected), true);
  assert.equal(
    pip,
    drawnCount,
    `Sidebar Today count ${pip} differs from snapshot Status ${drawnCount}`,
  );
  assert.equal(core, expected, `Core Today count ${core} differs from snapshot Status ${expected}`);
}

export function assertSmokeViews(value: unknown): asserts value is SmokeShot[] {
  assert(Array.isArray(value), "Missing views step");
  assert.equal(
    value.length,
    VIEW_SURFACES.length * VIEW_WIDTHS.length * 2 +
      MORNING_SURFACES.reduce((count, { widths }) => count + widths.length * 2, 0),
    "Missing screenshot",
  );
  for (const { id } of VIEW_SURFACES) {
    for (const viewportWidth of VIEW_WIDTHS) {
      for (const appearance of ["light", "dark"]) {
        const shot = onlyShot(value, id, viewportWidth, appearance);
        assertShotImage(shot, id, viewportWidth, appearance);
        assertSmokeQualifiers(id, shot.qualifiers);
        assert(
          Array.isArray(shot.geometry),
          `Missing geometry: ${id}/${viewportWidth}/${appearance}`,
        );
        const rules = geometryRules(id, viewportWidth);
        assert.equal(
          shot.geometry.length,
          rules.length,
          `Missing geometry rules: ${id}/${viewportWidth}/${appearance}`,
        );
        for (const [index, geometry] of shot.geometry.entries()) {
          assertSmokeGeometry(geometry, viewportWidth);
          assert.equal(geometry.rule, rules[index], `Wrong geometry rule: ${id}`);
          if (id.startsWith("settings-sweep-") && geometry.rule === "overlay-drag") {
            assert.equal(geometry.overlay, "[role=dialog].settings", "Wrong Sweep overlay");
            assert(geometry.backdrop, "Missing Sweep Settings backdrop");
          }
          if (id === "strip-20" && geometry.rule === "drag")
            assert.equal(geometry.services, 20, "Drag probe requires 20 services");
        }
        const rejects = appearance === "light" && BROKEN_PROOFS[`${id}/${viewportWidth}`];
        if (rejects)
          assert(
            typeof shot.rejectedGeometry === "string" && rejects.test(shot.rejectedGeometry),
            `Missing packaged broken-rule proof: ${id}/${viewportWidth}`,
          );
      }
    }
  }
  for (const surface of MORNING_SURFACES) {
    for (const viewportWidth of surface.widths) {
      for (const appearance of ["light", "dark"]) {
        const shot = onlyShot(value, surface.id, viewportWidth, appearance);
        assertShotImage(shot, surface.id, viewportWidth, appearance);
        assertMorningEvidence(surface, shot as Parameters<typeof assertMorningEvidence>[1]);
        assert(
          Array.isArray(shot.geometry) && shot.geometry.length === 1,
          `Missing geometry: ${surface.id}/${viewportWidth}/${appearance}`,
        );
        const [geometry]: unknown[] = shot.geometry;
        assertSmokeGeometry(geometry, viewportWidth);
        assert.equal(geometry.rule, "window", `Wrong geometry rule: ${surface.id}`);
      }
    }
  }
}

function onlyShot(
  value: unknown[],
  id: string,
  viewportWidth: number,
  appearance: string,
): Record<string, unknown> {
  const matches: Record<string, unknown>[] = value.filter(
    (shot: unknown): shot is Record<string, unknown> =>
      shot !== null &&
      typeof shot === "object" &&
      "surface" in shot &&
      shot.surface === id &&
      "viewportWidth" in shot &&
      shot.viewportWidth === viewportWidth &&
      "appearance" in shot &&
      shot.appearance === appearance,
  );
  assert.equal(
    matches.length,
    1,
    `Missing or duplicate screenshot: ${id}/${viewportWidth}/${appearance}`,
  );
  const [shot] = matches;
  assert(shot);
  return shot;
}

function assertShotImage(
  shot: Record<string, unknown>,
  id: string,
  viewportWidth: number,
  appearance: string,
): void {
  assert.equal(shot.file, `views/${id}-${viewportWidth}-${appearance}.png`);
  assert(
    typeof shot.width === "number" &&
      shot.width >= 640 &&
      typeof shot.height === "number" &&
      shot.height >= 400 &&
      typeof shot.bytes === "number" &&
      shot.bytes >= 1024,
    "Screenshot too small",
  );
  assert(
    typeof shot.dominantFraction === "number" &&
      shot.dominantFraction >= 0 &&
      shot.dominantFraction < 0.995,
    "Blank screenshot",
  );
}

export interface SmokeReport {
  version: string;
  commit: string;
  updates: {
    state: { status: "disabled"; reason: "smoke" };
    updaterFromAsar: boolean;
    menuRoles: "passed" | "not-applicable";
  };
  mainPid: number;
  hostPid: number;
  restartedHostPid: number;
  rendererPids: number[];
  mainNodeVersion: string;
  hostNodeVersion: string;
  sqliteIsTransaction: true;
  tray: boolean;
  rendererRoundTrip: boolean;
  reloadRoundTrip: boolean;
  permissionDenied: boolean;
  permissionQueryDenied: boolean;
  malformed: "rejected" | "accepted";
  rowSurvived: true;
  listeners: string[];
  tools: { name: string; outcome: "completed" | "refused" | "error" }[];
  deniedBuiltIn: { name: string; outcome: "refused" };
  supervision: SupervisionReport;
  views: SmokeShot[];
}

export function assertSmokeReport(value: unknown): asserts value is SmokeReport {
  assert(value !== null && typeof value === "object", "Smoke report must be an object");
  const report = value as Record<string, unknown>;
  assert(
    typeof report.version === "string" && /^\d+\.\d+\.\d+$/u.test(report.version),
    "version must be X.Y.Z",
  );
  assert(
    typeof report.commit === "string" &&
      (report.commit === "unknown" || /^[0-9a-f]{7}$/u.test(report.commit)),
    "commit must be a short commit or unknown",
  );
  assert(report.updates !== null && typeof report.updates === "object", "Missing updater proof");
  const updates = report.updates as Record<string, unknown>;
  assert.deepEqual(updates.state, { status: "disabled", reason: "smoke" });
  assert(typeof updates.updaterFromAsar === "boolean");
  assert(updates.menuRoles === "passed" || updates.menuRoles === "not-applicable");
  for (const key of ["mainPid", "hostPid", "restartedHostPid"]) {
    assert(Number.isSafeInteger(report[key]) && Number(report[key]) > 0, `${key} must be a pid`);
  }
  assert.equal(new Set([report.mainPid, report.hostPid, report.restartedHostPid]).size, 3);
  assert(Array.isArray(report.rendererPids) && report.rendererPids.length > 0);
  for (const pid of report.rendererPids) {
    assert(Number.isSafeInteger(pid) && pid > 0, "rendererPids must contain pids");
    assert(![report.mainPid, report.hostPid, report.restartedHostPid].includes(pid));
  }
  for (const key of ["mainNodeVersion", "hostNodeVersion"]) {
    assert(typeof report[key] === "string" && /^\d+\.\d+\.\d+$/.test(report[key]));
    const [major, minor] = report[key].split(".").map(Number);
    assert(
      major !== undefined && minor !== undefined && (major > 22 || (major === 22 && minor >= 16)),
    );
  }
  assert.equal(report.sqliteIsTransaction, true);
  assert.equal(report.tray, true, "Packaged smoke must show the tray present");
  assert.equal(report.rendererRoundTrip, true);
  assert.equal(report.reloadRoundTrip, true);
  assert.equal(report.permissionDenied, true);
  assert.equal(report.permissionQueryDenied, true);
  assert.equal(report.malformed, "rejected");
  assert.equal(report.rowSurvived, true);
  assert.deepEqual(report.listeners, []);
  assertSmokeViews(report.views);
  assertSmokeTools(report.tools, report.deniedBuiltIn);
  assert(report.supervision !== null && typeof report.supervision === "object");
  const supervision = report.supervision as Record<string, unknown>;
  assert.equal(supervision.signal, "SIGKILL");
  assert(Array.isArray(supervision.hostPids) && supervision.hostPids.length === 8);
  for (const pid of supervision.hostPids) assert(Number.isSafeInteger(pid) && pid > 0);
  assert.equal(new Set(supervision.hostPids).size, 8);
  assert.equal(supervision.hostPids[0], report.hostPid);
  assert.equal(supervision.hostPids[1], report.restartedHostPid);
  assert.equal(supervision.channelTransfers, 9);
  assert(Number.isSafeInteger(supervision.fromCursor) && Number(supervision.fromCursor) > 0);
  assert(
    Number.isSafeInteger(supervision.resumedCursor) &&
      Number(supervision.resumedCursor) > Number(supervision.fromCursor),
  );
  assert.deepEqual(supervision.persistedCursors, [supervision.resumedCursor]);
  assert.equal(supervision.sameRenderer, true);
  assert.equal(supervision.freshChannel, true);
  assert.equal(supervision.giveUpAcrossReload, true);
  assert.equal(supervision.reloadExactlyOnce, true);
  assert.equal(supervision.lateSubframeNoReconnect, true);
  assert.equal(supervision.canceledNavigationNoReconnect, true);
}

export function assertSmokeTools(
  value: unknown,
  deniedBuiltIn: unknown,
): asserts deniedBuiltIn is SmokeReport["deniedBuiltIn"] {
  assert(Array.isArray(value));
  const tools = value as SmokeReport["tools"];
  assert.equal(tools.length, APPENDIX_A_TOOLS.length);
  assert.equal(new Set(tools.map(({ name }) => name)).size, APPENDIX_A_TOOLS.length);
  for (const { name, tier } of APPENDIX_A_TOOLS) {
    const observed = tools.find((tool) => tool.name === name);
    assert(observed, `Missing tool: ${name}`);
    assert.equal(observed.outcome, tier === "Read" ? "completed" : "refused");
  }
  assert(deniedBuiltIn !== null && typeof deniedBuiltIn === "object");
  assert("name" in deniedBuiltIn && deniedBuiltIn.name === "builtin:shell");
  assert("outcome" in deniedBuiltIn && deniedBuiltIn.outcome === "refused");
}
