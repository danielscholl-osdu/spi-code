// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readGenerated } from "../../../../../scripts/watch-generated.mjs";
import {
  navigate,
  parseRoute,
  type Registry,
  relaunch,
  setOpenSelection,
  useNavigation,
} from "../../app/navigation.js";
import {
  createTitleStore,
  TitleEnd,
  TitleProvider,
  TitleRow,
  type TitleStore,
} from "../../app/title-row.js";
import { buildPaletteGroups } from "../../palette/palette.logic.js";
import { createSelectionStore } from "../../panels/selection.js";
import { PINS_STORAGE_KEY, readPins, SEED_PINS } from "../../store/pins.js";
import { createWatchStore } from "../../store/watch.js";
import { threadStore } from "../../threads/store.js";
import { when } from "../../time.js";
import nov16 from "../today/snapshot-1116.json?raw";
import ServicePage from "./index.js";

const sixteenth = () => ViewSnapshotSchema.parse(JSON.parse(nov16));
const current = () =>
  ViewSnapshotSchema.parse(JSON.parse(readGenerated("service/snapshot-1116.json")));

let container: HTMLElement;
let unmount = async () => {};

function Routed({ registry }: { registry: Registry }) {
  const { route } = useNavigation(registry);
  return <div data-route={route.kind}>{registry.views[route.kind]?.(route as never)}</div>;
}

async function mount(body: ViewSnapshot, hash: string, titles?: TitleStore) {
  window.location.hash = hash;
  const watch = createWatchStore(vi.fn(), createSelectionStore({ postMessage: vi.fn() }));
  watch.setState({ snapshot: { cursor: body.cursor, body } });
  const registry: Registry = {
    views: {
      today: () => <p data-today="">Today</p>,
      evidence: () => <p data-evidence="">Evidence</p>,
      service: (route) => (
        <ServicePage id={route.id} tab={route.tab} row={route.row} store={watch} />
      ),
    },
    fallback: { kind: "today" },
  };
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <TitleProvider value={titles ?? null}>
        {titles && (
          <>
            <div className="centre-title">
              <TitleRow store={titles} fallback="" />
            </div>
            <div className="centre-end">
              <TitleEnd store={titles} />
            </div>
          </>
        )}
        <Routed registry={registry} />
      </TitleProvider>,
    ),
  );
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return (next: ViewSnapshot) =>
    act(async () => watch.setState({ snapshot: { cursor: next.cursor, body: next } }));
}

const $ = <T extends Element = HTMLElement>(selector: string) =>
  container.querySelector<T>(selector);
const click = (selector: string) => act(async () => $(selector)?.click());
const openRow = () => $("[data-row][data-open]")?.getAttribute("data-row");
const head = (row: string) => $(`[data-row="${row}"] :is(.yours-head-button, .service-row-head)`);

beforeEach(() => {
  window.location.hash = "";
});

const initialThreadState = threadStore.getState();
afterEach(async () => {
  await unmount();
  threadStore.setState(initialThreadState, true);
  await act(async () => setOpenSelection(null));
  window.location.hash = "";
  localStorage.removeItem(PINS_STORAGE_KEY);
  relaunch();
});

it("opens a station's row and a door's row on Overview with focus on it", async () => {
  await mount(current(), "#service/search");
  expect(openRow()).toBeUndefined();

  await click('[data-station="upstream"] .fleet-hit');
  expect(parseRoute(window.location.hash)).toEqual({
    kind: "service",
    id: "search",
    tab: "overview",
    row: "sync-run:search",
  });
  expect(openRow()).toBe("sync-run:search");
  expect(document.activeElement).toBe(head("sync-run:search"));
  expect(head("sync-run:search")?.getAttribute("aria-expanded")).toBe("true");
  expect($(".upstream-opened")?.textContent).toContain("Sync Upstream failed");

  const door = "can:repositories:https://github.com/Azure/osdu-spi-search/pull/68";
  await click('[data-door="dependabot"] .fleet-hit');
  expect(openRow()).toBe(door);
  expect(document.activeElement).toBe(head(door));

  const again = $<HTMLAnchorElement>('[data-door="dependabot"] .fleet-hit');
  again?.focus();
  const scrolled = vi.fn();
  const row = $(`li[data-row="${door}"]`);
  if (row) row.scrollIntoView = scrolled;
  await act(async () => again?.click());
  expect(openRow()).toBe(door);
  expect(document.activeElement).toBe(head(door));
  expect(scrolled).toHaveBeenCalled();
});

