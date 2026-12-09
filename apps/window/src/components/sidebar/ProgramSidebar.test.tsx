// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type SetupState, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import current from "../../../../../fixtures/watch/snapshot-1106.json?raw";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import type { Route } from "../../app/routes.js";
import { PINS_STORAGE_KEY, pin, readPins, unpin, V3_PINS_STORAGE_KEY } from "../../store/pins.js";
import { createWatchStore } from "../../store/watch.js";
import { watchFixtureText } from "../../test-utils/watch-fixtures.test-helper.js";
import { ProgramSidebar } from "./ProgramSidebar.js";
import { serviceMark } from "./service-mark.js";
import { SidebarProvider } from "./ui-sidebar.js";

const recorded = watchFixtureText("snapshot-59d6895.json", readFixture);
const acknowledgedText = watchFixtureText("snapshot-1106-acknowledged.json", readFixture);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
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
const FIXED_LABELS = ["Today", "Upstream"];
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
  [...container.querySelectorAll('ul[aria-label="Pinned"] [data-sidebar-row]')].flatMap(
    (element) => {
      const mark = element.querySelector('.sidebar-mark[role="img"]');
      return mark
        ? [[element.getAttribute("data-sidebar-row"), mark.getAttribute("aria-label")]]
        : [];
    },
  );
const menuItem = (pinId: string, label: string) =>
  [...document.querySelectorAll<HTMLElement>(`[data-pin-menu="${pinId}"] [role="menuitem"]`)].find(
    (item) => item.textContent === label,
  );
const openMenu = (key: string) =>
  act(async () => {
    row(key)?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 8, clientY: 8 }),
    );
  });
const menuItems = (pinId: string) =>
  [...document.querySelectorAll(`[data-pin-menu="${pinId}"] > *`)].map((item) =>
    item.getAttribute("role") === "separator" ? "—" : item.textContent,
  );
const unpinFromMenu = async (key: string, pinId: string) => {
  await openMenu(key);
  await act(async () => menuItem(pinId, "Unpin from sidebar")?.click());
};
const altKey = (key: string, arrow: "ArrowUp" | "ArrowDown") =>
  act(async () => {
    row(key)?.dispatchEvent(
      new KeyboardEvent("keydown", { key: arrow, altKey: true, bubbles: true, cancelable: true }),
    );
  });
const focused = () => document.activeElement?.getAttribute("data-sidebar-row");

it("leads with Find or ask, then Today and Upstream, a thin rule and no pins by default", async () => {
  await render({ kind: "service", id: "legal" }, vi.fn(), recordedBody);
  const nav = container.querySelector('nav[aria-label="Sidebar"]');
  expect(nav?.querySelector("button")?.textContent).toContain("Find or ask");
  expect(rows("Program")).toEqual(FIXED_LABELS);
  expect(row("today")?.querySelector(".sidebar-mark")?.textContent).toBe("4+");
  expect(container.querySelector('ul[aria-label="Program"] + hr.sidebar-rule')).not.toBeNull();
  expect(container.querySelector('[data-group="pinned"]')).toBeNull();
  expect(container.querySelector('[data-slot="section-header"]')).toBeNull();
  for (const gone of ["environment", "engineering-system", "releases", "security"])
    expect(row(gone), gone).toBeNull();
  expect(container.querySelector('[data-group="settled"]')).toBeNull();
  expect(container.querySelector('[data-sidebar-row="setup"]')).toBeNull();
  expect(nav?.textContent).not.toContain("Setup");
  expect(container.querySelector('[aria-current="page"]')).toBeNull();
  await render({ kind: "upstream" });
  expect(row("upstream")?.getAttribute("aria-current")).toBe("page");
});

it("draws the stored v3 pins' services under the rule and none of its places, with no Pinned header", async () => {
  localStorage.setItem(
    V3_PINS_STORAGE_KEY,
    JSON.stringify(["place:upstream", "schema", "place:releases", "place:security", "legal"]),
  );
  await render();
  expect(rows("Program")).toEqual(FIXED_LABELS);
  expect(rows("Pinned")).toEqual(["schema", "legal"]);
  expect(container.querySelector('[data-slot="section-header"]')).toBeNull();
  expect(container.querySelectorAll('[data-sidebar-row="upstream"]')).toHaveLength(1);
});

