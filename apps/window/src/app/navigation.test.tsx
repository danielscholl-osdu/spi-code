// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { PINS_STORAGE_KEY, SEED_PINS } from "../store/pins.js";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, installSpi } from "../test-utils/harness.js";
import {
  goBack as back,
  navigate,
  type Registry,
  type Route,
  type RouteKind,
  relaunch,
  routeHash,
  routeLabel,
  setOpenSelection,
} from "./routes.js";
import { Shell } from "./Shell.js";

const loadFixture = fixtureLoader(readFixture);

let container: HTMLDivElement;
let unmount: () => Promise<void>;
let harness: ReturnType<typeof installSpi>;
const previousWatch = watchStore.getState();

function View({ route }: { route: Route }) {
  return (
    <section data-view={route.kind}>
      <header className="place-header pane-header">
        <span data-place>{routeLabel(route)}</span>
        <h1>{routeHash(route)}</h1>
      </header>
      <input aria-label="Draft" />
    </section>
  );
}

const view = (route: Route) => <View route={route} />;
const ALL_KINDS: readonly RouteKind[] = [
  "today",
  "upstream",
  "environment",
  "engineering-system",
  "releases",
  "security",
  "service",
  "release",
  "thread",
];
const every = Object.fromEntries(ALL_KINDS.map((kind) => [kind, view])) as Registry["views"];
const LAST_PLACE_KEY = "spi-code.last-place";

async function mount(registry: Registry) {
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Shell registry={registry} />));
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
}

const main = () => container.querySelector<HTMLElement>(".centre-body");
const shown = () => main()?.querySelector("[data-view] h1")?.textContent;
const place = () => container.querySelector("header [data-place]")?.textContent;
const press = (key: string, init: KeyboardEventInit = { ctrlKey: true }) =>
  act(async () => {
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
  });
const go = (route: Route) => act(async () => navigate(route));
const setHash = (hash: string) =>
  act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });

beforeEach(() => {
  type HappyWindow = {
    happyDOM: { setViewport(viewport: { width: number; height: number }): void };
  };
  (window as unknown as HappyWindow).happyDOM.setViewport({ width: 1440, height: 900 });
  window.location.hash = "";
  localStorage.removeItem(LAST_PLACE_KEY);
  localStorage.removeItem(PINS_STORAGE_KEY);
  harness = installSpi({
    setAppearance: vi.fn(async () => true),
  });
});

afterEach(async () => {
  await unmount();
  harness.restore();
  watchStore.setState(previousWatch, true);
  window.location.hash = "";
  setOpenSelection(null);
  localStorage.removeItem(LAST_PLACE_KEY);
  localStorage.removeItem(PINS_STORAGE_KEY);
  vi.restoreAllMocks();
  relaunch();
});

it("renders the registered component for every route id, with its service id and month", async () => {
  await mount({ views: every, fallback: { kind: "today" } });
  const routes: Route[] = [
    { kind: "today" },
    { kind: "upstream" },
    { kind: "service", id: "legal" },
  ];
  for (const route of routes) {
    await go(route);
    expect(window.location.hash).toBe(routeHash(route));
    expect(main()?.querySelector("[data-view]")?.getAttribute("data-view")).toBe(route.kind);
    expect(shown()).toBe(routeHash(route));
    expect(place()).toBe(routeLabel(route));
  }
  await setHash("#template");
  expect(shown()).toBe("#today/template");
});

it.each<[string, string]>([
  ["#environment/7-days", "#today/stack/7-days"],
  ["#template", "#today/template"],
  ["#engineering-system", "#today/template"],
  ["#releases/shared-components", "#today/releases/shared-components"],
  ["#release/2026-10", "#today/releases/2026-10"],
  ["#security", "#today/security"],
])("opens the old link %s on Today's %s, titled Today", async (hash, tab) => {
  await mount({ views: every, fallback: { kind: "upstream" } });
  await setHash(hash);
  expect(main()?.querySelector("[data-view]")?.getAttribute("data-view")).toBe("today");
  expect(shown()).toBe(tab);
  expect(place()).toBe("Today");
  expect(document.title).toContain("Today");
});

