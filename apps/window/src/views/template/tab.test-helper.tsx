// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, vi } from "vitest";
import { setOpenSelection } from "../../app/navigation.js";
import { createSelectionStore } from "../../panels/selection.js";
import { createWatchStore } from "../../store/watch.js";
import { fixtureLoader, installSpi } from "../../test-utils/harness.js";
import Today from "../today/index.js";
import { ANCHOR, type StateName, withState } from "./states.test-helper.js";

/** The Template tab on the 6 Nov sweep, drawn at the five states' own wall clock. */
export function templateTab(readFixture: Parameters<typeof fixtureLoader>[0]) {
  const loadFixture = fixtureLoader(readFixture);
  let harness: ReturnType<typeof installSpi>;
  let root: Root;
  let container = document.createElement("div");
  const sweep = () => structuredClone(loadFixture("snapshot-1106.json"));
  async function mount(body: ViewSnapshot) {
    const store = createWatchStore(vi.fn(), createSelectionStore({ postMessage: vi.fn() }));
    store.setState({ snapshot: { cursor: body.cursor, body } });
    await act(async () => root.render(<Today store={store} tab="template" />));
  }
  const all = <T extends Element = HTMLElement>(
    selector: string,
    scope: ParentNode = container,
  ) => [...scope.querySelectorAll<T>(selector)];
  const tab = {
    get container() {
      return container;
    },
    sweep,
    mount,
    inState: (name: StateName, change?: Parameters<typeof withState>[2]) =>
      mount(withState(sweep(), name, change)),
    all,
    text: (selector: string, scope: ParentNode = container) =>
      all(selector, scope).map(({ textContent }) => textContent),
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: ANCHOR });
    setOpenSelection(null);
    harness = installSpi({ openExternal: async () => true });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => setOpenSelection(null));
    await act(async () => root.unmount());
    container.remove();
    harness.restore();
    vi.useRealTimers();
  });
  return tab;
}
