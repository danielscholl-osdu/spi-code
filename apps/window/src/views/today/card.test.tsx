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
  expect(css).toMatch(
    /\.row-card:is\(:hover, :focus-within, \[data-pinned\]\) \.row-card-body \{\s*display: grid;/,
  );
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