it("draws a registered sweep in the footer on every route", async () => {
  const strip = vi.fn(() => <p>line state</p>);
  await mount({ views: every, strip, fallback: { kind: "today" } });
  const header = () => container.querySelector("header.centre-bar");
  const drawn = () => {
    expect(header()?.querySelector("[data-sweep-line]")).toBeNull();
    const slot = container.querySelector('[data-slot="sidebar-footer"]');
    return slot && !slot.closest("[inert]") ? slot.textContent : null;
  };
  for (const route of [{ kind: "today" }, { kind: "service", id: "legal" }] as const) {
    await go(route);
    expect(drawn()).toContain("line state");
  }
  await unmount();
  await mount({ views: every, fallback: { kind: "today" } });
  expect(header()?.querySelector("[data-sweep-line]")).toBeNull();
  expect(container.querySelector('[data-slot="sidebar-footer"] [data-sweep-line]')).not.toBeNull();
});

it("lists only registered places in the sidebar and Find, and falls back from the rest", async () => {
  const body = loadFixture("snapshot-59d6895.json");
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  const { upstream: _u, ...views } = every;
  localStorage.setItem(
    PINS_STORAGE_KEY,
    JSON.stringify([...SEED_PINS, ...body.stations.map(({ service }) => service)]),
  );
  await mount({ views, fallback: { kind: "today" } });
  const nav = container.querySelector('nav[aria-label="Sidebar"]');
  const rows = (group: string) =>
    [...(nav?.querySelectorAll(`ul[aria-label="${group}"] .sidebar-row-label`) ?? [])].map(
      (row) => row.textContent,
    );
  expect(rows("Program")).toEqual(["Today", "Environment", "Template"]);
  expect(rows("Inbox")).toEqual([]);
  expect(rows("Places")).toEqual([]);
  expect(rows("Pinned")).toEqual([
    "Releases",
    "Security",
    "partition",
    "entitlements",
    "legal",
    "schema",
    "file",
  ]);
  expect(nav?.querySelector('ul[aria-label="Lenses"]')).toBeNull();
  expect(nav?.textContent).not.toMatch(/Upstream|Setup|Flow/);

  await press("k");
  const palette = document.querySelector('[role="dialog"][aria-label="Find or ask"]');
  const found = (group: string) =>
    [...(palette?.querySelectorAll(`[data-group="${group}"] .palette-label`) ?? [])].map(
      (row) => row.textContent,
    );
  expect(found("go-to")).toEqual([
    "Today",
    "Overview",
    "Forks",
    "Template",
    "Stack",
    "Releases",
    "Security",
    "Settings",
  ]);
  expect(palette?.querySelectorAll('[data-group="go-to"] .pin-control')).toHaveLength(0);
  expect(found("services")).toEqual(["partition", "entitlements", "legal", "schema", "file"]);
  expect(found("lenses")).toEqual([]);
  await press("k");

  for (const hash of ["#upstream", "#lens/flow", "#setup", "#nope"]) {
    await setHash(hash);
    expect(shown()).toBe("#today");
    expect(place()).toBe("Today");
  }
});