it("draws Today and Upstream with no grip, menu or pin control, and no row with an unpin button", async () => {
  storePins(["entitlements"]);
  await render(undefined, undefined, undefined);
  const fixed = container.querySelector('ul[aria-label="Program"]');
  expect(fixed?.querySelectorAll("button")).toHaveLength(FIXED_LABELS.length);
  expect(fixed?.querySelector(".pin-grip, [draggable]")).toBeNull();
  for (const key of ["today", "upstream"]) {
    await openMenu(key);
    expect(document.querySelector("[data-pin-menu]"), key).toBeNull();
  }
  expect(container.querySelector('[aria-label^="Unpin"], .pin-unpin')).toBeNull();
  const pinned = [...container.querySelectorAll('ul[aria-label="Pinned"] > li')];
  expect(pinned.map((item) => item.querySelectorAll("button").length)).toEqual([1]);
});
it("counts core line members independently of focus, rest, tier and acknowledgement", async () => {
  const { store } = await render(undefined, undefined, currentBody);
  const pip = () => row("today")?.querySelector(".sidebar-mark");
  expect(pip()?.textContent).toBe("27+");
  expect(pip()?.getAttribute("aria-label")).toBe("1 blocked, 26+ to do.");
  const body = structuredClone(currentBody);
  body.briefing.focus = [];
  body.briefing.rest = [];
  await act(async () => store.setState({ snapshot: { cursor: body.cursor, body } }));
  expect(pip()?.textContent).toBe("27+");
  for (const lines of [[], undefined]) {
    const next = structuredClone(body);
    next.briefing.lines = lines;
    await act(async () => store.setState({ snapshot: { cursor: next.cursor, body: next } }));
    expect(pip()?.getAttribute("data-mark")).toBe("alert");
  }
});

it("draws a service pin only while the sweep names it, in pin order, lights the open one, and hides Pinned when empty", async () => {
  storePins(["gone", "schema", "entitlements"]);
  const { onNavigate } = await render({ kind: "service", id: "schema" });
  expect(rows("Pinned")).toEqual(["schema", "entitlements"]);
  expect(container.querySelector('[aria-current="page"]')?.textContent).toContain("schema");
  await act(async () => row("service/entitlements")?.click());
  expect(onNavigate).toHaveBeenCalledWith({ kind: "service", id: "entitlements" });
  await act(async () => row("upstream")?.click());
  expect(onNavigate).toHaveBeenLastCalledWith({ kind: "upstream" });
  for (const id of ["schema", "entitlements"]) await act(async () => unpin(id));
  expect(container.querySelector('[data-group="pinned"]')).toBeNull();
  expect(rows("Program")).toEqual(FIXED_LABELS);
  expect(readPins()).toEqual(["gone"]);
});
it("marks each pinned service as its home's mark reads", async () => {
  const services = (currentBody.services ?? []).map(({ service }) => service);
  storePins(services);
  await render(undefined, undefined, currentBody);
  expect(serviceMarks()).toEqual(
    services.map((service) => [
      `service/${service}`,
      serviceMark(currentBody, service)?.label ?? null,
    ]),
  );
  expect(serviceMarks().map(([, label]) => label)).toEqual(
    expect.arrayContaining(["3 blocked or waiting on you", "1 waiting on you", "2 waiting on you"]),
  );
});

it("unpins a service from its menu and pins it again at the end, across a reload", async () => {
  storePins(["legal", "schema", "entitlements"]);
  await render(undefined, undefined, undefined);
  await unpinFromMenu("service/legal", "legal");
  expect(rows("Pinned")).toEqual(["schema", "entitlements"]);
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
  expect(rows("Pinned")).toEqual(["schema", "entitlements", "legal"]);
});
it("offers Open, Move up, Move down and Unpin from sidebar on each Pinned row, and Unpin removes it", async () => {
  storePins(["legal", "schema", "entitlements"]);
  const { onNavigate } = await render(undefined, undefined, undefined);
  for (const id of ["legal", "schema", "entitlements"]) {
    await openMenu(`service/${id}`);
    expect(menuItems(id)).toEqual(["Open", "Move up", "Move down", "—", "Unpin from sidebar"]);
    await act(async () => menuItem(id, "Open")?.click());
  }
  expect(onNavigate).toHaveBeenLastCalledWith({ kind: "service", id: "entitlements" });
  await unpinFromMenu("service/schema", "schema");
  expect(rows("Pinned")).toEqual(["legal", "entitlements"]);
  expect(readPins()).toEqual(["legal", "entitlements"]);
});