it("opens the tab and the row a route names, and closes the row back to the tab", async () => {
  await mount(current(), "#service/search/overview/gate2%3Asearch");
  expect($('[role="tab"][aria-selected="true"]')?.dataset.tab).toBe("overview");
  expect(openRow()).toBe("gate2:search");

  await click('[data-row="gate2:search"] .yours-head-button');
  expect(openRow()).toBeUndefined();
  expect(parseRoute(window.location.hash)).toEqual({
    kind: "service",
    id: "search",
    tab: "overview",
  });

  await act(async () => navigate({ kind: "service", id: "search", tab: "unknown", row: "x" }));
  expect($('[role="tab"][aria-selected="true"]')?.dataset.tab).toBe("overview");
  expect(openRow()).toBeUndefined();
});

it("still opens the service page on Overview from a link that names only the service", async () => {
  await mount(current(), "#today");
  expect($("[data-today]")).not.toBeNull();
  await act(async () => navigate({ kind: "service", id: "indexer" }));
  expect($('[data-view-pane="service"]')?.getAttribute("aria-label")).toBe("indexer");
  expect($('[role="tab"][aria-selected="true"]')?.dataset.tab).toBe("overview");
  expect($('[data-section="blocked"]')).not.toBeNull();
});

it("puts the pin control at the top row's end", async () => {
  const titles = createTitleStore();
  await mount(sixteenth(), "#service/search", titles);
  const control = () => $<HTMLButtonElement>(".centre-end > .pin-control");
  expect($(".centre-title h1")?.textContent).toBe("search");
  await act(async () => control()?.click());
  expect(readPins()).toEqual([...SEED_PINS, "search"]);
  await act(async () => control()?.click());
  expect(readPins()).toEqual(SEED_PINS);
});

it("filters Merged to merged PRs and gives only Waiting on you gates an amber tone", async () => {
  const body = sixteenth();
  await mount(body, "#service/search/pulls");
  const service = body.services?.find(({ service }) => service === "search");
  const waiting = new Set(
    service?.home?.overview
      .filter(({ section }) => section === "waiting")
      .map((row) => row.links[0]?.url),
  );
  const visible = () => [...container.querySelectorAll<HTMLElement>("[data-work=pr] li[data-row]")];
  const amber = visible().filter((row) => row.querySelector('[data-tone="warning"]'));
  expect(amber.map(({ dataset }) => dataset.row)).toEqual(["77", "76"]);
  expect(amber.every((row) => waiting.has(row.querySelector("a")?.href))).toBe(true);
  expect($('li[data-row="71"] [data-tone="error"]')).not.toBeNull();

  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent?.startsWith("Merged "))
      ?.click(),
  );
  const merged = service?.work?.pulls.rows
    .filter(({ state }) => state === "merged")
    .map(({ number }) => String(number));
  expect(visible().map(({ dataset }) => dataset.row)).toEqual(merged);
  expect($('li[data-row="81"]')).toBeNull();
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "All")
      ?.click(),
  );
  expect($('li[data-row="81"]')).not.toBeNull();
});

it("draws a thread's PR dashed on the place before a sweep holds it, then solid and owned once", async () => {
  const swept = sixteenth();
  const pr = swept.services
    ?.find(({ service }) => service === "search")
    ?.work?.pulls.rows.find(({ state }) => state === "open");
  if (!pr) throw new Error("Fixture needs an open PR on search");
  const unswept: ViewSnapshot = JSON.parse(JSON.stringify(swept), (_key, value) =>
    value === pr.url ? pr.url.replace(/\d+\/?$/, "1$&") : value,
  );
  const request = (url: string, forge: "github" | "gitlab") => ({
    id: `thread-${forge}`,
    thread: {
      scope: "search",
      title: "Fix the request",
      request: { forge, repository: "fixture/repository", requestNumber: pr.number, url },
    },
    status: "Open" as const,
    sequence: 1,
    updatedAt: 1,
    settledAt: null,
    done: false,
  });
  const mr = "https://gitlab.example.test/fixture/upstream/-/merge_requests/9";
  threadStore.setState({ threads: [request(pr.url, "github"), request(mr, "gitlab")] });
  const marks = (url: string) => ({
    pending: container.querySelectorAll(`[data-state="pending"][data-request="${url}"]`).length,
    owned: container.querySelectorAll(`[data-state="owned"][data-request="${url}"]`).length,
  });

  const swap = await mount(unswept, "#service/search/pulls");
  expect(marks(pr.url)).toEqual({ pending: 1, owned: 0 });
  expect(marks(mr)).toEqual({ pending: 0, owned: 0 });
  expect($(`[data-request="${pr.url}"]`)?.textContent).toContain("pending · not yet in a sweep");
  await swap(swept);
  expect(marks(pr.url)).toEqual({ pending: 0, owned: 1 });
  expect($(`li[data-row="${pr.number}"] [data-state="owned"]`)).not.toBeNull();

  await act(async () => navigate({ kind: "service", id: "search", tab: "upstream" }));
  expect(marks(mr)).toEqual({ pending: 1, owned: 0 });
});

