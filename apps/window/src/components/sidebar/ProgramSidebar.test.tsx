// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type SetupState, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import current from "../../../../../fixtures/watch/snapshot-1106.json?raw";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import type { Route } from "../../app/routes.js";
import { rolloutState } from "../../rollout/states.test-helper.js";
import { PINS_STORAGE_KEY, pin, readPins, unpin, V3_PINS_STORAGE_KEY } from "../../store/pins.js";
import { createWatchStore } from "../../store/watch.js";
import { installSpi } from "../../test-utils/harness.js";
import { watchFixtureText } from "../../test-utils/watch-fixtures.test-helper.js";
import { isRolloutPinned, rolloutOf } from "../../threads/rollout.js";
import { type ThreadSummary, threadStore } from "../../threads/store.js";
import { ProgramSidebar } from "./ProgramSidebar.js";
import { serviceMark } from "./service-mark.js";
import { SidebarProvider } from "./ui-sidebar.js";

const recorded = watchFixtureText("snapshot-59d6895.json", readFixture);
const acknowledgedText = watchFixtureText("snapshot-1106-acknowledged.json", readFixture);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  threadStore.setState({ threads: null, listed: null, started: {}, deleted: {}, draft: null });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
});

const recordedBody = ViewSnapshotSchema.parse(JSON.parse(recorded));
const currentBody = ViewSnapshotSchema.parse(JSON.parse(current));
const FIXED_LABELS = ["Today", "Rollout bb49a03", "Upstream"];
const storePins = (pins: readonly string[]) =>
  localStorage.setItem(PINS_STORAGE_KEY, JSON.stringify(pins));

async function render(
  route: Route = { kind: "today" },
  onNavigate = vi.fn(),
  body = recordedBody,
  onSettings?: () => void,
) {
  const store = createWatchStore(vi.fn());
  store.setState({ snapshot: { cursor: body.cursor, body } });
  await act(async () =>
    root.render(
      <SidebarProvider>
        <ProgramSidebar
          store={store}
          route={route}
          onNavigate={onNavigate}
          {...(onSettings ? { onSettings } : {})}
        />
      </SidebarProvider>,
    ),
  );
  return { store, onNavigate };
}

const rows = (label: string) =>
  [...container.querySelectorAll(`ul[aria-label="${label}"] [data-sidebar-row]`)].map(
    (button) => button.querySelector(".sidebar-row-label")?.textContent,
  );
const row = (key: string) => container.querySelector<HTMLElement>(`[data-sidebar-row="${key}"]`);
const serviceMarks = () =>
  [...container.querySelectorAll('ul[aria-label="Services"] [data-sidebar-row]')].flatMap(
    (element) => {
      const mark = element.querySelector('.sidebar-mark[role="img"]');
      return mark
        ? [[element.getAttribute("data-sidebar-row"), mark.getAttribute("aria-label")]]
        : [];
    },
  );
const menuItem = (key: string, label: string) =>
  [
    ...document.querySelectorAll<HTMLElement>(`[data-sidebar-menu="${key}"] [role="menuitem"]`),
  ].find((item) => item.textContent === label);
const openMenu = (key: string) =>
  act(async () => {
    row(key)?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 8, clientY: 8 }),
    );
  });
const menuItems = (key: string) =>
  [...document.querySelectorAll(`[data-sidebar-menu="${key}"] > *`)].map((item) =>
    item.getAttribute("role") === "separator" ? "—" : item.textContent,
  );
