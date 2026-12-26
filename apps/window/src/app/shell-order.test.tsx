// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, installSpi } from "../test-utils/harness.js";
import { Shell } from "./Shell.js";

const loadFixture = fixtureLoader((path) => readFileSync(path, "utf8"));

it("opens a tray destination the preload held from before the renderer subscribed", async () => {
  const previousWatch = watchStore.getState();
  const body = loadFixture("snapshot-1106.json");
  watchStore.setState({ snapshot: { cursor: body.cursor, body }, setup: null });
  const harness = installSpi({
    onNavigate: (listener) => {
      listener({ to: "evidence" });
      return () => {};
    },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Shell />));
    expect(container.querySelector(".evidence-page")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    watchStore.setState(previousWatch, true);
    harness.restore();
  }
});