const requestThread = (url: string, forge: "github" | "gitlab", requestNumber: number) => ({
  id: `thread-${forge}`,
  thread: {
    scope: "search",
    title: "Fix the request",
    request: { forge, repository: "fixture/repository", requestNumber, url },
  },
  status: "Open" as const,
  sequence: 1,
  updatedAt: 1,
  settledAt: null,
  done: false,
});
const requestMarks = (url: string) => ({
  pending: container.querySelectorAll(`[data-state="pending"][data-request="${url}"]`).length,
  owned: container.querySelectorAll(`[data-state="owned"][data-request="${url}"]`).length,
});

it("keeps a thread's PR pending when only another PR's title spells its URL", async () => {
  const snapshot = sixteenth();
  const rows = snapshot.services?.find(({ service }) => service === "search")?.work?.pulls.rows;
  const other = rows?.find(({ state }) => state === "open");
  if (!other) throw new Error("Fixture needs an open PR on search");
  const url = "https://github.com/Azure/osdu-spi-search/pull/171";
  other.title = url;
  threadStore.setState({ threads: [requestThread(url, "github", 171)] });
  await mount(snapshot, "#service/search/pulls");
  expect(requestMarks(url)).toEqual({ pending: 1, owned: 0 });
});

it.each([
  ["a trailing slash", "pulls", "https://github.com/Azure/osdu-spi-search/pull/71/"],
  ["an uppercase host", "pulls", "https://GITHUB.COM/Azure/osdu-spi-search/pull/71"],
  [
    "GitLab's route without /-/",
    "upstream",
    "https://community.opengroup.org/osdu/platform/system/search-service/merge_requests/910",
  ],
] as const)(
  "marks a thread's request owned when the sweep spells its URL with %s",
  async (_, tab, spelled) => {
    const snapshot = sixteenth();
    const canonical = {
      pulls: "https://github.com/Azure/osdu-spi-search/pull/71",
      upstream:
        "https://community.opengroup.org/osdu/platform/system/search-service/-/merge_requests/910",
    }[tab];
    const respelled: ViewSnapshot = JSON.parse(JSON.stringify(snapshot), (_key, value) =>
      value === canonical ? spelled : value,
    );
    const forge = tab === "pulls" ? "github" : "gitlab";
    threadStore.setState({
      threads: [requestThread(canonical, forge, tab === "pulls" ? 71 : 910)],
    });
    await mount(respelled, `#service/search/${tab}`);
    expect(requestMarks(canonical)).toEqual({ pending: 0, owned: 0 });
    expect(requestMarks(spelled)).toEqual({ pending: 0, owned: 1 });
  },
);

it("shows a proven tracking issue only under All and keeps its companion on the PR", async () => {
  await mount(sixteenth(), "#service/search/issues");
  expect($('li[data-row="78"]')).toBeNull();
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "All")
      ?.click(),
  );
  expect($('li[data-row="78"]')?.textContent).toContain("tracks PR #77");
  await act(async () => navigate({ kind: "service", id: "search", tab: "pulls" }));
  expect($('li[data-row="77"] a[data-kind="issue"]')?.getAttribute("href")).toBe(
    "https://github.com/Azure/osdu-spi-search/issues/78",
  );
});

it("keeps the work-list filter and query when toggling from a deep-linked PR", async () => {
  await mount(sixteenth(), "#service/search/pulls/77");
  const button = (name: string) =>
    [...container.querySelectorAll(".work-filters button")].find(
      (entry) => entry.textContent === name,
    ) as HTMLButtonElement;
  await act(async () => button("All").click());
  const input = $<HTMLInputElement>(".work-filters input");
  if (!input) throw new Error("Missing Pull requests filter");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      input,
      "osdu-spi-automation",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => $<HTMLButtonElement>('li[data-row="76"] .service-row-head')?.click());
  expect($('li[data-row="76"][data-open]')).not.toBeNull();
  expect(button("All").getAttribute("aria-pressed")).toBe("true");
  expect($<HTMLInputElement>(".work-filters input")?.value).toBe("osdu-spi-automation");
  expect($('li[data-row="71"]')).toBeNull();
});

const serviceOf = (body: ViewSnapshot, id: string) => {
  const service = body.services?.find(({ service }) => service === id);
  if (!service?.home || !service.work) throw new Error(`${id} has no home`);
  return { home: service.home, work: service.work };
};
const chip = (tab: string) => $(`[data-tab="${tab}"] .service-tab-count`)?.textContent;