const choose = async (key: string, label: string) => {
  await openMenu(key);
  await act(async () => menuItem(key, label)?.click());
};
const unpinFromMenu = (key: string) => choose(key, "Unpin");
const moveKey = (key: string, arrow: "ArrowUp" | "ArrowDown", shiftKey = true) =>
  act(async () => {
    row(key)?.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: arrow,
        altKey: true,
        shiftKey,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
const kinds = () =>
  [...container.querySelectorAll<HTMLElement>('ul[aria-label="Services"] > li[data-service]')].map(
    (item) => `${item.dataset.service}:${item.dataset.rowKind}`,
  );
const thread = (
  id: string,
  scope: string,
  status: ThreadSummary["status"],
  activeAt: number,
  updatedAt = activeAt,
): ThreadSummary => ({
  id,
  thread: { scope, title: id },
  status,
  sequence: 1,
  updatedAt,
  settledAt: status === "Settled" ? updatedAt : null,
  activeAt,
  unread: false,
});
const setThreads = (threads: readonly ThreadSummary[] | null) =>
  act(async () => threadStore.setState({ threads, listed: threads }));
const focused = () => document.activeElement?.getAttribute("data-sidebar-row");
const services = () => rows("Services");

it("leads with Find or ask, then Today and Upstream, a thin rule and no services by default", async () => {
  await render({ kind: "today" }, vi.fn(), recordedBody);
  const nav = container.querySelector('nav[aria-label="Sidebar"]');
  expect(nav?.querySelector("button")?.textContent).toContain("Find or ask");
  expect(rows("Program")).toEqual(FIXED_LABELS);
  expect(row("today")?.querySelector(".sidebar-mark")?.textContent).toBe("5+");
  expect(container.querySelector('ul[aria-label="Program"] + hr.sidebar-rule')).not.toBeNull();
  expect(container.querySelector('[data-group="services"]')).toBeNull();
  for (const gone of ["environment", "engineering-system", "releases", "security"])
    expect(row(gone), gone).toBeNull();
  expect(container.querySelector('[data-group="settled"]')).toBeNull();
  expect(container.querySelector('[data-sidebar-row="setup"]')).toBeNull();
  expect(nav?.textContent).not.toContain("Setup");
  expect(row("today")?.getAttribute("aria-current")).toBe("page");
  await render({ kind: "upstream" });
  expect(row("upstream")?.getAttribute("aria-current")).toBe("page");
  expect(container.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
});

it("draws the stored v3 pins' services under the rule and none of its places, with no Pinned header", async () => {
  localStorage.setItem(
    V3_PINS_STORAGE_KEY,
    JSON.stringify(["place:upstream", "schema", "place:releases", "place:security", "legal"]),
  );
  await render();
  expect(rows("Program")).toEqual(FIXED_LABELS);
  expect(services()).toEqual(["schema", "legal"]);
  expect(container.querySelectorAll('[data-sidebar-row="upstream"]')).toHaveLength(1);
});

it("draws Today and Upstream with no grip and no pin control, and no row with an unpin button", async () => {
  storePins(["entitlements"]);
  await render(undefined, undefined, undefined);
  const fixed = container.querySelector('ul[aria-label="Program"]');
  expect(fixed?.querySelectorAll("button")).toHaveLength(FIXED_LABELS.length);
  expect(fixed?.querySelector(".pin-grip, [draggable]")).toBeNull();
  expect(container.querySelector('[aria-label^="Unpin"], .pin-unpin')).toBeNull();
  const listed = [...container.querySelectorAll('ul[aria-label="Services"] > li')];
  expect(listed.map((item) => item.querySelectorAll("button").length)).toEqual([1]);
});
it("counts core line members independently of focus, rest, tier and acknowledgement", async () => {
  const { store } = await render(undefined, undefined, currentBody);
  const pip = () => row("today")?.querySelector(".sidebar-mark");
  expect(pip()?.textContent).toBe("16+");
  expect(pip()?.getAttribute("aria-label")).toBe("1 blocked, 15+ to do.");
  const body = structuredClone(currentBody);
  body.briefing.focus = [];
  body.briefing.rest = [];
  await act(async () => store.setState({ snapshot: { cursor: body.cursor, body } }));
  expect(pip()?.textContent).toBe("16+");
  for (const lines of [[], undefined]) {
    const next = structuredClone(body);
    next.briefing.lines = lines;
    await act(async () => store.setState({ snapshot: { cursor: next.cursor, body: next } }));
    expect(pip()?.getAttribute("data-mark")).toBe("alert");
  }
});

it("draws every pinned service solid in pin order, a tree without it included, and lights the open one", async () => {
  storePins(["gone", "schema", "entitlements"]);
  const { onNavigate } = await render({ kind: "service", id: "schema" });
  expect(services()).toEqual(["gone", "schema", "entitlements"]);
  expect(kinds()).toEqual(["gone:pinned", "schema:pinned", "entitlements:pinned"]);
  expect(container.querySelector(".sidebar-icon-dashed")).toBeNull();
  expect(row("service/gone")?.querySelector(".sidebar-mark")).toBeNull();
  expect(container.querySelector('[aria-current="page"]')?.textContent).toContain("schema");
  await act(async () => row("service/entitlements")?.click());
  expect(onNavigate).toHaveBeenCalledWith({ kind: "service", id: "entitlements" });
  await act(async () => row("upstream")?.click());
  expect(onNavigate).toHaveBeenLastCalledWith({ kind: "upstream" });
  for (const id of ["gone", "entitlements"]) await act(async () => unpin(id));
  expect(kinds()).toEqual(["schema:pinned"]);
  await act(async () => unpin("schema"));
  expect(kinds()).toEqual(["schema:temporary"]);
  expect(readPins()).toEqual([]);
});

it("draws an unpinned service with an unsettled thread, dashed and not pinned, until its last thread settles", async () => {
  storePins(["schema"]);
  await setThreads([thread("t1", "legal", "Waiting on you", 10)]);
  await render();
  expect(services()).toEqual(["schema", "legal"]);
  expect(kinds()).toEqual(["schema:pinned", "legal:unpinned"]);
  const legal = row("service/legal");
  expect(legal?.querySelector(".sidebar-icon-dashed")).not.toBeNull();
  expect(legal?.textContent).toMatch(/^legal, not pinned/);
  expect(row("service/schema")?.textContent).not.toContain("not pinned");
  expect(legal?.closest("li")?.hasAttribute("draggable")).toBe(false);
  for (const status of ["Open", "Working"] as const) {
    await setThreads([thread("t1", "legal", status, 10)]);
    expect(services(), status).toEqual(["schema", "legal"]);
  }
  await setThreads([thread("t1", "legal", "Settled", 10, 20)]);
  expect(services()).toEqual(["schema"]);
});

it("makes no service row from a Program, Template, Environment or unreadable thread", async () => {
  await setThreads([
    thread("p", "program", "Waiting on you", 1),
    thread("t", "template", "Working", 2),
    thread("e", "environment", "Open", 3),
    thread("x", "legal", "Can't be read", 4),
  ]);
  await render();
  expect(container.querySelector('[data-group="services"]')).toBeNull();
});

it("keeps the rows the last good list drew when a thread list fails", async () => {
  await setThreads([thread("t1", "legal", "Open", 10)]);
  await render();
  expect(services()).toEqual(["legal"]);
  await setThreads(null);
  expect(services()).toEqual(["legal"]);
  await setThreads([]);
  expect(container.querySelector('[data-group="services"]')).toBeNull();
});

it("lays a thread started here over the last good list when the next list fails", async () => {
  await setThreads([thread("t1", "legal", "Open", 10), thread("t2", "schema", "Working", 20)]);
  await render();
  expect(services()).toEqual(["schema", "legal"]);
  const started = thread("t3", "file", "Working", 30);
  await act(async () =>
    threadStore.setState({ threads: [started], listed: null, started: { t3: started } }),
  );
  expect(services()).toEqual(["file", "schema", "legal"]);
});

it("keeps an unpinned service's row whatever a later tree says", async () => {
  await setThreads([thread("t1", "legal", "Open", 10)]);
  const { store } = await render();
  const body = structuredClone(recordedBody);
  body.tree = body.tree.filter(({ id }) => id !== "service:legal");
  await act(async () => store.setState({ snapshot: { cursor: body.cursor + 1, body } }));
  expect(kinds()).toEqual(["legal:unpinned"]);
});

it("draws one temporary row for an open service the tree lists, after the active ones, while its page is open", async () => {
  storePins(["schema"]);
  await setThreads([thread("t1", "file", "Open", 10)]);
  await render({ kind: "service", id: "legal" });
  expect(kinds()).toEqual(["schema:pinned", "file:unpinned", "legal:temporary"]);
  expect(row("service/legal")?.getAttribute("aria-current")).toBe("page");
  expect(row("service/legal")?.querySelector(".sidebar-icon-dashed")).not.toBeNull();
  await render({ kind: "service", id: "file" });
  expect(kinds()).toEqual(["schema:pinned", "file:unpinned"]);
  await render({ kind: "service", id: "schema" });
  expect(kinds()).toEqual(["schema:pinned", "file:unpinned"]);
  await render({ kind: "service", id: "not-in-tree" });
  expect(kinds()).toEqual(["schema:pinned", "file:unpinned"]);
  await render({ kind: "today" });
  expect(kinds()).toEqual(["schema:pinned", "file:unpinned"]);
  await render({ kind: "service", id: "legal" });
  await choose("service/legal", "Pin");
  expect(kinds()).toEqual(["schema:pinned", "legal:pinned", "file:unpinned"]);
});

it("orders unpinned services by their latest activity, not by update, and breaks ties by id", async () => {
  storePins(["schema"]);
  await setThreads([
    thread("a", "legal", "Waiting on you", 10, 50),
    thread("b", "partition", "Open", 20),
    thread("c", "file", "Working", 20),
  ]);
  await render();
  expect(services()).toEqual(["schema", "file", "partition", "legal"]);
  await setThreads([
    thread("a", "legal", "Waiting on you", 10, 900),
    thread("b", "partition", "Open", 20),
    thread("c", "file", "Working", 20),
  ]);
  expect(services()).toEqual(["schema", "file", "partition", "legal"]);
  await setThreads([
    thread("a", "legal", "Waiting on you", 10),
    thread("d", "legal", "Open", 30),
    thread("b", "partition", "Open", 20),
    thread("c", "file", "Working", 20),
  ]);
  expect(services()).toEqual(["schema", "legal", "file", "partition"]);
  await setThreads([
    thread("a", "legal", "Waiting on you", 10),
    thread("d", "legal", "Settled", 30, 40),
    thread("b", "partition", "Open", 20),
    thread("c", "file", "Working", 20),
  ]);
  expect(services()).toEqual(["schema", "legal", "file", "partition"]);
});

it("marks each service as its page reads", async () => {
  const ids = (currentBody.services ?? []).map(({ service }) => service);
  storePins(ids);
  await render(undefined, undefined, currentBody);
  expect(serviceMarks()).toEqual(
    ids.map((service) => [`service/${service}`, serviceMark(currentBody, service)?.label ?? null]),
  );
  expect(serviceMarks().map(([, label]) => label)).toEqual(
    expect.arrayContaining(["2+ blocked or waiting on you", "1+ waiting on you"]),
  );
});

it("unpins a service from its menu and pins it again at the end, across a reload", async () => {
  storePins(["legal", "schema", "entitlements"]);
  await render(undefined, undefined, undefined);
  await unpinFromMenu("service/legal");
  expect(services()).toEqual(["schema", "entitlements"]);
  expect(readPins()).not.toContain("legal");
  await act(async () => pin("legal"));
  await act(async () => root.unmount());
  vi.resetModules();
  const pins = await import("../../store/pins.js");
  const sidebar = await import("./ProgramSidebar.js");
  const ui = await import("./ui-sidebar.js");
  const watch = await import("../../store/watch.js");
  expect(pins.readPins()).toEqual([...readPins()]);
  const store = watch.createWatchStore(vi.fn());
  store.setState({ snapshot: { cursor: recordedBody.cursor, body: recordedBody } });
  root = createRoot(container);
  await act(async () =>
    root.render(
      <ui.SidebarProvider>
        <sidebar.ProgramSidebar store={store} route={{ kind: "today" }} onNavigate={vi.fn()} />
      </ui.SidebarProvider>,
    ),
  );
  expect(rows("Program")).toEqual(FIXED_LABELS);
  expect(services()).toEqual(["schema", "entitlements", "legal"]);
});

it("offers each row kind its menu, from a right-click, Shift+F10 or the context-menu key", async () => {
  storePins(["schema"]);
  await setThreads([thread("t1", "legal", "Open", 10)]);
  const harness = installSpi();
  try {
    const { onNavigate } = await render();
    await openMenu("today");
    expect(menuItems("today")).toEqual([
      "New All services thread",
      "Open",
      "—",
      "Open osdu-spi on GitHub",
      "Open osdu-spi-stack on GitHub",
    ]);
    await act(async () => menuItem("today", "Open osdu-spi-stack on GitHub")?.click());
    expect(harness.spi.openExternal).toHaveBeenLastCalledWith(
      "https://github.com/Azure/osdu-spi-stack",
    );
    await openMenu("upstream");
    expect(menuItems("upstream")).toEqual(["New thread on Upstream", "Open"]);
    await openMenu("service/schema");
    expect(menuItems("service/schema")).toEqual([
      "New thread in schema",
      "Open schema",
      "—",
      "Unpin",
      "—",
      "Open on GitHub",
      "Open upstream on GitLab",
    ]);
    await act(async () => menuItem("service/schema", "Open upstream on GitLab")?.click());
    expect(harness.spi.openExternal).toHaveBeenLastCalledWith(
      "https://community.opengroup.org/osdu/platform/system/schema-service",
    );
    await openMenu("service/legal");
    expect(menuItems("service/legal")).toEqual([
      "New thread in legal",
      "Open legal",
      "—",
      "Pin",
      "—",
      "Open on GitHub",
      "Open upstream on GitLab",
    ]);
    await act(async () => menuItem("service/legal", "Open on GitHub")?.click());
    expect(harness.spi.openExternal).toHaveBeenLastCalledWith(
      "https://github.com/Azure/osdu-spi-legal",
    );
    await openMenu("service/legal");
    await act(async () => menuItem("service/legal", "Open legal")?.click());
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: "service", id: "legal" });
  } finally {
    harness.restore();
  }
  for (const [key, init] of [
    ["rollout", { key: "F10", shiftKey: true }],
    ["service/schema", { key: "F10", shiftKey: true }],
    ["upstream", { key: "ContextMenu" }],
  ] as const) {
    await act(async () => {
      row(key)?.dispatchEvent(
        new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }),
      );
    });
    expect(menuItems(key).length, key).toBeGreaterThan(0);
  }
});

