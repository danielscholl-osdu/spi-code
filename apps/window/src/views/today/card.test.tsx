// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RowCard } from "./Card.js";

const css = readFileSync("apps/window/src/views/today/card.css", "utf8");

let container: HTMLDivElement;
let root: Root;
let style: HTMLStyleElement;

beforeEach(async () => {
  style = document.createElement("style");
  style.textContent = css;
  document.head.append(style);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <>
        <RowCard
          pill
          trigger="2 forks"
          name="Sync PRs: 2 forks"
          lead="Merge the sync PR."
          groups={[
            {
              lines: [
                {
                  key: "a",
                  fork: "legal",
                  links: [{ kind: "pr", label: "PR #1", url: "https://github.com/o/legal/pull/1" }],
                },
              ],
            },
          ]}
          services={new Set(["legal"])}
        />
        <button type="button" className="elsewhere">
          Elsewhere
        </button>
      </>,
    ),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  style.remove();
});

const box = () => container.querySelector<HTMLElement>(".row-card");
const trigger = () => container.querySelector<HTMLButtonElement>(".row-card-trigger");
/** jsdom matches no :hover or :focus-within, so only the card's resting state is computed here. */
const shown = () =>
  getComputedStyle(container.querySelector(".row-card-body") as Element).display !== "none";
const down = (target: Element | null) =>
  act(async () => target?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));

it("hides its card until hover, focus or a click pins it", async () => {
  expect(shown()).toBe(false);
  await act(async () => box()?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true })));
  expect(shown()).toBe(true);
  await act(async () => box()?.dispatchEvent(new PointerEvent("pointerout", { bubbles: true })));
  expect(shown()).toBe(false);
  await act(async () => trigger()?.focus());
  expect(shown()).toBe(true);
  expect(trigger()?.getAttribute("aria-expanded")).toBe("true");
  await act(async () => container.querySelector<HTMLButtonElement>(".elsewhere")?.focus());
  expect(shown()).toBe(false);
  await act(async () => trigger()?.click());
  expect(box()?.hasAttribute("data-pinned")).toBe(true);
  expect(trigger()?.getAttribute("aria-expanded")).toBe("true");
  await act(async () => trigger()?.click());
  expect(box()?.hasAttribute("data-pinned")).toBe(false);
});

it("unpins on Escape, returning focus to its trigger", async () => {
  await act(async () => trigger()?.click());
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  });
  expect(box()?.hasAttribute("data-pinned")).toBe(false);
  expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger());
});

it("stays pinned on a press inside it and unpins on a press outside", async () => {
  await act(async () => trigger()?.click());
  await down(container.querySelector(".row-card-line a"));
  expect(box()?.hasAttribute("data-pinned")).toBe(true);
  await down(container.querySelector(".elsewhere"));
  expect(box()?.hasAttribute("data-pinned")).toBe(false);
});

it("Escape closes a focused card, though focus stays on its trigger, until focus comes back", async () => {
  await act(async () => trigger()?.focus());
  expect(shown()).toBe(true);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  });
  expect(document.activeElement).toBe(trigger());
  expect(shown()).toBe(false);
  expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => container.querySelector<HTMLButtonElement>(".elsewhere")?.focus());
  await act(async () => trigger()?.focus());
  expect(shown()).toBe(true);
});

it("one Escape closes a focused card and a hovered one, and focus stays where it was", async () => {
  const second = document.createElement("div");
  document.body.append(second);
  const other = createRoot(second);
  await act(async () =>
    other.render(
      <RowCard
        pill
        trigger="1 fork"
        name="Sync PRs: 1 fork"
        lead="Merge the sync PR."
        groups={[{ lines: [{ key: "b", fork: "storage", links: [] }] }]}
        services={new Set(["storage"])}
      />,
    ),
  );
  const hovered = second.querySelector<HTMLElement>(".row-card");
  await act(async () => trigger()?.focus());
  await act(async () => {
    hovered?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    hovered?.dispatchEvent(new PointerEvent("pointerenter"));
  });
  expect(shown()).toBe(true);
  expect(hovered?.hasAttribute("data-shown")).toBe(true);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  });
  expect(shown()).toBe(false);
  expect(hovered?.hasAttribute("data-shown")).toBe(false);
  expect(document.activeElement).toBe(trigger());
  await act(async () => other.unmount());
  second.remove();
});

it("a press on empty space outside closes a pinned card while focus stays on its trigger", async () => {
  await act(async () => trigger()?.focus());
  await act(async () => trigger()?.click());
  expect(shown()).toBe(true);
  await down(document.body);
  expect(document.activeElement).toBe(trigger());
  expect(box()?.hasAttribute("data-pinned")).toBe(false);
  expect(shown()).toBe(false);
  expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
});

it("an open card narrows to its pane and slides back inside its edge", async () => {
  const pane = container;
  pane.style.overflowX = "auto";
  pane.getBoundingClientRect = () => DOMRect.fromRect({ x: 300, y: 0, width: 600, height: 800 });
  const body = container.querySelector<HTMLElement>(".row-card-body");
  if (!body) throw new Error("The card has its body");
  body.getBoundingClientRect = () => DOMRect.fromRect({ x: 250, y: 40, width: 400, height: 100 });
  await act(async () => trigger()?.click());
  expect(body.style.maxWidth).toBe("min(600px, 584px)");
  expect(body.style.translate).toBe("58px 0");
  await act(async () => trigger()?.click());
  expect(body.style.translate).toBe("");
});

it("narrows a shown card again when the window narrows", async () => {
  const width = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
  let wide = 1200;
  Object.defineProperty(document.documentElement, "clientWidth", {
    configurable: true,
    get: () => wide,
  });
  try {
    await act(async () => trigger()?.click());
    const body = container.querySelector<HTMLElement>(".row-card-body");
    expect(body?.style.maxWidth).toBe("min(600px, 1184px)");
    wide = 500;
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(body?.style.maxWidth).toBe("min(600px, 484px)");
  } finally {
    delete (document.documentElement as { clientWidth?: number }).clientWidth;
    if (width) Object.defineProperty(Element.prototype, "clientWidth", width);
  }
});

it.each([
  ["below", 100, false, "432px"],
  ["above", 500, true, "464px"],
] as const)(
  "opens %s when that side has more room, and scrolls its lines within it",
  async (_side, top, above, room) => {
    await act(async () =>
      root.render(
        <RowCard
          pill
          trigger="14 forks"
          name="14 forks"
          above="room"
          groups={[{ lines: [{ key: "a", name: "legal", links: [] }] }]}
          services={new Set()}
        />,
      ),
    );
    const card = box();
    if (!card) throw new Error("No card drawn");
    window.innerHeight = 588;
    card.getBoundingClientRect = () => new DOMRect(0, top, 60, 20);
    await act(async () => trigger()?.click());
    expect(card.hasAttribute("data-above")).toBe(above);
    expect(card.querySelector<HTMLElement>(".row-card-scroll")?.style.maxHeight).toBe(room);
  },
);