describe("landing", () => {
  const recordedBody = loadFixture("snapshot-59d6895.json");
  const registry: Registry = { views: every, fallback: { kind: "today" } };
  const arrive = (cursor: number, seen: { cursor: number; since: string[] }) =>
    act(async () => {
      const body = { ...recordedBody, cursor, seen };
      watchStore.setState({ snapshot: { cursor, body } });
    });
  const acknowledged = () =>
    vi
      .mocked(window.spi.postMessage)
      .mock.calls.map(([message]) => message)
      .filter((message) => message.type === "view.acknowledge")
      .map((message) => message.payload);
  const launch = async (lastPlace?: string) => {
    if (lastPlace) localStorage.setItem(LAST_PLACE_KEY, lastPlace);
    await mount(registry);
  };
  const restart = async () => {
    await unmount();
    relaunch();
    window.location.hash = "";
    watchStore.setState({ snapshot: null });
  };

  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });

  it.each(["flow", "repositories", "horizon"])(
    "falls back to Today from a bookmarked or persisted %s lens",
    async (lens) => {
      window.location.hash = `#lens/${lens}`;
      await launch();
      expect(shown()).toBe("#today");
      expect(place()).toBe("Today");
      expect(
        container.querySelector(
          "[data-view-pane='flow'], [data-view-pane='repositories'], [data-view-pane='horizon']",
        ),
      ).toBeNull();
      await restart();
      await launch(`#lens/${lens}`);
      expect(shown()).toBe("#today");
      expect(place()).toBe("Today");
      expect(localStorage.getItem(LAST_PLACE_KEY)).toBe("#today");
    },
  );

  it("restores the last thread when no Interrupt arrived, and the unsent draft keeps the last place", async () => {
    await launch("#upstream");
    await go({ kind: "thread", id: "new" });
    expect(localStorage.getItem(LAST_PLACE_KEY)).toBe("#upstream");
    await go({ kind: "thread", id: "t1" });

    await restart();
    await launch();
    expect(shown()).toBe("#thread/t1");
    await arrive(5, { cursor: 4, since: [] });
    expect(shown()).toBe("#thread/t1");

    await restart();
    await launch();
    await arrive(6, { cursor: 5, since: ["halt:legal"] });
    expect(shown()).toBe("#today");
  });

  it("lands on the last place after Today was acknowledged and the sweep brought nothing new", async () => {
    await launch("#upstream");
    await arrive(4, { cursor: 3, since: ["halt:legal"] });
    expect(shown()).toBe("#today");
    expect(acknowledged()).toEqual([]);
    await go({ kind: "upstream" });
    expect(acknowledged()).toEqual([{ cursor: 4 }]);

    await restart();
    await launch();
    expect(shown()).toBe("#upstream");
    await arrive(5, { cursor: 4, since: [] });
    expect(shown()).toBe("#upstream");
    expect(acknowledged()).toEqual([{ cursor: 4 }]);
  });

  it("opens on Today when a new Interrupt arrived, and again when an existing P0 worsens", async () => {
    await launch("#environment");
    await arrive(4, { cursor: 3, since: [] });
    expect(shown()).toBe("#today/stack");

    await restart();
    await launch();
    await arrive(5, { cursor: 4, since: ["halt:legal"] });
    expect(shown()).toBe("#today");
    await go({ kind: "environment" });
    expect(acknowledged()).toEqual([{ cursor: 5 }]);

    await restart();
    await launch();
    await arrive(6, { cursor: 5, since: ["stack:38181620856"] });
    expect(shown()).toBe("#today");
    await act(async () => window.dispatchEvent(new FocusEvent("blur")));
    expect(acknowledged()).toEqual([{ cursor: 5 }, { cursor: 6 }]);
  });

  it("keeps a place chosen before the first snapshot, and falls back without a last place", async () => {
    await launch();
    expect(shown()).toBe("#today");
    await go({ kind: "security" });
    await arrive(4, { cursor: 3, since: ["halt:legal"] });
    expect(shown()).toBe("#today/security");
    expect(acknowledged()).toEqual([]);
  });

  it("acknowledges only what Today showed in the foreground, and each cursor once", async () => {
    await launch();
    await go({ kind: "today" });
    await arrive(4, { cursor: 3, since: ["halt:legal"] });
    await go({ kind: "environment" });
    expect(acknowledged()).toEqual([{ cursor: 4 }]);

    vi.mocked(document.hasFocus).mockReturnValue(false);
    await arrive(5, { cursor: 4, since: [] });
    await go({ kind: "today" });
    await go({ kind: "environment" });
    expect(acknowledged()).toEqual([{ cursor: 4 }]);
    await go({ kind: "today" });
    vi.mocked(document.hasFocus).mockReturnValue(true);
    await act(async () => window.dispatchEvent(new FocusEvent("focus")));
    expect(acknowledged()).toEqual([{ cursor: 4 }]);
    await go({ kind: "environment" });
    expect(acknowledged()).toEqual([{ cursor: 4 }, { cursor: 5 }]);

    await go({ kind: "today" });
    await act(async () => window.dispatchEvent(new FocusEvent("blur")));
    await go({ kind: "environment" });
    expect(acknowledged()).toEqual([{ cursor: 4 }, { cursor: 5 }]);
  });

  it.each(["template", "stack", "releases", "security"] as const)(
    "leaves Today's seen cursor alone on %s, where Overview and Forks move it",
    async (tab) => {
      await launch();
      await go({ kind: "today", tab });
      await arrive(4, { cursor: 3, since: ["halt:legal"] });
      expect(shown()).toBe(`#today/${tab}`);
      await go({ kind: "upstream" });
      await go({ kind: "today", tab });
      await act(async () => window.dispatchEvent(new FocusEvent("blur")));
      expect(acknowledged()).toEqual([]);
      await go({ kind: "today", tab: "forks" });
      await go({ kind: "today", tab });
      expect(acknowledged()).toEqual([{ cursor: 4 }]);
      await arrive(5, { cursor: 4, since: [] });
      await go({ kind: "today" });
      await go({ kind: "upstream" });
      expect(acknowledged()).toEqual([{ cursor: 4 }, { cursor: 5 }]);
    },
  );

  it("saves a tab as the last place, Stack without its range, and reopens an old saved place on its tab", async () => {
    await launch();
    await go({ kind: "today", tab: "stack", range: "7-days" });
    expect(localStorage.getItem(LAST_PLACE_KEY)).toBe("#today/stack");
    await go({ kind: "release", month: "2026-10" });
    expect(localStorage.getItem(LAST_PLACE_KEY)).toBe("#today/releases/2026-10");
    for (const [saved, tab] of [
      ["#security", "#today/security"],
      ["#environment", "#today/stack"],
      ["#release/2026-10", "#today/releases/2026-10"],
    ]) {
      await restart();
      await launch(saved);
      expect(shown()).toBe(tab);
    }
  });

  it("holds the baseline while Today stays focused across sweeps", async () => {
    await launch();
    await go({ kind: "today" });
    await arrive(4, { cursor: 3, since: ["halt:legal"] });
    await arrive(5, { cursor: 3, since: ["halt:legal"] });
    await arrive(6, { cursor: 3, since: ["halt:legal"] });
    expect(acknowledged()).toEqual([]);
    await go({ kind: "security" });
    expect(acknowledged()).toEqual([{ cursor: 6 }]);
  });

  it("acknowledges when the window is hidden, and holds again once it is back", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const visible = (state: DocumentVisibilityState) =>
      act(async () => {
        visibility.mockReturnValue(state);
        document.dispatchEvent(new Event("visibilitychange"));
      });
    await launch();
    await go({ kind: "today" });
    await arrive(4, { cursor: 3, since: ["halt:legal"] });
    expect(acknowledged()).toEqual([]);
    await visible("hidden");
    expect(acknowledged()).toEqual([{ cursor: 4 }]);
    await visible("visible");
    await arrive(5, { cursor: 4, since: [] });
    expect(acknowledged()).toEqual([{ cursor: 4 }]);
    await act(async () => window.dispatchEvent(new FocusEvent("blur")));
    expect(acknowledged()).toEqual([{ cursor: 4 }, { cursor: 5 }]);
  });

  it("acknowledges what Today showed, then pings, when the app quits", async () => {
    let leave: (() => void) | undefined;
    window.spi.onLeave = (listener) => {
      leave = listener;
      return () => {};
    };
    const sent = () =>
      vi
        .mocked(window.spi.postMessage)
        .mock.calls.map(([message]) => message)
        .filter((message) => message.type === "view.acknowledge" || message.type === "ping")
        .map((message) =>
          message.type === "ping" ? { ping: message.id } : { cursor: message.payload.cursor },
        );
    await launch();
    await go({ kind: "today" });
    await arrive(4, { cursor: 3, since: ["halt:legal"] });
    expect(sent()).toEqual([]);
    await act(async () => leave?.());
    expect(sent()).toEqual([{ cursor: 4 }, { ping: "window-leave" }]);
    await act(async () => leave?.());
    expect(sent()).toEqual([{ cursor: 4 }, { ping: "window-leave" }, { ping: "window-leave" }]);
  });

  it("acknowledges what Today showed when the window reloads", async () => {
    await launch();
    await go({ kind: "today" });
    await arrive(4, { cursor: 3, since: ["halt:legal"] });
    expect(acknowledged()).toEqual([]);
    await act(async () => window.dispatchEvent(new Event("pagehide")));
    expect(acknowledged()).toEqual([{ cursor: 4 }]);
  });

  it("does not acknowledge while the Watch gate holds Today's items", async () => {
    const setup = (watchReady: boolean) =>
      act(async () =>
        watchStore.setState({
          setup: { tools: [], watchReady, disabledReason: watchReady ? null : "gh-missing" },
        }),
      );
    await launch();
    await setup(false);
    await go({ kind: "today" });
    await arrive(4, { cursor: 3, since: ["halt:legal"] });
    expect(shown()).toBe("#today");
    expect(acknowledged()).toEqual([]);

    await go({ kind: "security" });
    expect(acknowledged()).toEqual([]);

    await go({ kind: "today" });
    await setup(true);
    await go({ kind: "security" });
    expect(acknowledged()).toEqual([{ cursor: 4 }]);
  });
});