it("draws one Rollout row for the rollout page, with its count and no pin, in place of the thread's", async () => {
  const { now, page } = rolloutState("Failed");
  vi.useFakeTimers({ toFake: ["Date"], now });
  try {
    const onNavigate = vi.fn();
    await render({ kind: "rollout" }, onNavigate, { ...recordedBody, rolloutPage: page });
    expect(rows("Program")).toEqual(["Today", "Rollout", "Upstream"]);
    expect(row("rollout")?.textContent).toBe("Rollout13 of 24 done");
    expect(row("rollout")?.getAttribute("aria-current")).toBe("page");
    await openMenu("rollout");
    expect(menuItems("rollout")).toEqual(["Open"]);
    await act(async () => row("rollout")?.click());
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: "rollout" });
    vi.setSystemTime(now + 3 * 24 * 60 * 60_000);
    await render({ kind: "today" }, vi.fn(), {
      ...recordedBody,
      rolloutPage: rolloutState("Done").page,
    });
    expect(rows("Program")).toEqual(["Today", "Upstream"]);
  } finally {
    vi.useRealTimers();
  }
});

it("pins each rollout by default, lets its menu hide or pin it, and returns it for activity", async () => {
  const rollout = rolloutOf(recordedBody);
  if (!rollout) throw new Error("The recorded sweep has no rollout");
  const summary = (status: ThreadSummary["status"]): ThreadSummary => ({
    id: "rollout-thread",
    thread: {
      scope: "template",
      title: rollout.title,
      rollout: rollout.sha,
    },
    status,
    sequence: 1,
    updatedAt: 10,
    activeAt: 10,
    settledAt: status === "Settled" ? 10 : null,
    unread: false,
  });

  await render();
  expect(isRolloutPinned(rollout.sha)).toBe(true);
  await openMenu("rollout");
  expect(menuItems("rollout")).toEqual(["Open", "—", "Unpin"]);
  await choose("rollout", "Unpin");
  expect(row("rollout")).toBeNull();
  expect(isRolloutPinned(rollout.sha)).toBe(false);

  await setThreads([summary("Waiting on you")]);
  const active = row("rollout");
  expect(active?.closest("li")?.getAttribute("data-row-kind")).toBe("unpinned");
  expect(active?.querySelector(".sidebar-icon-dashed")).not.toBeNull();
  await openMenu("rollout");
  expect(menuItems("rollout")).toEqual(["Open", "—", "Pin"]);
  await choose("rollout", "Pin");
  await setThreads([summary("Settled")]);
  expect(row("rollout")).not.toBeNull();
  expect(isRolloutPinned(rollout.sha)).toBe(true);
  expect(container.querySelector(".sidebar-thread-count")?.textContent).toBe("1");
  await act(async () =>
    container.querySelector<HTMLButtonElement>(".sidebar-settled-toggle")?.click(),
  );
  expect(
    [
      ...container.querySelectorAll<HTMLElement>(
        'ul[aria-label="Settled threads"] [data-thread-row]',
      ),
    ].map((item) => item.querySelector(".sidebar-row-label")?.textContent),
  ).toEqual([rollout.title]);
});

