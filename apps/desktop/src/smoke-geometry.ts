// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";

export interface SmokeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SmokeGeometry =
  | {
      rule: "window";
      viewport: SmokeRect;
      scroll: { width: number; height: number };
      panes: SmokeRect[];
      rightPanels: number;
      panelToggles: number;
    }
  | {
      rule: "headers";
      panes: SmokeRect[];
      headers: { rect: SmokeRect; rule: number }[];
      /** Device pixels per CSS pixel; 1 when the probe did not say. */
      scale?: number;
    }
  | { rule: "settings"; viewport: SmokeRect; dialog: SmokeRect }
  | { rule: "sweep-visible"; viewport: SmokeRect; panel: SmokeRect; elements: SmokeRect[] }
  | {
      rule: "sweep-reads";
      width: number;
      picker: string | null;
      /** The Sources card, with each interval's label and its sources. */
      card: SmokeRect;
      rows: { cadence: SmokeRect; sources: SmokeRect[] }[];
      /** Device pixels per CSS pixel; 1 when the probe did not say. */
      scale?: number;
    }
  | {
      rule: "failed-reads";
      section: SmokeRect;
      panel: SmokeRect;
      rows: { source: string; outcome: string }[];
    }
  | {
      rule: "drag";
      services: number;
      controls: "inset" | "overlay" | "none";
      /** The top row less the native window controls: Windows' titlebar area, else the whole row. */
      clear: SmokeRect;
      viewport: SmokeRect;
      centre: SmokeRect;
      regions: SmokeAppRegion[];
      targets: { label: string; rect: SmokeRect }[];
    }
  | {
      rule: "pin-end";
      /** The end of the centre's part of the top row, inside its padding. */
      end: number;
      /** The right edge of the row clear of Windows' caption buttons. */
      clear: number;
      title: SmokeRect;
      pin: SmokeRect | null;
      toggle: SmokeRect | null;
    }
  | {
      rule: "overlay-drag";
      overlay: string;
      viewport: SmokeRect;
      regions: SmokeAppRegion[];
      targets: { label: string; rect: SmokeRect }[];
      backdrop?: SmokeRect;
    };

export interface SmokeAppRegion {
  appRegion: "drag" | "no-drag";
  rect: SmokeRect;
}

function record(value: unknown): asserts value is Record<string, unknown> {
  assert(value !== null && typeof value === "object", "Missing geometry");
}

function rect(value: unknown): asserts value is SmokeRect {
  record(value);
  for (const key of ["x", "y", "width", "height"]) {
    assert(typeof value[key] === "number" && Number.isFinite(value[key]), `Invalid rect ${key}`);
  }
  assert(Number(value.width) > 0 && Number(value.height) > 0, "Empty geometry rect");
}

function aligned(actual: number, expected: number, message: string): void {
  assert(Math.abs(actual - expected) < 0.02, `${message}: ${actual} != ${expected}`);
}

function contains(panel: SmokeRect, item: SmokeRect): boolean {
  return (
    item.x >= panel.x - 0.02 &&
    item.y >= panel.y - 0.02 &&
    item.x + item.width <= panel.x + panel.width + 0.02 &&
    item.y + item.height <= panel.y + panel.height + 0.02
  );
}

function windowEdges(viewport: unknown, scroll: unknown, panes: SmokeRect[]): void {
  rect(viewport);
  record(scroll);
  for (const key of ["width", "height"] as const) {
    assert(
      typeof scroll[key] === "number" && Number.isFinite(scroll[key]),
      `Invalid page scroll ${key}`,
    );
    // scrollWidth and scrollHeight are whole pixels; the viewport is 1441.6 px at 125%.
    assert(
      Math.abs(scroll[key] - viewport[key]) < 1,
      `Page scroll ${key}: ${scroll[key]} != ${viewport[key]}`,
    );
  }
  aligned(viewport.x, 0, "Viewport left");
  aligned(viewport.y, 0, "Viewport top");
  assert(panes.length > 0, "Window panes missing");
  for (const pane of panes) {
    rect(pane);
    assert(
      pane.x >= 0 &&
        pane.y >= 0 &&
        pane.x + pane.width <= viewport.width + 0.02 &&
        pane.y + pane.height <= viewport.height + 0.02,
      "Pane outside window",
    );
  }
  aligned(Math.min(...panes.map((pane) => pane.x)), 0, "Pane row left");
  aligned(Math.max(...panes.map((pane) => pane.x + pane.width)), viewport.width, "Pane row right");
  aligned(
    Math.max(...panes.map((pane) => pane.y + pane.height)),
    viewport.height,
    "Pane row bottom",
  );
}

