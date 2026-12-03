// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it, vi } from "vitest";
import {
  assertSmokeGeometry,
  flowViewport,
  type SmokeGeometry,
  type SmokeRect,
  viewportNear,
  widthNotUnder,
} from "./smoke-geometry.js";

const rect = (x: number, y: number, width: number, height: number) => ({
  x,
  y,
  width,
  height,
});

const headerPanes = [rect(0, 0, 231, 800), rect(232, 0, 1208, 800)];
const headers: SmokeGeometry = {
  rule: "headers",
  panes: headerPanes,
  headers: headerPanes.map((pane, index) => ({
    rect: { ...pane, height: 44 },
    rule: index === 0 ? 0 : 1,
  })),
};
const window: SmokeGeometry = {
  rule: "window",
  rightPanels: 0,
  panelToggles: 0,
  viewport: rect(0, 0, 1440, 800),
  scroll: { width: 1440, height: 800 },
  panes: [rect(0, 0, 232, 800), rect(232, 0, 1208, 800)],
};
const settings: SmokeGeometry = {
  rule: "settings",
  viewport: rect(0, 0, 740, 800),
  dialog: rect(24, 120, 692, 560),
};
const sidebarToggle = { label: "Toggle sidebar", rect: rect(76, 8, 28, 28) };
const titleControl = { label: "Pin", rect: rect(542, 8, 240, 28) };
const endControl = { label: "Pin service", rect: rect(1260, 8, 28, 28) };
const drag: SmokeGeometry = {
  rule: "drag",
  services: 20,
  controls: "overlay",
  clear: rect(0, 0, 1302, 44),
  viewport: rect(0, 0, 1440, 800),
  centre: rect(232, 0, 848, 44),
  regions: [
    { appRegion: "no-drag", rect: sidebarToggle.rect },
    { appRegion: "drag", rect: rect(0, 0, 231, 44) },
    { appRegion: "no-drag", rect: sidebarToggle.rect },
    { appRegion: "drag", rect: rect(232, 0, 848, 44) },
    { appRegion: "no-drag", rect: titleControl.rect },
    { appRegion: "no-drag", rect: endControl.rect },
  ],
  targets: [sidebarToggle, titleControl, endControl],
};
const failedReads: SmokeGeometry = {
  rule: "failed-reads",
  section: rect(1101, 650, 323, 52),
  panel: rect(1084, 88, 356, 712),
  rows: [{ source: "GitHub issues and PRs", outcome: "access denied · legal" }],
};
const sweepVisible: SmokeGeometry = {
  rule: "sweep-visible",
  viewport: rect(0, 0, 740, 800),
  panel: rect(380, 88, 360, 712),
  elements: [rect(396, 120, 328, 100), rect(396, 150, 150, 40), rect(560, 120, 140, 30)],
};
const sweepReads: SmokeGeometry = {
  rule: "sweep-reads",
  width: 740,
  picker: "Sweep",
  rows: Array.from({ length: 4 }, (_, index) => ({
    name: rect(42, 300 + index * 64, 656, 24),
    cadence: rect(42, 328 + index * 64, 120, 18),
    lastRead: rect(580, 328 + index * 64, 118, 18),
    label: "last read",
  })),
};

it("rejects a named sweep header or control scrolled out of its panel or viewport", () => {
  expect(() => assertSmokeGeometry(sweepVisible)).not.toThrow();
  for (const bounds of [rect(396, 60, 328, 100), rect(396, 750, 328, 100)]) {
    expect(() =>
      assertSmokeGeometry({
        ...sweepVisible,
        elements: [bounds, ...sweepVisible.elements.slice(1)],
      }),
    ).toThrow("Sweep element outside");
  }
  expect(() => assertSmokeGeometry({ ...sweepVisible, panel: rect(380, -20, 360, 820) })).toThrow(
    "Sweep panel outside viewport",
  );
  expect(() => assertSmokeGeometry({ ...sweepVisible, elements: [] })).toThrow();
});