it("removes a rollout row when the model reads it done, even while it is pinned", async () => {
  const body = structuredClone(recordedBody);
  const visual = body.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  if (visual?.kind !== "rollout" || !visual.projection)
    throw new Error("The recorded sweep has no rollout projection");
  visual.projection.progress = {
    total: 17,
    merged: 17,
    review: 0,
    merge: 0,
    stopped: 0,
    done: true,
  };
  const rollout = rolloutOf(body);
  if (!rollout) throw new Error("The recorded sweep has no rollout");
  await setThreads([
    {
      id: "waiting-rollout",
      thread: {
        scope: "template",
        title: rollout.title,
        rollout: rollout.sha,
      },
      status: "Waiting on you",
      sequence: 1,
      updatedAt: 10,
      activeAt: 10,
      settledAt: null,
      unread: true,
    },
  ]);
  await render({ kind: "today" }, vi.fn(), body);
  expect(row("rollout")).toBeNull();
  expect(container.querySelector('[data-thread-row="waiting-rollout"]')).not.toBeNull();
});

it("offers no repository link core did not read, and no separator for none", async () => {
  storePins(["schema", "legal", "file"]);
  const body = structuredClone(recordedBody);
  for (const row of body.briefing.repositories.rows)
    if (row.name !== "osdu-spi-stack") delete row.repo;
  for (const entry of body.services ?? []) {
    if (entry.service === "legal" && entry.view) entry.view.upstream = "";
    if (entry.service === "file") delete entry.home;
  }
  await render({ kind: "today" }, vi.fn(), body);
  await openMenu("today");
  expect(menuItems("today")).toEqual([
    "New All services thread",
    "Open",
    "—",
    "Open osdu-spi-stack on GitHub",
  ]);
  await openMenu("service/legal");
  expect(menuItems("service/legal").slice(-3)).toEqual(["Unpin", "—", "Open on GitHub"]);
  await openMenu("service/file");
  expect(menuItems("service/file")).toEqual(["New thread in file", "Open file", "—", "Unpin"]);
  for (const row of body.briefing.repositories.rows) delete row.repo;
  await render({ kind: "today" }, vi.fn(), body);
  await openMenu("today");
  expect(menuItems("today")).toEqual(["New All services thread", "Open"]);
});

