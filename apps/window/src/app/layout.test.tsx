// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { watchStore } from "../store/watch.js";
import { directoryPaths } from "../test-utils/directory-paths.test.js";
import { fixtureLoader, installSpi } from "../test-utils/harness.js";
import { navigate, type Registry, type Route } from "./routes.js";
import { Shell } from "./Shell.js";

const loadFixture = fixtureLoader((path) => readFileSync(path, "utf8"));

const styles = directoryPaths("apps/window/src")
  .filter((file) => file.endsWith(".css"))
  .map((file) => ({
    file,
    css: readFileSync(`apps/window/src/${file}`, "utf8"),
  }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function element(container: Element, selector: string): HTMLElement {
  const found = container.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`Missing ${selector}`);
  return found;
}

async function mount(registry?: Registry) {
  const previousWatch = watchStore.getState();
  const previousTheme = document.documentElement.dataset.theme;
  const previousHash = window.location.hash;
  const body = loadFixture("snapshot-1106.json");
  let receive: Parameters<typeof window.spi.onMessage>[0] | undefined;
  window.location.hash = "#today";
  watchStore.setState({ snapshot: { cursor: body.cursor, body }, setup: null });
  const harness = installSpi({
    onMessage: (listener) => {
      receive = listener;
      return () => {};
    },
  });
  const style = document.createElement("style");
  style.textContent = styles.map(({ css }) => css).join("\n");
  document.head.append(style);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Shell {...(registry ? { registry } : {})} />));
  return {
    container,
    receive: (message: unknown) => receive?.(message),
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
      style.remove();
      watchStore.setState(previousWatch, true);
      harness.restore();
      window.location.hash = previousHash;
      if (previousTheme === undefined) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = previousTheme;
    },
  };
}

it("does not box bare section selectors anywhere in the window styles", () => {
  for (const { file, css } of styles) {
    for (const [, selector, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/(?:^|[\s>+~,])section(?=$|[\s>+~,:])/m.test(selector ?? "")) continue;
      expect(declarations, `${file}: ${selector}`).not.toMatch(
        /(?:^|;)\s*(?:background(?:-color)?|border(?:-[\w-]+)?)\s*:/,
      );
    }
  }
});

it("lifts the 960 px content cap for Today's Forks only, while Yours and every place keep it", async () => {
  const view = await mount();
  try {
    const cap = () =>
      getComputedStyle(element(view.container, "main .today .today-frame")).maxWidth;
    expect(cap()).toBe("960px");
    await act(async () => navigate({ kind: "today", tab: "forks" }));
    expect(cap()).toBe("none");
    const frame = element(view.container, "main .today .today-frame");
    for (let parent = frame.parentElement; parent; parent = parent.parentElement) {
      if (parent.tagName === "MAIN") break;
      expect(["none", ""]).toContain(getComputedStyle(parent).maxWidth);
    }
    for (const route of [
      { kind: "environment" },
      { kind: "engineering-system" },
      { kind: "service", id: "indexer" },
    ] satisfies Route[]) {
      await act(async () => navigate(route));
      const content = route.kind === "service" ? "main .service-home" : "main .place-reading";
      expect(getComputedStyle(element(view.container, content)).maxWidth).toBe("960px");
    }
  } finally {
    await view.cleanup();
  }
});

it("shows an invalid host message in the centre", async () => {
  const view = await mount();
  try {
    await act(async () => view.receive({ invalid: true }));
    const alert = element(view.container, '.centre-body > [role="alert"]');
    expect(alert.textContent).toBe("Invalid host message");
  } finally {
    await view.cleanup();
  }
});

it("keeps Watch gate siblings below a 44 px header instead of making each a full-height page", async () => {
  const view = await mount();
  try {
    await act(async () =>
      watchStore.setState({
        setup: {
          watchReady: false,
          disabledReason: "Watch needs gh.",
          tools: [{ tool: "gh", state: "signed-out", action: "signin" }],
        },
      }),
    );
    expect(getComputedStyle(element(view.container, "main > .centre-bar")).height).toBe("44px");
    for (const selector of ['.centre-body > [role="status"]', ".centre-body > button"]) {
      const computed = getComputedStyle(element(view.container, selector));
      expect(computed.minHeight).not.toBe("100%");
      expect(computed.flexGrow).toBe("0");
    }
  } finally {
    await view.cleanup();
  }
});