/** The widest stretch of the region's row that no target covers. */
export function dragGap(region: SmokeRect, targets: readonly SmokeRect[]): SmokeRect {
  let edge = region.x;
  let gap = { x: region.x, width: 0 };
  for (const target of targets
    .filter((target) => target.y < region.y + region.height && target.y + target.height > region.y)
    .sort((a, b) => a.x - b.x)) {
    const start = Math.max(region.x, Math.min(region.x + region.width, target.x));
    if (start - edge > gap.width) gap = { x: edge, width: start - edge };
    edge = Math.max(edge, Math.min(region.x + region.width, target.x + target.width));
  }
  if (region.x + region.width - edge > gap.width)
    gap = { x: edge, width: region.x + region.width - edge };
  return { ...gap, y: region.y, height: region.height };
}

/**
 * Electron builds the window's drag shape by walking app regions in order, adding each drag
 * rect and subtracting each no-drag rect, with no regard for what paints on top. A target is
 * dragged when any part of it is left in that shape.
 */
export function inDragShape(regions: readonly SmokeAppRegion[], target: SmokeRect): boolean {
  const cuts = (start: number, size: number, edges: number[]) =>
    [...new Set([start, start + size, ...edges.filter((e) => e > start && e < start + size)])].sort(
      (a, b) => a - b,
    );
  const xs = cuts(
    target.x,
    target.width,
    regions.flatMap(({ rect }) => [rect.x, rect.x + rect.width]),
  );
  const ys = cuts(
    target.y,
    target.height,
    regions.flatMap(({ rect }) => [rect.y, rect.y + rect.height]),
  );
  const mids = (cuts: number[]) =>
    cuts.slice(1).map((cut, index) => (cut + (cuts[index] ?? cut)) / 2);
  for (const x of mids(xs))
    for (const y of mids(ys)) {
      let drag = false;
      for (const { appRegion, rect } of regions)
        if (x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height)
          drag = appRegion === "drag";
      if (drag) return true;
    }
  return false;
}

/** The eleven areas and Release lines. */
const SWEEP_SOURCE_COUNT = 12;