it("starts a thread from each menu in the row's scope, and on Upstream a Program thread started there", async () => {
  storePins(["schema"]);
  await render();
  const draft = () => threadStore.getState().draft;
  await choose("service/schema", "New thread in schema");
  expect(draft()?.scope).toBe("schema");
  expect(window.location.hash).toBe("#thread/new");
  await choose("today", "New All services thread");
  expect(draft()?.scope).toBe("program");
  await choose("upstream", "New thread on Upstream");
  expect(draft()).toMatchObject({ scope: "program", from: { route: { kind: "upstream" } } });
});

it("moves a pinned row with Alt+Shift+Up and Down, names the keys and announces the move", async () => {
  storePins(["schema", "legal", "entitlements"]);
  await setThreads([thread("t1", "file", "Open", 10)]);
  await render(undefined, undefined, undefined);
  const schema = row("service/schema");
  expect(schema?.getAttribute("aria-keyshortcuts")).toBe("Alt+Shift+ArrowUp Alt+Shift+ArrowDown");
  expect(schema?.getAttribute("aria-description")).toMatch(/(⌥⇧↑|Alt\+Shift\+Up)/);
  expect(row("service/file")?.hasAttribute("aria-keyshortcuts")).toBe(false);
  const said = () => container.querySelector("[data-sidebar-moved]")?.textContent;
  await moveKey("service/schema", "ArrowDown", false);
  expect(services()).toEqual(["schema", "legal", "entitlements", "file"]);
  await moveKey("service/schema", "ArrowUp");
  expect(services()).toEqual(["schema", "legal", "entitlements", "file"]);
  await moveKey("service/schema", "ArrowDown");
  expect(services()).toEqual(["legal", "schema", "entitlements", "file"]);
  expect(focused()).toBe("service/schema");
  expect(said()).toBe("schema moved to 2 of 3.");
  await moveKey("service/entitlements", "ArrowUp");
  expect(services()).toEqual(["legal", "entitlements", "schema", "file"]);
  expect(focused()).toBe("service/entitlements");
  expect(said()).toBe("entitlements moved to 2 of 3.");
  await moveKey("service/entitlements", "ArrowDown");
  expect(services()).toEqual(["legal", "schema", "entitlements", "file"]);
  await moveKey("service/file", "ArrowUp");
  expect(services()).toEqual(["legal", "schema", "entitlements", "file"]);
  expect(readPins()).toEqual(["legal", "schema", "entitlements"]);
  await openMenu("service/schema");
  expect(menuItems("service/schema")).not.toContain("Move up");
});

