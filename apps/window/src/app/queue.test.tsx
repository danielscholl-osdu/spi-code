// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, installSpi } from "../test-utils/harness.js";
import { relaunch } from "./navigation.js";
import { Shell } from "./Shell.js";

const loadFixture = fixtureLoader(readFixture);

const previous = watchStore.getState();
let harness: ReturnType<typeof installSpi>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  relaunch();
  window.location.hash = "";
  harness = installSpi();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  watchStore.setState(previous);
  harness.restore();
  window.location.hash = "";
  localStorage.clear();
  relaunch();
  vi.restoreAllMocks();
});

it("keeps Today's member count after acknowledgement, until the member resolves", async () => {
  const fixture = loadFixture("snapshot-1106.json");
  const interrupt = fixture.briefing.focus[0];
  if (!interrupt) throw new Error("Recorded Interrupt missing");
  fixture.seen.since = [interrupt.id];
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  watchStore.setState({ snapshot: { cursor: fixture.cursor, body: fixture } });
  await act(async () => root.render(<Shell />));
  const pip = () => container.querySelector('[data-sidebar-row="today"] .sidebar-mark');
  const acknowledgements = () =>
    vi
      .mocked(window.spi.postMessage)
      .mock.calls.map(([message]) => message)
      .filter((message) => message.type === "view.acknowledge")
      .map((message) => message.payload);
  expect(pip()?.textContent).toBe("16+");
  expect(container.querySelectorAll('[data-sidebar-row="today"] .sidebar-mark')).toHaveLength(1);
  expect(acknowledgements()).toEqual([]);

  vi.mocked(document.hasFocus).mockReturnValue(true);
  await act(async () => window.dispatchEvent(new FocusEvent("focus")));
  expect(acknowledgements()).toEqual([]);
  await act(async () => window.dispatchEvent(new FocusEvent("blur")));
  expect(acknowledgements()).toEqual([{ cursor: fixture.cursor }]);
  expect(pip()?.textContent).toBe("16+");

  const acknowledged = {
    ...fixture,
    cursor: fixture.cursor + 1,
    seen: { cursor: fixture.cursor, at: fixture.sweptAt, since: [] },
  };
  await act(async () =>
    watchStore.setState({ snapshot: { cursor: acknowledged.cursor, body: acknowledged } }),
  );
  expect(pip()?.textContent).toBe("16+");

  const resolved = {
    ...acknowledged,
    cursor: acknowledged.cursor + 1,
    briefing: {
      ...acknowledged.briefing,
      lines: acknowledged.briefing.lines?.map((line) => ({
        ...line,
        members: line.members.filter(({ id }) => id !== interrupt.id),
      })),
      focus: acknowledged.briefing.focus.filter(({ id }) => id !== interrupt.id),
      rest: acknowledged.briefing.rest.filter(({ id }) => id !== interrupt.id),
    },
  };
  await act(async () =>
    watchStore.setState({ snapshot: { cursor: resolved.cursor, body: resolved } }),
  );
  expect(pip()?.textContent).toBe("15+");
});