export function assertSmokeGeometry(
  value: unknown,
  viewportWidth?: number,
): asserts value is SmokeGeometry {
  record(value);
  switch (value.rule) {
    case "sweep-visible": {
      rect(value.viewport);
      rect(value.panel);
      assert(contains(value.viewport, value.panel), "Sweep panel outside viewport");
      assert(Array.isArray(value.elements) && value.elements.length >= 2, "Sweep elements missing");
      for (const element of value.elements) {
        rect(element);
        assert(
          contains(value.panel, element),
          `Sweep element outside panel: ${JSON.stringify(value)}`,
        );
      }
      break;
    }
    case "sweep-reads": {
      assert(
        typeof value.width === "number" && Number.isFinite(value.width),
        "Sweep width missing",
      );
      rect(value.card);
      assert(Array.isArray(value.rows) && value.rows.length > 0, "Sweep source rows missing");
      const narrow = (viewportWidth ?? value.width) === 740;
      if (narrow) assert.equal(value.picker, "Sweep", "Sweep picker must read Sweep");
      assert(
        value.card.x >= -0.02 && value.card.x + value.card.width <= value.width + 0.02,
        `Sweep sources wider than the window: ${JSON.stringify(value.card)}`,
      );
      let sources = 0;
      for (const row of value.rows) {
        record(row);
        rect(row.cadence);
        assert(Array.isArray(row.sources) && row.sources.length > 0, "Sweep row has no sources");
        for (const item of [row.cadence, ...row.sources]) {
          rect(item);
          assert(contains(value.card, item), `Sweep source clipped: ${JSON.stringify(item)}`);
        }
        sources += row.sources.length;
      }
      assert.equal(sources, SWEEP_SOURCE_COUNT, "Sweep sources missing");
      // innerWidth is whole CSS pixels of a window sized in whole device pixels: 741 for 740 at 150%, 902 for 900 at 125%.
      const scale = value.scale ?? 1;
      assert(
        typeof scale === "number" && Number.isFinite(scale) && scale > 0,
        "Sweep scale invalid",
      );
      if (viewportWidth !== undefined)
        assert(
          Math.abs(value.width - viewportWidth) <= (scale % 1 ? 2 : 1),
          `Sweep measured width differs from shot: ${value.width} for ${viewportWidth} at ${scale}x`,
        );
      break;
    }
    case "failed-reads": {
      rect(value.section);
      rect(value.panel);
      const evidence = JSON.stringify(value);
      assert(
        value.section.y >= value.panel.y - 0.02 &&
          value.section.y + value.section.height <= value.panel.y + value.panel.height + 0.02,
        `Failed reads outside panel: ${evidence}`,
      );
      assert.deepEqual(
        value.rows,
        [{ source: "GitHub issues and PRs", outcome: "access denied · legal" }],
        `Failed-read wording: ${evidence}`,
      );
      break;
    }
    case "window": {
      assert.equal(value.rightPanels, 0, "Right panel outside a thread");
      assert.equal(value.panelToggles, 0, "Panel toggle outside a thread");
      assert(Array.isArray(value.panes), "Window panes missing");
      for (const pane of value.panes) rect(pane);
      windowEdges(value.viewport, value.scroll, value.panes);
      break;
    }
    case "headers": {
      assert(
        Array.isArray(value.headers) && value.headers.length > 0,
        "Header probe requires visible pane headers",
      );
      assert(
        Array.isArray(value.panes) && value.panes.length === value.headers.length,
        "Header panes missing",
      );
      const scale = value.scale ?? 1;
      assert(
        typeof scale === "number" && Number.isFinite(scale) && scale > 0,
        "Header scale invalid",
      );
      let rules = 0;
      for (const [index, header] of value.headers.entries()) {
        record(header);
        rect(header.rect);
        const pane = value.panes[index];
        rect(pane);
        assert(typeof header.rule === "number", "Header rule missing");
        aligned(pane.y, 0, "Pane top");
        aligned(header.rect.y, 0, "Header top");
        aligned(header.rect.height, 44, "Header height");
        aligned(header.rect.x, pane.x, "Header left");
        aligned(header.rect.width, pane.width, "Header width");
        if (header.rule > 0) {
          // A border is drawn in whole device pixels, at least one: 1 px is 0.667 px at 150%.
          aligned(
            header.rule * scale,
            Math.max(1, Math.floor(scale)),
            `Header rule in device pixels at ${scale}x`,
          );
          rules++;
        }
      }
      assert(rules > 0, "Header probe found no bottom rule");
      break;
    }
    case "settings": {
      rect(value.viewport);
      rect(value.dialog);
      const { viewport, dialog } = value;
      assert(dialog.width <= 860.02 && dialog.height <= 600.02, "Settings exceeds 860 x 600");
      for (const margin of [
        dialog.x - viewport.x,
        dialog.y - viewport.y,
        viewport.x + viewport.width - dialog.x - dialog.width,
        viewport.y + viewport.height - dialog.y - dialog.height,
      ])
        assert(margin >= 23.98, `Settings edge margin is ${margin} px, below 24`);
      break;
    }
    case "drag": {
      assert(Number.isInteger(value.services), "Drag probe services missing");
      assert(
        value.controls === "inset" || value.controls === "overlay" || value.controls === "none",
        "Window controls missing",
      );
      rect(value.clear);
      rect(value.viewport);
      rect(value.centre);
      aligned(value.clear.y, 0, "Top row top");
      aligned(value.clear.height, 44, "Top row height");
      if (value.controls === "overlay")
        assert(
          value.clear.x + value.clear.width <= value.viewport.width - 40,
          `Caption buttons not reported: ${JSON.stringify(value.clear)}`,
        );
      assert(Array.isArray(value.regions), "App regions missing");
      for (const region of value.regions) {
        record(region);
        rect(region.rect);
      }
      assert(Array.isArray(value.targets), "Drag targets missing");
      const labels: string[] = [];
      for (const target of value.targets) {
        record(target);
        rect(target.rect);
        const { x, y, width, height } = target.rect;
        const at = `${String(target.label)} at ${x},${y} ${width}x${height}`;
        assert(y >= -0.02 && y + height <= 44.02, `Top row target off the row: ${at}`);
        assert(
          x >= value.clear.x - 0.02 && x + width <= value.clear.x + value.clear.width + 0.02,
          `Top row target under the window controls: ${at}`,
        );
        assert(!inDragShape(value.regions, target.rect), `${at} lies in a drag rectangle`);
        labels.push(String(target.label));
      }
      assert.equal(
        labels.filter((label) => /^(?:Toggle sidebar$|Show sidebar · )/u.test(label)).length,
        1,
        "Top row needs one sidebar toggle",
      );
      assert.equal(
        labels.filter((label) =>
          /^(?:(?:Show|Hide) thread card(?: · .+)?$|Side panel: )/u.test(label),
        ).length,
        0,
        "Top row must have no right-panel toggle outside a thread",
      );
      const left = Math.max(value.centre.x, value.clear.x);
      const right = Math.min(
        value.centre.x + value.centre.width,
        value.clear.x + value.clear.width,
      );
      const gap = dragGap(
        { x: left, y: 0, width: right - left, height: 44 },
        value.targets.map((target) => target.rect),
      );
      assert(gap.width >= 48, `Drag area is ${gap.width} px, below 48`);
      assert(
        inDragShape(value.regions, {
          x: gap.x + gap.width / 2 - 0.5,
          y: 21.5,
          width: 1,
          height: 1,
        }),
        `Drag area at ${gap.x} is not a drag rectangle`,
      );
      break;
    }
    case "pin-end": {
      assert(typeof value.end === "number" && typeof value.clear === "number", "Row end missing");
      rect(value.title);
      assert(value.pin !== null && value.pin !== undefined, "Top-row pin control is not drawn");
      rect(value.pin);
      const { x, y, width, height } = value.pin;
      assert(y >= -0.02 && y + height <= 44.02, `Top-row pin control off the row at y ${y}`);
      assert(x + width <= value.clear + 0.02, "Top-row pin control under the window controls");
      assert(
        x >= value.title.x + value.title.width - 0.02,
        "Top-row pin control overlaps the title",
      );
      const after: [string, SmokeRect][] = [];
      for (const [name, item] of [["right-panel toggle", value.toggle]] as const) {
        if (item === null || item === undefined) continue;
        const drawn = item as Partial<SmokeRect>;
        assert(Number(drawn.width) > 0 && Number(drawn.height) > 0, `Top-row ${name} is not drawn`);
        rect(item);
        assert(item.y >= -0.02 && item.y + item.height <= 44.02, `Top-row ${name} off the row`);
        assert(
          item.x + item.width <= value.clear + 0.02,
          `Top-row ${name} under the window controls`,
        );
        after.push([name, item]);
      }
      const expected = after.reduce((edge, [, item]) => edge - item.width - 6, value.end);
      assert(
        Math.abs(x + width - expected) <= 1,
        `Top-row pin control ends at ${x + width}, not ${expected}`,
      );
      let edge = x + width;
      let before = "pin control";
      for (const [name, item] of after) {
        assert(
          Math.abs(item.x - 6 - edge) <= 1,
          `Top-row ${before} is not 6 px before the ${name}`,
        );
        edge = item.x + item.width;
        before = name;
      }
      break;
    }
    case "overlay-drag": {
      assert(typeof value.overlay === "string" && value.overlay, "Overlay name missing");
      rect(value.viewport);
      assert(Array.isArray(value.regions), "App regions missing");
      for (const region of value.regions) {
        record(region);
        assert(
          region.appRegion === "drag" || region.appRegion === "no-drag",
          `Invalid app region ${String(region.appRegion)}`,
        );
        rect(region.rect);
      }
      assert(
        value.regions.some((region) => region.appRegion === "drag"),
        "Overlay drag probe found no drag region",
      );
      assert(
        Array.isArray(value.targets) && value.targets.length > 0,
        `${value.overlay} has no interactive targets`,
      );
      const dragged: string[] = [];
      for (const target of value.targets) {
        record(target);
        rect(target.rect);
        const { x, y, width, height } = target.rect;
        if (inDragShape(value.regions, target.rect))
          dragged.push(`${String(target.label)} at ${x},${y} ${width}x${height}`);
      }
      if (value.backdrop !== undefined) {
        rect(value.backdrop);
        const { x, y, width, height } = value.backdrop;
        if (inDragShape(value.regions, value.backdrop))
          dragged.push(`backdrop at ${x},${y} ${width}x${height}`);
      }
      assert(
        dragged.length === 0,
        `${value.overlay} ${dragged.join("; ")} ${dragged.length === 1 ? "lies" : "lie"} in a drag rectangle`,
      );
      break;
    }
    default:
      assert.fail(`Unknown geometry rule: ${value.rule}`);
  }
}

/** Electron sizes windows in whole pixels, and at a fractional ratio a box can measure fractionally. */
export function flowViewport(viewport: number, expected: number, flowWidth: number) {
  return Math.round(viewport + expected - flowWidth);
}

/** A wait for the viewport to reach a size; at a fractional ratio a 900 px window reads up to 902. */
export function viewportNear(axis: "innerWidth" | "innerHeight", size: number): string {
  return `Math.abs(${axis} - ${size}) <= (devicePixelRatio % 1 ? 2 : 1)`;
}

/**
 * Whether a box sized by the window is at its target, or past it by less than one window step: a
 * whole-pixel window moves it ceil(scale) device pixels at a time, 1.6 CSS px at 125%.
 */
export function widthNotUnder(width: number, target: number, scale: number): boolean {
  return width >= target && width < target + Math.ceil(scale) / scale;
}