it("moves focus after Unpin to the same service while it has a row, else the next row, else Today", async () => {
  storePins(["legal", "schema", "entitlements"]);
  await setThreads([thread("t1", "schema", "Open", 10)]);
  await render(undefined, undefined, undefined);
  await unpinFromMenu("service/schema");
  expect(kinds()).toEqual(["legal:pinned", "entitlements:pinned", "schema:unpinned"]);
  expect(focused()).toBe("service/schema");
  await unpinFromMenu("service/legal");
  expect(focused()).toBe("service/entitlements");
  await unpinFromMenu("service/entitlements");
  expect(focused()).toBe("service/schema");
  await setThreads([]);
  storePins(["legal"]);
  await act(async () =>
    window.dispatchEvent(new StorageEvent("storage", { key: PINS_STORAGE_KEY })),
  );
  await unpinFromMenu("service/legal");
  expect(container.querySelector('[data-group="services"]')).toBeNull();
  expect(focused()).toBe("today");
});

it("keeps keyboard focus on a row that moves by activity, and takes it from no other row", async () => {
  await setThreads([thread("a", "legal", "Open", 10), thread("b", "file", "Open", 20)]);
  await render();
  expect(services()).toEqual(["file", "legal"]);
  row("service/legal")?.focus();
  await setThreads([thread("a", "legal", "Open", 30), thread("b", "file", "Open", 20)]);
  expect(services()).toEqual(["legal", "file"]);
  expect(focused()).toBe("service/legal");
  await setThreads([thread("a", "legal", "Open", 30), thread("b", "file", "Open", 40)]);
  expect(services()).toEqual(["file", "legal"]);
  expect(focused()).toBe("service/legal");
  row("today")?.focus();
  await setThreads([thread("a", "legal", "Open", 50), thread("b", "file", "Open", 40)]);
  expect(services()).toEqual(["legal", "file"]);
  expect(focused()).toBe("today");
});