it("requires the Sweep picker and every last-read cell below its source at 740 px", () => {
  expect(() => assertSmokeGeometry(sweepReads)).not.toThrow();
  expect(() => assertSmokeGeometry({ ...sweepReads, picker: "Readiness" })).toThrow("Sweep picker");
  for (const change of [
    { lastRead: rect(580, 300, 118, 18) },
    { cadence: rect(42, 300, 120, 18) },
    { label: "" },
  ]) {
    expect(() =>
      assertSmokeGeometry({
        ...sweepReads,
        rows: sweepReads.rows.map((row, index) => (index === 0 ? { ...row, ...change } : row)),
      }),
    ).toThrow(/Sweep/);
  }
  expect(() => assertSmokeGeometry({ ...sweepReads, rows: sweepReads.rows.slice(1) })).toThrow();
});

it("takes a shot read a CSS pixel or two wide at a fractional scale but not another shot's width", () => {
  expect(() => assertSmokeGeometry({ ...sweepReads, width: 741, scale: 1.5 }, 740)).not.toThrow();
  expect(() => assertSmokeGeometry({ ...sweepReads, width: 902, scale: 1.25 }, 900)).not.toThrow();
  expect(() => assertSmokeGeometry({ ...sweepReads, width: 743, scale: 1.5 }, 740)).toThrow(
    "Sweep measured width differs from shot",
  );
  expect(() => assertSmokeGeometry({ ...sweepReads, width: 900, scale: 1.5 }, 740)).toThrow(
    "Sweep measured width differs from shot",
  );
});

it.each([undefined, 1, 2])("keeps a Sweep width within a pixel at a whole scale (%s)", (scale) => {
  expect(() => assertSmokeGeometry({ ...sweepReads, width: 741, scale }, 740)).not.toThrow();
  expect(() => assertSmokeGeometry({ ...sweepReads, width: 742, scale }, 740)).toThrow(
    "Sweep measured width differs from shot",
  );
});

it.each([0, Number.NaN, "1.5"])("refuses a Sweep probe at scale %s", (scale) => {
  expect(() => assertSmokeGeometry({ ...sweepReads, scale }, 740)).toThrow("Sweep scale invalid");
});

it.each([
  [520, 1, true],
  [520.99, 1, true],
  [521, 1, false],
  [519.99, 1, false],
  [521.5, 1.25, true],
  [521.6, 1.25, false],
  [519.2, 1.25, false],
  [521.33, 1.5, true],
  [519.6, 1.5, false],
  [521.5, 2, false],
])("takes %s px as not under 520 within one window step at %sx: %s", (width, scale, ok) => {
  expect(widthNotUnder(width, 520, scale)).toBe(ok);
});

const titleBar = { appRegion: "drag" as const, rect: rect(0, 0, 740, 44) };
const settingsPopup = { appRegion: "no-drag" as const, rect: rect(24, 24, 692, 512) };
const overlayDrag: SmokeGeometry = {
  rule: "overlay-drag",
  overlay: "[role=dialog].settings",
  viewport: rect(0, 0, 740, 560),
  regions: [titleBar, { appRegion: "no-drag", rect: rect(700, 8, 28, 28) }, settingsPopup],
  targets: [{ label: "Close settings", rect: rect(684, 32, 24, 24) }],
};

const pinEnd: SmokeGeometry = {
  rule: "pin-end",
  end: 1430,
  clear: 1440,
  title: rect(248, 12, 80, 20),
  pin: rect(1372, 10, 24, 24),
  toggle: rect(1402, 8, 28, 28),
};

