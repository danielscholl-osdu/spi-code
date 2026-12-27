// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { stubActEnvironment } from "../../test-utils/harness.js";
import { useTabStrip } from "./useTabStrip.js";

const TABS = ["overview", "forks", "template", "stack", "releases", "security"];
const WIDTH = 100;

function Strip({ active }: { active: string }) {
  const bar = useTabStrip<HTMLDivElement>(active);
  return (
    <div ref={bar} role="tablist">
      {TABS.map((id) => (
        <button key={id} type="button" role="tab" data-tab={id} aria-selected={id === active}>
          {id}
        </button>
      ))}
    </div>
  );
}

let restoreAct: () => void;
beforeAll(() => {
  restoreAct = stubActEnvironment();
});
afterAll(() => restoreAct());

it("reveals the tab navigation selects in a narrow row, even while another tab holds focus", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const rect = (left: number, width: number) => ({ left, right: left + width }) as DOMRect;
  try {
    await act(async () => root.render(<Strip active="overview" />));
    const strip = container.querySelector<HTMLElement>('[role="tablist"]');
    if (!strip) throw new Error("No tab strip");
    strip.getBoundingClientRect = () => rect(0, 2 * WIDTH);
    for (const [index, tab] of [...strip.querySelectorAll<HTMLElement>("[role=tab]")].entries())
      tab.getBoundingClientRect = () => rect(index * WIDTH - strip.scrollLeft, WIDTH);
    strip.querySelector<HTMLElement>('[data-tab="overview"]')?.focus();
    await act(async () => root.render(<Strip active="security" />));
    const security = strip.querySelector('[data-tab="security"]')?.getBoundingClientRect();
    expect(security?.left).toBeGreaterThanOrEqual(0);
    expect(security?.right).toBeLessThanOrEqual(2 * WIDTH);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("fades the edge when the tabs' contents outgrow a row of the same width, and leaves its scroll alone", async () => {
  const seen = new Map<Element, () => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(readonly changed: (entries: { target: Element }[]) => void) {}
      observe(target: Element) {
        seen.set(target, () => this.changed([{ target }]));
      }
      disconnect() {}
    },
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Strip active="overview" />));
    const strip = container.querySelector<HTMLElement>('[role="tablist"]');
    if (!strip) throw new Error("No tab strip");
    let contents = 2 * WIDTH;
    Object.defineProperties(strip, {
      clientWidth: { get: () => 2 * WIDTH },
      scrollWidth: { get: () => contents },
    });
    seen.get(strip)?.();
    expect(strip.hasAttribute("data-more-after")).toBe(false);
    contents = 4 * WIDTH;
    strip.scrollLeft = WIDTH;
    strip.getBoundingClientRect = () => ({ left: 0, right: 2 * WIDTH }) as DOMRect;
    const [overview, forks] = strip.children;
    if (!overview || !forks) throw new Error("No tabs");
    overview.getBoundingClientRect = () => ({ left: -WIDTH, right: 0 }) as DOMRect;
    seen.get(forks)?.();
    expect(strip.hasAttribute("data-more-after")).toBe(true);
    expect(strip.scrollLeft).toBe(WIDTH);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