it("reorders pinned rows by dragging, and a drop on Upstream, an unpinned row or outside changes nothing", async () => {
  storePins(["legal", "schema", "entitlements"]);
  await setThreads([thread("t1", "file", "Open", 10)]);
  await render(undefined, undefined, undefined);
  const item = (id: string) => container.querySelector<HTMLElement>(`li[data-service="${id}"]`);
  const drag = (target: Element | null | undefined, type: string, clientY = 0) =>
    act(async () => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
      target?.dispatchEvent(event);
    });
  expect(item("entitlements")?.getAttribute("draggable")).toBe("true");
  expect(item("file")?.hasAttribute("draggable")).toBe(false);
  await drag(item("entitlements"), "dragstart");
  for (const target of [row("upstream")?.closest("li"), item("file"), container, document.body]) {
    await drag(target, "dragover");
    await drag(target, "drop");
  }
  await drag(item("entitlements"), "dragend");
  expect(readPins()).toEqual(["legal", "schema", "entitlements"]);
  await drag(item("entitlements"), "dragstart");
  await drag(item("legal"), "dragover", -1);
  expect(item("legal")?.getAttribute("data-drop")).toBe("before");
  await drag(item("legal"), "drop");
  expect(readPins()).toEqual(["entitlements", "legal", "schema"]);
  expect(services()).toEqual(["entitlements", "legal", "schema", "file"]);
});