it("puts the top row's pin control 6 px before the panel toggle, or at the part's end", () => {
  expect(() => assertSmokeGeometry(pinEnd)).not.toThrow();
  expect(() =>
    assertSmokeGeometry({ ...pinEnd, toggle: null, pin: rect(1406, 10, 24, 24) }),
  ).not.toThrow();
  expect(() => assertSmokeGeometry({ ...pinEnd, pin: null })).toThrow(
    "Top-row pin control is not drawn",
  );
  expect(() => assertSmokeGeometry({ ...pinEnd, pin: rect(336, 10, 24, 24) })).toThrow(
    "Top-row pin control ends at 360, not 1396",
  );
  expect(() => assertSmokeGeometry({ ...pinEnd, pin: rect(1370.5, 10, 24, 24) })).toThrow(
    "Top-row pin control ends at",
  );
  expect(() => assertSmokeGeometry({ ...pinEnd, clear: 1390 })).toThrow("window controls");
});

it("puts a service's Ask after the pin control, 6 px apart, at the part's end", () => {
  const service = {
    ...pinEnd,
    toggle: null,
    pin: rect(1376, 10, 24, 24),
    ask: rect(1406, 10, 24, 24),
  };
  expect(() => assertSmokeGeometry(service)).not.toThrow();
  expect(() =>
    assertSmokeGeometry({ ...service, pin: rect(1406, 10, 24, 24), ask: rect(1376, 10, 24, 24) }),
  ).toThrow("Top-row pin control ends at 1430, not 1400");
  expect(() => assertSmokeGeometry({ ...service, pin: rect(1372, 10, 24, 24) })).toThrow(
    "Top-row pin control ends at 1396, not 1400",
  );
  expect(() => assertSmokeGeometry({ ...service, ask: rect(1406, 30, 24, 24) })).toThrow(
    "Top-row Ask off the row",
  );
  expect(() =>
    assertSmokeGeometry({
      ...service,
      pin: rect(1342, 10, 24, 24),
      ask: rect(1372, 10, 24, 24),
      toggle: rect(1404, 8, 28, 28),
    }),
  ).toThrow("Top-row Ask is not 6 px before the right-panel toggle");
});

it.each([window, headers, settings, drag, failedReads, overlayDrag])(
  "accepts measured $rule geometry",
  (value) => {
    expect(() => assertSmokeGeometry(value)).not.toThrow();
  },
);

it("reports the quarter-pixel clipping reproduced at CI's 1x scale with the actual row text", () => {
  const clipped = { ...failedReads, section: { ...failedReads.section, y: 748.25 } };
  expect(() => assertSmokeGeometry(clipped)).toThrow(
    `Failed reads outside panel: ${JSON.stringify(clipped)}`,
  );
});

it("rejects incorrect failed-read wording after measurement instead of waiting for a DOM timeout", () => {
  const wrong = {
    ...failedReads,
    rows: [{ source: "GitHub issues and PRs", outcome: "core text or missing fleet ids" }],
  };
  expect(() => assertSmokeGeometry(wrong)).toThrow(`Failed-read wording: ${JSON.stringify(wrong)}`);
});

