// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { widthBudget } from "./width-budget.js";

const allOpen = { sidebar: true, rightPanel: true } as const;

describe("width budget", () => {
  it.each([
    [1600, 968, "inline", 400, "inline"],
    [1112, 480, "inline", 400, "inline"],
    [1111, 480, "inline", 399, "inline"],
    [992, 480, "inline", 280, "inline"],
    [991, 759, "inline", 400, "sheet"],
    [752, 520, "inline", 400, "sheet"],
    [751, 751, "off-canvas", 400, "sheet"],
    [740, 740, "off-canvas", 400, "sheet"],
  ] as const)(
    "fits the sidebar and Detail at %i px",
    (windowWidth, centre, sidebar, detail, presentation) => {
      expect(widthBudget({ context: "thread", windowWidth, open: allOpen })).toEqual({
        centre: { width: centre },
        sidebar: { width: 232, presentation: sidebar },
        rightPanel: { width: detail, presentation },
      });
    },
  );

  it("leaves a widened panel's conversation its least width, and folds as a preferred one does", () => {
    const wide = (windowWidth: number) =>
      widthBudget({ context: "thread", windowWidth, open: allOpen, wide: true });
    expect(wide(1600).centre.width).toBe(480);
    expect(wide(1600).rightPanel).toEqual({ width: 888, presentation: "inline" });
    expect(wide(991).rightPanel).toEqual({ width: 400, presentation: "sheet" });
  });

  it.each([1472, 1392, 992, 1112, 1072, 752])(
    "moves the %i px threshold by the sidebar's preferred-width increase",
    (threshold) => {
      for (const offset of [-1, 0, 1]) {
        const original = widthBudget({
          context: "thread",
          windowWidth: threshold + offset,
          open: allOpen,
        });
        const wider = widthBudget({
          context: "thread",
          windowWidth: threshold + offset + 64,
          preferred: { sidebar: 296 },
          open: allOpen,
        });
        const offCanvas = original.sidebar.presentation === "off-canvas";
        expect(wider).toEqual({
          ...original,
          sidebar: { ...original.sidebar, width: 296 },
          centre: { ...original.centre, width: original.centre.width + (offCanvas ? 64 : 0) },
        });
      }
    },
  );

  it("moves the first narrowing threshold by a wider preferred Detail width", () => {
    for (const offset of [-1, 0, 1]) {
      const budget = widthBudget({
        context: "thread",
        windowWidth: 1136 + offset,
        preferred: { rightPanel: 424 },
        open: allOpen,
      });
      expect(budget.rightPanel).toEqual({
        width: 424 + Math.min(offset, 0),
        presentation: "inline",
      });
      expect(budget.centre.width).toBe(480 + Math.max(offset, 0));
    }
  });

  it("restores preferred inline widths after Detail folds, without changing preferences", () => {
    const preferred = Object.freeze({ sidebar: 232, rightPanel: 424 });
    const atMinimum = widthBudget({
      context: "thread",
      windowWidth: 992,
      preferred,
      open: allOpen,
    });
    expect(atMinimum.rightPanel).toEqual({ width: 280, presentation: "inline" });
    const folded = widthBudget({ context: "thread", windowWidth: 991, preferred, open: allOpen });
    expect(folded.rightPanel).toEqual({ width: 424, presentation: "sheet" });
    const expanded = widthBudget({
      context: "thread",
      windowWidth: 1600,
      preferred,
      open: allOpen,
    });
    expect(expanded.rightPanel.width).toBe(424);
  });

  it("caps a Detail sheet at the window width less 48, not the saved preference", () => {
    const preferred = Object.freeze({ rightPanel: 900 });
    expect(
      widthBudget({ context: "thread", windowWidth: 740, preferred, open: allOpen }).rightPanel,
    ).toEqual({
      width: 692,
      presentation: "sheet",
    });
    expect(
      widthBudget({ context: "thread", windowWidth: 2200, preferred, open: allOpen }).rightPanel,
    ).toEqual({
      width: 900,
      presentation: "inline",
    });
  });

  it.each([
    [false, false, "closed", "closed"],
    [false, true, "closed", "sheet"],
    [true, false, "off-canvas", "closed"],
    [true, true, "off-canvas", "sheet"],
  ] as const)(
    "omits closed panes (sidebar=%s, Detail=%s)",
    (sidebar, rightPanel, sidebarPresentation, rightPresentation) => {
      expect(
        widthBudget({ context: "thread", windowWidth: 740, open: { sidebar, rightPanel } }),
      ).toEqual({
        centre: { width: 740 },
        sidebar: { width: sidebar ? 232 : 0, presentation: sidebarPresentation },
        rightPanel: { width: rightPanel ? 400 : 0, presentation: rightPresentation },
      });
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 739])(
    "rejects invalid window width %s",
    (windowWidth) => {
      expect(() => widthBudget({ context: "thread", windowWidth, open: allOpen })).toThrow(
        RangeError,
      );
    },
  );

  it.each([{ sidebar: 199 }, { sidebar: 321 }, { rightPanel: 279 }, { rightPanel: Number.NaN }])(
    "rejects invalid preferred widths %j",
    (preferred) => {
      expect(() =>
        widthBudget({ context: "thread", windowWidth: 1600, preferred, open: allOpen }),
      ).toThrow(RangeError);
    },
  );
});

it.each([1600, 1440, 1280, 1100, 980, 900, 752, 740])(
  "reserves no panel outside a thread at %i px",
  (windowWidth) => {
    const budget = widthBudget({ windowWidth, open: allOpen });
    expect(budget).toEqual(
      widthBudget({ windowWidth, context: "thread", open: { ...allOpen, rightPanel: false } }),
    );
    expect(budget.rightPanel).toEqual({ width: 0, presentation: "closed" });
    expect(budget.centre.width).toBeGreaterThanOrEqual(520);
  },
);