it("ends with a gear that opens Settings, and no sweep time", async () => {
  const onSettings = vi.fn();
  await render(undefined, undefined, undefined, onSettings);
  const footer = container.querySelector('[data-slot="sidebar-footer"]');
  const settings = footer?.querySelector<HTMLButtonElement>('[data-sidebar-row="settings"]');
  expect(settings?.getAttribute("aria-label")).toBe("Settings");
  expect(settings?.getAttribute("aria-haspopup")).toBe("dialog");
  expect(settings?.getAttribute("aria-keyshortcuts")).toMatch(/^(Meta|Control)\+,$/);
  expect(footer?.querySelector("time")).toBeNull();
  expect(footer?.textContent).not.toMatch(/swept|not swept/);
  await act(async () => settings?.click());
  expect(onSettings).toHaveBeenCalledTimes(1);
});

it("has no footer without a way to open Settings", async () => {
  await render();
  expect(container.querySelector('[data-slot="sidebar-footer"]')).toBeNull();
});

it("dots the gear only when Readiness needs the operator, not when ready or unchecked", async () => {
  const { store } = await render(undefined, undefined, undefined, vi.fn());
  const dot = () => container.querySelector('[data-sidebar-row="settings"] .sidebar-readiness-dot');
  const states = (...states: SetupState["tools"][number]["state"][]) =>
    act(async () =>
      store.setState({
        setup: {
          watchReady: states.every((state) => state === "ready"),
          disabledReason: states.every((state) => state === "ready") ? null : "gh is not ready",
          tools: (["copilot", "git", "gh", "glab"] as const).map((tool, index) => ({
            tool,
            state: states[index] ?? "ready",
            action: null,
          })),
        },
      }),
    );
  expect(dot()).toBeNull();
  await states("ready", "ready", "ready", "ready");
  expect(dot()).toBeNull();
  await states("ready", "ready", "installing", "ready");
  expect(dot()).toBeNull();
  await states("ready", "ready", "signed-out", "ready");
  expect(dot()?.getAttribute("data-readiness")).toBe("attention");
  await states("ready", "failed", "signed-out", "ready");
  expect(dot()?.getAttribute("data-readiness")).toBe("failure");
  await act(async () => store.setState({ setup: null }));
  expect(dot()).toBeNull();
});

const marks = () =>
  [...container.querySelectorAll(".sidebar-mark")].map((mark) => [
    mark.closest("[data-sidebar-row]")?.getAttribute("data-sidebar-row"),
    mark.getAttribute("data-mark"),
    mark.getAttribute("data-tone"),
    mark.textContent,
  ]);

async function nov6Evening(run: () => Promise<void>) {
  vi.useFakeTimers({ now: Date.parse("2026-11-06T22:30:00.000Z"), toFake: ["Date"] });
  try {
    await run();
  } finally {
    vi.useRealTimers();
  }
}

it("draws each status mark on its own row, Today's and Upstream's above the rule, and nowhere else", () =>
  nov6Evening(async () => {
    storePins(["entitlements", "schema"]);
    await render(undefined, undefined, currentBody);
    expect(marks()).toEqual([
      ["today", "count", "error", "16+"],
      ["upstream", "clock", "sync", ""],
      ["service/entitlements", "count", "error", "2+"],
      ["service/schema", "count", "warning", "1+"],
    ]);
  }));

it("puts Upstream's status sentence in its row's hover and description", () =>
  nov6Evening(async () => {
    await render(undefined, undefined, currentBody);
    const element = row("upstream");
    const named = element?.querySelector(".sidebar-mark")?.getAttribute("aria-label");
    expect(named).toMatch(/^Next upstream sync (?:\d\d-\d\d )?\d\d:\d\d \(in 1\sh\s30\smin\)\.$/);
    expect(element?.getAttribute("title")).toBe(named);
  }));

it("keeps Today's count once the Interrupt is acknowledged", () =>
  nov6Evening(async () => {
    const unacknowledged = structuredClone(currentBody);
    const interrupt = unacknowledged.briefing.focus[0];
    if (!interrupt) throw new Error("Recorded Interrupt missing");
    unacknowledged.seen = { cursor: null, since: [interrupt.id] };
    const { store } = await render(undefined, undefined, unacknowledged);
    const pip = () => row("today")?.querySelector(".sidebar-mark")?.textContent;
    expect(pip()).toBe("16+");
    const acknowledged = ViewSnapshotSchema.parse(JSON.parse(acknowledgedText));
    expect(acknowledged.seen).toMatchObject({ cursor: currentBody.cursor, since: [] });
    await act(async () =>
      store.setState({ snapshot: { cursor: acknowledged.cursor, body: acknowledged } }),
    );
    expect(pip()).toBe("16+");
  }));