it("draws a failed read's retained rows under the not-read line, with the mark on the chip", async () => {
  const at = "2026-11-16T07:38:00.000Z";
  const body = sixteenth();
  const { work } = serviceOf(body, "search");
  Object.assign(work.pulls, { read: false, at });
  const count = work.pulls.count;
  expect(count).toBeGreaterThan(0);
  await mount(body, "#service/search/pulls");
  const line = $("[data-work=pr] .service-list-unread");
  expect(line?.textContent).toBe(
    `⌀ Pull requests not read. Showing the read from ${when(at, { now: Date.now() })}. Evidence ›`,
  );
  const rows = [...container.querySelectorAll("[data-work=pr] li[data-row]")];
  expect(rows.length).toBeGreaterThan(0);
  expect(line?.compareDocumentPosition(rows[0] as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(chip("pulls")).toBe(`${count} ⌀`);
  const find = buildPaletteGroups(body)
    .flatMap(({ items }) => items)
    .flatMap((item) => item.children?.items ?? [])
    .find(({ value }) => value === "on:search:pulls");
  expect(find?.count).toBe(count);
  await unmount();

  delete work.pulls.at;
  await mount(body, "#service/search/pulls");
  expect($("[data-work=pr] .service-list-unread")?.textContent).toBe(
    "⌀ Pull requests not read. Evidence ›",
  );

  Object.assign(work.pulls, { count: null, partial: true });
  await unmount();
  await mount(body, "#service/search/pulls");
  expect(chip("pulls")).toBe("⌀");
  expect($("[data-work=pr] .service-list-unread")).not.toBeNull();
});

it("keeps the mark and the not-read line on a failed tab whose retained list holds no rows", async () => {
  const at = "2026-11-16T07:38:00.000Z";
  const body = sixteenth();
  const { work } = serviceOf(body, "search");
  Object.assign(work.issues, { read: false, at, count: 0, partial: false, rows: [] });
  await mount(body, "#service/search/issues");
  expect(chip("issues")).toBe("0 ⌀");
  const find = buildPaletteGroups(body)
    .flatMap(({ items }) => items)
    .flatMap((item) => item.children?.items ?? [])
    .find(({ value }) => value === "on:search:issues");
  expect(find?.count === undefined || typeof find.count === "number").toBe(true);
  await unmount();

  Object.assign(work.issues, { count: null, partial: true });
  await mount(body, "#service/search/issues");
  expect(chip("issues")).toBe("⌀");
  expect($("[data-work=issue] .service-list-unread")?.textContent).toBe(
    `⌀ Issues not read. Showing the read from ${when(at, { now: Date.now() })}. Evidence ›`,
  );
});

it("reads a failed tab with nothing retained as it did before", async () => {
  const body = sixteenth();
  const { work } = serviceOf(body, "search");
  Object.assign(work.issues, { read: false, count: null, partial: false, rows: [] });
  await mount(body, "#service/search/issues");
  expect($("[data-work=issue] .service-list-unread")).toBeNull();
  expect($("[data-work=issue]")?.textContent).toContain("⌀ Open issues were not read.");
  expect(chip("issues")).toBe("⌀");
});

it("folds Shared work and Can wait to one focusable line each that opens its rows", async () => {
  await mount(sixteenth(), "#service/indexer");
  const release = () =>
    act(async () =>
      navigate({
        kind: "service",
        id: "indexer",
        tab: "overview",
        row: "can:releases:https://github.com/Azure/osdu-spi-indexer/pull/33",
      }),
    );
  const folds = [...container.querySelectorAll<HTMLButtonElement>(".service-fold-head")];
  expect(folds.map((fold) => fold.textContent)).toEqual([
    "Shared work · 23 upstream provider changes to port · Counted on Upstream▸",
    expect.stringMatching(/^Can wait 7 · Alert · PR #33 · Issue #63 · /),
  ]);
  expect(folds.map((fold) => fold.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
  expect($('[data-section="can-wait"] li[data-row]')).toBeNull();
  await act(async () => folds[1]?.click());
  expect(folds[1]?.getAttribute("aria-expanded")).toBe("true");
  expect(
    container.querySelectorAll('.service-fold[data-section="can-wait"] li[data-row]'),
  ).toHaveLength(7);

  await release();
  expect(openRow()).toBe("can:releases:https://github.com/Azure/osdu-spi-indexer/pull/33");

  await click('.service-fold[data-section="can-wait"] .service-fold-head');
  expect(openRow()).toBeUndefined();
  expect(
    $('.service-fold[data-section="can-wait"] .service-fold-head')?.getAttribute("aria-expanded"),
  ).toBe("false");
  await release();
  expect(openRow()).toBe("can:releases:https://github.com/Azure/osdu-spi-indexer/pull/33");
});
