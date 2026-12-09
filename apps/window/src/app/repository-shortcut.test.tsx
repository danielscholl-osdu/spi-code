// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { selectionStore } from "../panels/selection.js";
import { PINS_STORAGE_KEY, readPins } from "../store/pins.js";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, installSpi } from "../test-utils/harness.js";
import { navigate, type Route } from "./navigation.js";
import { Shell } from "./Shell.js";

const body = fixtureLoader(readFixture)("snapshot-59d6895.json");
const previous = watchStore.getState();
let harness: ReturnType<typeof installSpi>;
let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  window.location.hash = "";
  localStorage.setItem(PINS_STORAGE_KEY, JSON.stringify(["partition"]));
  harness = installSpi();
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Shell />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  selectionStore.getState().clear();
  watchStore.setState(previous);
  harness.restore();
  window.location.hash = "";
  localStorage.removeItem(PINS_STORAGE_KEY);
  vi.restoreAllMocks();
});

const press = (key: string, init: KeyboardEventInit = { ctrlKey: true, shiftKey: true }) =>
  act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });
const go = (route: Route) => act(async () => navigate(route));
const opened = () => harness.spi.openExternal;

it.each([
  [{ kind: "service", id: "legal" }, "https://github.com/Azure/osdu-spi-legal"],
  [{ kind: "service", id: "schema", tab: "pulls" }, "https://github.com/Azure/osdu-spi-schema"],
  [{ kind: "service", id: "file", tab: "upstream" }, "https://github.com/Azure/osdu-spi-file"],
  [{ kind: "today", tab: "template" }, "https://github.com/Azure/osdu-spi"],
  [{ kind: "today", tab: "stack", range: "7-days" }, "https://github.com/Azure/osdu-spi-stack"],
  [{ kind: "engineering-system" }, "https://github.com/Azure/osdu-spi"],
  [{ kind: "environment" }, "https://github.com/Azure/osdu-spi-stack"],
] as const)("opens the Code page of %o's repository", async (route, url) => {
  await go(route);
  await press("G");
  expect(opened()).toHaveBeenCalledExactlyOnceWith(url);
});

it("does nothing on a page that is home to no repository", async () => {
  for (const route of [
    { kind: "today" },
    { kind: "today", tab: "forks" },
    { kind: "today", tab: "releases" },
    { kind: "today", tab: "security" },
    { kind: "upstream" },
    { kind: "evidence" },
    { kind: "thread", id: "t-missing" },
  ] as const) {
    await go(route);
    await press("G");
  }
  expect(opened()).not.toHaveBeenCalled();
});

it("does nothing for a repository core did not read", async () => {
  const unread = structuredClone(body);
  for (const row of unread.briefing.repositories.rows) delete row.repo;
  for (const entry of unread.services ?? []) delete entry.home;
  await act(async () => watchStore.setState({ snapshot: { cursor: unread.cursor, body: unread } }));
  for (const route of [
    { kind: "service", id: "legal" },
    { kind: "today", tab: "template" },
    { kind: "today", tab: "stack" },
  ] as const) {
    await go(route);
    await press("G");
  }
  expect(opened()).not.toHaveBeenCalled();
});

it("takes ⌘⇧G on a Mac, and leaves ⌘G, Ctrl+Shift+P and ⌘⇧S to theirs", async () => {
  await go({ kind: "service", id: "legal" });
  await press("g", { ctrlKey: true });
  expect(opened()).not.toHaveBeenCalled();
  await press("P");
  expect(readPins()).toEqual(["partition", "legal"]);
  expect(opened()).not.toHaveBeenCalled();
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh");
  await press("G");
  expect(opened()).not.toHaveBeenCalled();
  await press("g", { metaKey: true, shiftKey: true });
  expect(opened()).toHaveBeenCalledExactlyOnceWith("https://github.com/Azure/osdu-spi-legal");
});

it("does nothing while typing in a field, or while Settings or Find is open", async () => {
  await go({ kind: "service", id: "legal" });
  const field = document.createElement("input");
  container.append(field);
  field.focus();
  await press("G");
  field.remove();
  await press(",", { ctrlKey: true });
  expect(document.querySelector("[role=dialog]")).not.toBeNull();
  await press("G");
  await press("Escape", {});
  await press("k", { ctrlKey: true });
  expect(document.querySelector('[role="dialog"][aria-label="Find or ask"]')).not.toBeNull();
  await press("G");
  expect(opened()).not.toHaveBeenCalled();
});