it("opens Forks on ⌘L and keeps the shortcut independent of the current place", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh");
  await mount({ views: every, fallback: { kind: "today" } });
  await go({ kind: "environment" });
  await press("l", { metaKey: true });
  expect(shown()).toBe("#today/forks");
  await go({ kind: "today", tab: "forks", station: "sync" });
  await press("l", { metaKey: true });
  expect(shown()).toBe("#today/forks");
});

it("leaves ⌘L alone when Today is unavailable", async () => {
  await mount({ views: { environment: view }, fallback: { kind: "environment" } });
  const event = new KeyboardEvent("keydown", { key: "l", ctrlKey: true, cancelable: true });
  await act(async () => window.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(false);
});

it("opens the status pins' places", async () => {
  const body = loadFixture("snapshot-1106.json");
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  await mount({ views: every, fallback: { kind: "today" } });
  for (const [key, tab] of [
    ["environment", "#today/stack"],
    ["engineering-system", "#today/template"],
  ]) {
    await act(async () =>
      container.querySelector<HTMLButtonElement>(`[data-sidebar-row="${key}"]`)?.click(),
    );
    expect(shown()).toBe(tab);
  }
});

describe("back and forward", () => {
  const dispatch = (init: KeyboardEventInit) =>
    act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
    });

  it.each([
    ["macOS", "Macintosh", { key: "[", metaKey: true }, { key: "]", metaKey: true }],
    [
      "Windows",
      "Windows NT",
      { key: "ArrowLeft", altKey: true },
      { key: "ArrowRight", altKey: true },
    ],
  ] as const)("moves through the window's own history on %s", async (_, agent, back, forward) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(agent);
    window.location.hash = "#today";
    await mount({ views: every, fallback: { kind: "upstream" } });
    await dispatch(back);
    expect(shown()).toBe("#today");
    await go({ kind: "service", id: "indexer" });
    await go({ kind: "service", id: "indexer", tab: "runs" });
    await dispatch({ ...back, repeat: true });
    expect(shown()).toBe("#service/indexer/runs");
    await dispatch(back);
    await dispatch(back);
    expect(shown()).toBe("#today");
    await dispatch(back);
    expect(shown()).toBe("#today");
    await dispatch(forward);
    expect(shown()).toBe("#service/indexer");
    await dispatch({ ...forward, repeat: true });
    expect(shown()).toBe("#service/indexer");
    await dispatch(forward);
    await dispatch(forward);
    expect(shown()).toBe("#service/indexer/runs");
    await dispatch(back);
    await go({ kind: "security" });
    await dispatch(forward);
    expect(shown()).toBe("#today/security");
    await dispatch(back);
    expect(shown()).toBe("#service/indexer");
  });

  it("takes one step for presses made before the last step lands, before and after a reload", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh");
    const { history } = window;
    const steps: (() => void)[] = [];
    const realBack = history.back.bind(history);
    const realForward = history.forward.bind(history);
    vi.spyOn(history, "back").mockImplementation(() => void steps.push(realBack));
    vi.spyOn(history, "forward").mockImplementation(() => void steps.push(realForward));
    const land = () =>
      act(async () => {
        for (const step of steps.splice(0)) step();
      });
    const back = { key: "[", metaKey: true };
    const forward = { key: "]", metaKey: true };

    window.location.hash = "#today";
    await mount({ views: every, fallback: { kind: "today" } });
    await go({ kind: "security" });
    await go({ kind: "releases" });
    await dispatch(back);
    await dispatch(back);
    expect(steps).toHaveLength(1);
    await land();
    expect(shown()).toBe("#today/security");
    await dispatch(back);
    await land();
    expect(shown()).toBe("#today");
    await dispatch(forward);
    await dispatch(forward);
    expect(steps).toHaveLength(1);
    await land();
    expect(shown()).toBe("#today/security");
    await dispatch(forward);
    await land();
    expect(shown()).toBe("#today/releases");
    await go({ kind: "upstream" });
    await dispatch(back);
    await land();
    expect(shown()).toBe("#today/releases");

    await unmount();
    relaunch();
    await mount({ views: every, fallback: { kind: "today" } });
    expect(shown()).toBe("#today/releases");
    await go({ kind: "environment" });
    await dispatch(back);
    await dispatch(back);
    await land();
    expect(shown()).toBe("#today/releases");
    await dispatch(back);
    expect(steps).toHaveLength(0);
    await dispatch(forward);
    await land();
    expect(shown()).toBe("#today/stack");
    await dispatch(forward);
    expect(steps).toHaveLength(0);
  });

  it("changes nothing while typing in a field, or while Find or Settings is open", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh");
    window.location.hash = "#today";
    await mount({ views: every, fallback: { kind: "today" } });
    await go({ kind: "service", id: "indexer" });
    await go({ kind: "service", id: "indexer", tab: "runs" });
    await act(async () => back());

    const draft = container.querySelector<HTMLInputElement>("input[aria-label=Draft]");
    await act(async () => draft?.focus());
    await press("[", { metaKey: true });
    expect(shown()).toBe("#service/indexer");
    await press("]", { metaKey: true });
    expect(shown()).toBe("#service/indexer");
    await act(async () => draft?.blur());

    await act(async () =>
      container.querySelector<HTMLButtonElement>("button.find-or-ask")?.click(),
    );
    expect(document.querySelector('[role="dialog"][aria-label="Find or ask"]')).not.toBeNull();
    await dispatch({ key: "[", metaKey: true });
    expect(shown()).toBe("#service/indexer");
    await dispatch({ key: "]", metaKey: true });
    expect(shown()).toBe("#service/indexer");
    await dispatch({ key: "k", metaKey: true });
    expect(document.querySelector('[role="dialog"][aria-label="Find or ask"]')).toBeNull();

    await dispatch({ key: ",", metaKey: true });
    expect(document.querySelector('[role="dialog"].settings')).not.toBeNull();
    await dispatch({ key: "[", metaKey: true });
    expect(shown()).toBe("#service/indexer");
    await dispatch({ key: "]", metaKey: true });
    expect(shown()).toBe("#service/indexer");
  });
});

describe("Today's tab", () => {
  it.each([
    { kind: "today", station: "sync" },
    { kind: "today", tab: "forks" },
    { kind: "today", tab: "security" },
    { kind: "today", tab: "stack", range: "7-days" },
    { kind: "today", tab: "releases", month: "2026-10" },
  ] as const)(
    "returns to $tab$station from the sidebar's Today row and Find's Today",
    async (left) => {
      await mount({ views: every, fallback: { kind: "today" } });
      await go(left);
      await go({ kind: "service", id: "indexer" });
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-sidebar-row="today"]')?.click(),
      );
      expect(shown()).toBe(routeHash(left));

      await go({ kind: "service", id: "indexer" });
      await act(async () =>
        container.querySelector<HTMLButtonElement>("button.find-or-ask")?.click(),
      );
      const today = [
        ...document.querySelectorAll<HTMLElement>('[data-group="go-to"] .palette-row'),
      ].find((row) => row.textContent === "Todaypage");
      await act(async () => today?.click());
      expect(shown()).toBe(routeHash(left));
    },
  );
});