it("moves a pin from its menu and with Alt+Up and Alt+Down, past a pin the sweep does not name, and keeps the order", async () => {
  storePins(["schema", "gone", "legal", "entitlements"]);
  await render(undefined, undefined, undefined);
  await openMenu("service/schema");
  expect(menuItem("schema", "Move up")?.hasAttribute("data-disabled")).toBe(true);
  await act(async () => menuItem("schema", "Move down")?.click());
  expect(rows("Pinned")).toEqual(["legal", "schema", "entitlements"]);
  await openMenu("service/entitlements");
  expect(menuItem("entitlements", "Move down")?.hasAttribute("data-disabled")).toBe(true);
  await act(async () => menuItem("entitlements", "Move up")?.click());
  expect(rows("Pinned")).toEqual(["legal", "entitlements", "schema"]);
  await altKey("service/legal", "ArrowDown");
  expect(rows("Pinned")).toEqual(["entitlements", "legal", "schema"]);
  expect(focused()).toBe("service/legal");
  await altKey("service/schema", "ArrowUp");
  expect(rows("Pinned")).toEqual(["entitlements", "schema", "legal"]);
  expect(focused()).toBe("service/schema");
  await altKey("service/entitlements", "ArrowUp");
  expect(readPins()).toEqual(["gone", "entitlements", "schema", "legal"]);
  vi.resetModules();
  expect((await import("../../store/pins.js")).readPins()).toEqual(readPins());
});

it("moves focus after Unpin to the next Pinned row, else the previous, else Today", async () => {
  storePins(["legal", "schema", "entitlements"]);
  await render(undefined, undefined, undefined);
  await unpinFromMenu("service/schema", "schema");
  expect(focused()).toBe("service/entitlements");
  await unpinFromMenu("service/entitlements", "entitlements");
  expect(focused()).toBe("service/legal");
  await unpinFromMenu("service/legal", "legal");
  expect(container.querySelector('[data-group="pinned"]')).toBeNull();
  expect(focused()).toBe("today");
});

it("reorders by dragging within Pinned, and a drop on Upstream or outside the list changes nothing", async () => {
  storePins(["legal", "schema", "entitlements"]);
  await render(undefined, undefined, undefined);
  const pinItem = (id: string) => container.querySelector<HTMLElement>(`li[data-pin="${id}"]`);
  const drag = (target: Element | null | undefined, type: string, clientY = 0) =>
    act(async () => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
      target?.dispatchEvent(event);
    });
  expect(pinItem("entitlements")?.getAttribute("draggable")).toBe("true");
  await drag(pinItem("entitlements"), "dragstart");
  for (const target of [row("upstream")?.closest("li"), container, document.body]) {
    await drag(target, "dragover");
    await drag(target, "drop");
  }
  await drag(pinItem("entitlements"), "dragend");
  expect(readPins()).toEqual(["legal", "schema", "entitlements"]);
  await drag(pinItem("entitlements"), "dragstart");
  await drag(pinItem("legal"), "dragover", -1);
  expect(pinItem("legal")?.getAttribute("data-drop")).toBe("before");
  await drag(pinItem("legal"), "drop");
  expect(readPins()).toEqual(["entitlements", "legal", "schema"]);
  expect(rows("Pinned")).toEqual(["entitlements", "legal", "schema"]);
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
      ["today", "count", "error", "27+"],
      ["upstream", "count", "warning", "3+"],
      ["service/entitlements", "count", "error", "3"],
      ["service/schema", "count", "warning", "2"],
    ]);
  }));

it("puts Upstream's status sentence in its row's hover and description", () =>
  nov6Evening(async () => {
    await render(undefined, undefined, currentBody);
    const element = row("upstream");
    const named = element?.querySelector(".sidebar-mark")?.getAttribute("aria-label");
    expect(named).toBe("3+ rows on Upstream.");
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
    expect(pip()).toBe("27+");
    const acknowledged = ViewSnapshotSchema.parse(JSON.parse(acknowledgedText));
    expect(acknowledged.seen).toMatchObject({ cursor: currentBody.cursor, since: [] });
    await act(async () =>
      store.setState({ snapshot: { cursor: acknowledged.cursor, body: acknowledged } }),
    );
    expect(pip()).toBe("27+");
  }));