it("checks failed-read bounds and wording in UTC with a clock shifted 400 days", () => {
  vi.useFakeTimers();
  vi.stubEnv("TZ", "UTC");
  vi.setSystemTime(new Date(Date.parse("2026-11-06T15:04:00Z") + 400 * 86_400_000));
  try {
    expect(() => assertSmokeGeometry(failedReads)).not.toThrow();
    expect(() =>
      assertSmokeGeometry({ ...failedReads, rows: [{ ...failedReads.rows[0], outcome: "" }] }),
    ).toThrow(/Failed-read wording/);
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it.each([
  { width: 1455, height: 800 },
  { width: 1440, height: 1057 },
  { width: 1441, height: 800 },
])("rejects page overflow in either axis even when all panes fit: %j", (scroll) => {
  expect(() => assertSmokeGeometry({ ...window, scroll })).toThrow(/Page scroll/);
});

it("takes a 125% window's whole-pixel scroll size as its 1441.6 px viewport, not a pixel more", () => {
  const scaled = {
    ...window,
    viewport: rect(0, 0, 1441.6, 800),
    scroll: { width: 1442, height: 800 },
    panes: [rect(0, 0, 232, 800), rect(232, 0, 1209.6, 800)],
  };
  expect(() => assertSmokeGeometry(scaled)).not.toThrow();
  expect(() => assertSmokeGeometry({ ...scaled, scroll: { width: 1443, height: 800 } })).toThrow(
    /Page scroll width/,
  );
});

it("accepts float32 noise in fractional-scale edges, and still rejects a quarter pixel", () => {
  expect(() =>
    assertSmokeGeometry({
      ...sweepVisible,
      viewport: rect(0, 0, 901.5999755859375, 800),
      panel: rect(232, 44, 669.6000366210938, 756),
      elements: [rect(256, 161.7, 606.4, 52), rect(256, 189.7, 507.625, 24)],
    }),
  ).not.toThrow();
  expect(() =>
    assertSmokeGeometry({ ...settings, dialog: rect(23.99993896484375, 120, 692, 560) }),
  ).not.toThrow();
  for (const panel of [
    rect(380.25, 88, 360, 712),
    rect(380, 88.25, 360, 712),
    rect(-0.25, 88, 740, 712),
    rect(380, -0.25, 360, 800),
  ]) {
    expect(() => assertSmokeGeometry({ ...sweepVisible, panel })).toThrow(
      "Sweep panel outside viewport",
    );
  }
});

it("fails a header out of line with the top row, its pane or the shared rule", () => {
  const moved = (index: number, change: Partial<SmokeRect>, rule?: number) =>
    headers.headers.map((header, at) =>
      at === index ? { rect: { ...header.rect, ...change }, rule: rule ?? header.rule } : header,
    );
  for (const [changed, message] of [
    [moved(1, { y: 4 }), "Header top: 4 != 0"],
    [moved(1, { height: 43 }), "Header height"],
    [moved(1, { width: 345 }), "Header width"],
    [moved(0, { x: 15 }), "Header left"],
    [moved(1, {}, 2), "Header rule"],
    [
      headers.headers.map((header) => ({ ...header, rule: 0 })),
      "Header probe found no bottom rule",
    ],
  ] as const)
    expect(() => assertSmokeGeometry({ ...headers, headers: changed })).toThrow(message);
  expect(() =>
    assertSmokeGeometry({
      ...headers,
      panes: headers.panes.map((pane) => ({ ...pane, y: 75 })),
      headers: headers.headers.map((header) => ({ ...header, rect: { ...header.rect, y: 75 } })),
    }),
  ).toThrow("Pane top");
});

it.each([
  [1, 1, true],
  [1.25, 0.8, true],
  [1.5, 0.666667, true],
  [1.75, 0.571429, true],
  [2, 1, true],
  [1, 0.666667, false],
  [1, 2, false],
  [1.5, 1, false],
  [1.5, 1.333333, false],
  [2, 0.5, false],
])("at %sx takes a %s px header rule as one drawn rule: %s", (scale, rule, drawn) => {
  const probe = {
    ...headers,
    scale,
    headers: headers.headers.map((header) => ({ ...header, rule: header.rule && rule })),
  };
  const check = expect(() => assertSmokeGeometry(probe));
  if (drawn) check.not.toThrow();
  else check.toThrow(`Header rule in device pixels at ${scale}x`);
  expect(() =>
    assertSmokeGeometry({
      ...probe,
      headers: probe.headers.map((header) => ({ ...header, rule: 0 })),
    }),
  ).toThrow("Header probe found no bottom rule");
});

it.each([0, -1, Number.NaN, "1.5"])("refuses a header probe at scale %s", (scale) => {
  expect(() => assertSmokeGeometry({ ...headers, scale })).toThrow("Header scale invalid");
});

it("checks the same header rules with fewer panes shown", () => {
  for (const count of [1, 2]) {
    const probe = {
      ...headers,
      panes: headers.panes.slice(0, count),
      headers: headers.headers.slice(0, count).map((header) => ({ ...header, rule: 1 })),
    };
    expect(() => assertSmokeGeometry(probe)).not.toThrow();
    expect(() => assertSmokeGeometry({ ...probe, headers: [] })).toThrow("Header probe");
    expect(() => assertSmokeGeometry({ ...probe, panes: [] })).toThrow("Header panes");
  }
});

it.each([
  rect(24, 120, 693, 560),
  rect(24, 120, 692, 561),
  rect(23, 120, 692, 560),
  rect(24, 23, 692, 560),
  rect(24, 217, 692, 560),
])("fails an oversized dialog or any edge below 24 px: %j", (dialog) => {
  expect(() => assertSmokeGeometry({ ...settings, dialog })).toThrow(/Settings/);
});

it("accepts the wide Settings maximum and rejects a wider dialog", () => {
  const wide = { ...settings, viewport: rect(0, 0, 1440, 800), dialog: rect(310, 120, 820, 560) };
  expect(() => assertSmokeGeometry(wide)).not.toThrow();
  expect(() => assertSmokeGeometry({ ...wide, dialog: rect(310, 120, 821, 560) })).toThrow();
});

it("accepts one top row with its controls clear of the caption buttons", () => {
  expect(() => assertSmokeGeometry(drag)).not.toThrow();
  expect(() =>
    assertSmokeGeometry({
      ...drag,
      controls: "inset",
      clear: rect(0, 0, 1440, 44),
      targets: [sidebarToggle, titleControl],
    }),
  ).not.toThrow();
});

it("fails a top-row control in a drag rectangle, under the caption buttons or off the row", () => {
  expect(() =>
    assertSmokeGeometry({ ...drag, regions: drag.regions.filter((_, index) => index !== 2) }),
  ).toThrow("Toggle sidebar at 76,8 28x28 lies in a drag rectangle");
  const under = { label: "Pin service", rect: rect(1300, 8, 28, 28) };
  expect(() =>
    assertSmokeGeometry({ ...drag, targets: [sidebarToggle, titleControl, under] }),
  ).toThrow("Top row target under the window controls: Pin service at 1300,8 28x28");
  expect(() =>
    assertSmokeGeometry({
      ...drag,
      targets: [{ ...sidebarToggle, rect: rect(76, 30, 28, 28) }, titleControl, endControl],
    }),
  ).toThrow("Top row target off the row");
  expect(() => assertSmokeGeometry({ ...drag, clear: rect(0, 0, 1440, 44) })).toThrow(
    "Caption buttons not reported",
  );
});

it("requires one sidebar toggle and no right-panel toggle outside a thread", () => {
  expect(() => assertSmokeGeometry({ ...drag, targets: [titleControl, endControl] })).toThrow(
    "one sidebar toggle",
  );
  expect(() =>
    assertSmokeGeometry({ ...drag, targets: [sidebarToggle, sidebarToggle, titleControl] }),
  ).toThrow("one sidebar toggle");
  for (const label of ["Toggle right panel", "Close detail"]) {
    expect(() =>
      assertSmokeGeometry({
        ...drag,
        targets: [sidebarToggle, titleControl, { ...endControl, label }],
      }),
    ).toThrow("no right-panel toggle outside a thread");
  }
});

it("rejects a right panel or toggle anywhere outside a thread", () => {
  expect(() => assertSmokeGeometry(window)).not.toThrow();
  expect(() => assertSmokeGeometry({ ...window, rightPanels: 1 })).toThrow(
    "Right panel outside a thread",
  );
  expect(() => assertSmokeGeometry({ ...window, panelToggles: 1 })).toThrow(
    "Panel toggle outside a thread",
  );
});

it("requires a contiguous 48 px drag span in the centre, not a sum of smaller gaps", () => {
  const crowded = (...middle: SmokeRect[]) => ({
    ...drag,
    regions: [
      ...drag.regions.filter((region) => region.rect !== titleControl.rect),
      ...middle.map((rect) => ({ appRegion: "no-drag" as const, rect })),
    ],
    targets: [sidebarToggle, ...middle.map((rect) => ({ label: "Line", rect })), endControl],
  });
  expect(() => assertSmokeGeometry(crowded(rect(232, 8, 801, 28)))).toThrow(
    "Drag area is 47 px, below 48",
  );
  expect(() =>
    assertSmokeGeometry(
      crowded(rect(232, 8, 200, 28), rect(479, 8, 200, 28), rect(726, 8, 354, 28)),
    ),
  ).toThrow(/Drag area/);
  expect(() => assertSmokeGeometry(crowded(rect(232, 8, 800, 28)))).not.toThrow();
  expect(() =>
    assertSmokeGeometry({
      ...drag,
      regions: drag.regions.filter((region) => region.rect.x !== 232),
    }),
  ).toThrow("is not a drag rectangle");
});

it("rejects an overlay target the title bar's drag rectangle still covers", () => {
  const exposed = { ...overlayDrag, regions: overlayDrag.regions.slice(0, 2) };
  expect(() => assertSmokeGeometry(exposed)).toThrow(
    "[role=dialog].settings Close settings at 684,32 24x24 lies in a drag rectangle",
  );
  expect(() => assertSmokeGeometry({ ...overlayDrag, regions: [settingsPopup, titleBar] })).toThrow(
    /lies in a drag rectangle/,
  );
  expect(() =>
    assertSmokeGeometry({
      ...exposed,
      targets: [{ label: "Close settings", rect: rect(684, 44, 24, 24) }],
    }),
  ).not.toThrow();
  expect(() =>
    assertSmokeGeometry({
      ...exposed,
      regions: [...exposed.regions, { appRegion: "no-drag", rect: rect(684, 32, 12, 24) }],
    }),
  ).toThrow(/lies in a drag rectangle/);
  expect(() => assertSmokeGeometry({ ...overlayDrag, regions: [settingsPopup] })).toThrow(
    /no drag region/,
  );
  expect(() => assertSmokeGeometry({ ...overlayDrag, targets: [] })).toThrow(/no interactive/);
});

it("rejects an overlay backdrop whose title band the drag rectangle still covers", () => {
  const backdrop = rect(0, 0, 740, 560);
  const shaded = {
    ...overlayDrag,
    regions: [titleBar, { appRegion: "no-drag" as const, rect: backdrop }, settingsPopup],
    backdrop,
  };
  expect(() => assertSmokeGeometry(shaded)).not.toThrow();
  expect(() => assertSmokeGeometry({ ...shaded, regions: [titleBar, settingsPopup] })).toThrow(
    "[role=dialog].settings backdrop at 0,0 740x560 lies in a drag rectangle",
  );
  expect(() =>
    assertSmokeGeometry({
      ...shaded,
      regions: [titleBar, settingsPopup],
      backdrop: rect(0, 44, 740, 516),
    }),
  ).not.toThrow();
  expect(() => assertSmokeGeometry({ ...shaded, backdrop: rect(0, 0, NaN, 560) })).toThrow();
});

it("rejects absent, unknown and non-finite geometry rather than passing an empty probe", () => {
  for (const value of [
    undefined,
    {},
    { rule: "unknown" },
    { ...settings, dialog: { ...settings.dialog, width: NaN } },
  ]) {
    expect(() => assertSmokeGeometry(value)).toThrow();
  }
});

it("asks Electron for a whole-pixel width when the flow measures fractionally", () => {
  expect(flowViewport(1120, 840, 840.6666870117188)).toBe(1119);
  expect(flowViewport(800, 520, 519.3333129882812)).toBe(801);
  expect(flowViewport(1120, 840, 840)).toBe(1120);
});

it("waits for a viewport two pixels wide only at a fractional scale", () => {
  const near = (inner: number, devicePixelRatio: number) =>
    new Function("innerWidth", "devicePixelRatio", `return ${viewportNear("innerWidth", 900)}`)(
      inner,
      devicePixelRatio,
    );
  expect(near(902, 1.25)).toBe(true);
  expect(near(898, 1.5)).toBe(true);
  expect(near(903, 1.25)).toBe(false);
  expect(near(901, 1)).toBe(true);
  expect(near(902, 1)).toBe(false);
  expect(near(902, 2)).toBe(false);
});
