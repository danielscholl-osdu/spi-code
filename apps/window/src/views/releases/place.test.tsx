// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Message } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { hostMessages } from "../../app/host-messages.js";
import { parseRoute, setOpenSelection } from "../../app/navigation.js";
import { RouteView } from "../../app/routes.js";
import { watchStore } from "../../store/watch.js";
import { fixtureLoader, installSpi } from "../../test-utils/harness.js";
import Today from "../today/index.js";

/** Releases and a release month, drawn as Today's Releases tab draws them. */
const Releases = () => <Today tab="releases" />;

const loadFixture = fixtureLoader(readFixture);

const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
const previous = watchStore.getState();
let harness: ReturnType<typeof installSpi>;
const listeners = new Set<(message: Message) => void>();
const send = vi.fn<(message: Message) => void>();
const snapshot = () => loadFixture("snapshot-1106.json");

beforeEach(() => {
  harness = installSpi({
    postMessage: send,
    openExternal: async () => true,
  });
  vi.spyOn(hostMessages, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  send.mockClear();
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => setOpenSelection(null));
  await act(async () => root.unmount());
  container.remove();
  watchStore.setState(previous);
  harness.restore();
  vi.mocked(hostMessages.subscribe).mockRestore();
  window.location.hash = "";
  listeners.clear();
});

it("renders November's releases reading and opens an item's service", async () => {
  const body = snapshot();
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  await act(async () => root.render(<RouteView route={{ kind: "releases" }} />));
  const reading = body.readings.find(({ anchor }) => anchor.kind === "releases")?.content;
  if (!reading) throw new Error("Missing recorded releases reading");
  const section = container.querySelector('[aria-label="Releases reading"]');
  expect(section?.querySelector("h2")?.textContent).toBe(reading.headline);
  await act(async () => container.querySelector<HTMLButtonElement>(".place-scope")?.click());
  expect(window.location.hash).toBe("#service/entitlements");
});

it("updates the reading from the snapshot and omits absent reading, groups and months", async () => {
  const body = snapshot();
  const reading = body.readings.find(({ anchor }) => anchor.kind === "releases");
  if (!reading?.content) throw new Error("Missing recorded releases reading");
  reading.content.qualifier = "One release read failed, so months could be missing.";
  body.releases.lines = [];
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  await act(async () => root.render(<Releases />));
  expect(container.querySelector(".place-qualifier")?.textContent).toBe(reading.content.qualifier);
  expect(container.querySelector(".release-months")).toBeNull();
  expect(container.querySelector('[role="status"]')).toBeNull();
  reading.content.items = [];
  reading.content.folded = null;
  delete reading.content.qualifier;
  await act(async () =>
    watchStore.setState({ snapshot: { cursor: body.cursor + 1, body: structuredClone(body) } }),
  );
  expect(container.querySelector(".place-groups")).toBeNull();
  expect(container.querySelector(".place-folded")).toBeNull();
  expect(container.querySelector(".place-qualifier")).toBeNull();
  reading.content = null;
  await act(async () =>
    watchStore.setState({ snapshot: { cursor: body.cursor + 2, body: structuredClone(body) } }),
  );
  expect(container.querySelector('[aria-label="Releases reading"]')).toBeNull();
});

it("renders November's month as a place: its reading first, then its figures and document", async () => {
  const body = snapshot();
  const [line] = body.releases.lines;
  const reading = body.readings.find(
    ({ anchor }) => anchor.kind === "release-month" && anchor.month === line?.month,
  )?.content;
  if (!line || !reading) throw new Error("Missing recorded November month reading");
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  await act(async () => root.render(<RouteView route={{ kind: "release", month: line.month }} />));
  const page = container.querySelector(`[data-rel-detail="${line.id}"]`);
  expect(page?.querySelector(".release-month-head h2")?.textContent).toBe("SPI 2026.11");
  const place = page?.querySelector(".place-in-tab");
  const section = place?.querySelector('[aria-label="SPI 2026.11 reading"]');
  expect(section?.querySelector(".place-headline")?.textContent).toBe(line.headline);
  expect([...(section?.querySelectorAll(".place-tile") ?? [])].map((t) => t.textContent)).toEqual([
    "NotesNo notes yetIn progress, closes Nov 30",
    "Services released?/13services released from SPI forks",
    "Actions?actions not reviewed yet",
  ]);
  for (const absent of [".place-groups", ".place-folded", ".place-qualifier"])
    expect(section?.querySelector(absent), absent).toBeNull();
  const figures = page?.querySelector('[aria-label="Figures"]');
  expect(figures && section?.compareDocumentPosition(figures)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  expect([...(figures?.querySelectorAll(".pane-fact") ?? [])].map((f) => f.textContent)).toEqual(
    line.stats.map(({ short, figure, label }) => `${short}${figure}${label}`),
  );
  expect(page?.querySelector('[role="status"]')?.textContent).toBe("Reading release document…");
  for (const empty of page?.querySelectorAll("h1, h2, h3, h4, ul, dl") ?? [])
    expect(empty.textContent?.trim(), empty.outerHTML).not.toBe("");

  const unread = body.readings.find(({ anchor }) => anchor.kind === "release-month");
  if (unread) unread.content = null;
  await act(async () =>
    watchStore.setState({ snapshot: { cursor: body.cursor + 1, body: structuredClone(body) } }),
  );
  expect(container.querySelector('[aria-label="SPI 2026.11 reading"]')).toBeNull();
  expect(container.querySelectorAll('[aria-label="Figures"] .pane-fact')).toHaveLength(
    line.stats.length,
  );
});

it("opens a release month whole inside the Releases tab, and its way back returns to the month's row", async () => {
  const body = snapshot();
  const [line] = body.releases.lines;
  if (!line) throw new Error("Missing recorded November month");
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  const routed = () =>
    root.render(<RouteView route={parseRoute(window.location.hash) ?? { kind: "today" }} />);
  window.location.hash = `#release/${line.month}`;
  await act(async () => routed());
  expect(
    container.querySelector('[data-today-tab="releases"]')?.getAttribute("aria-selected"),
  ).toBe("true");
  expect(
    container.querySelector(`[role="tabpanel"] [data-rel-detail="${line.id}"]`),
  ).not.toBeNull();
  await act(async () => container.querySelector<HTMLButtonElement>(".release-back")?.click());
  expect(window.location.hash).toBe("#today/releases");
  await act(async () => routed());
  expect(container.querySelector("[data-rel-detail]")).toBeNull();
  expect(document.activeElement).toBe(
    container.querySelector(`[data-rel="${line.id}"] .release-name`),
  );
});
