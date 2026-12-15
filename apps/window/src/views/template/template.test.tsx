// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { setOpenSelection } from "../../app/navigation.js";
import { Shell } from "../../app/Shell.js";
import { createSelectionStore, selectionStore } from "../../panels/selection.js";
import { createWatchStore, watchStore } from "../../store/watch.js";
import { fixtureLoader, installSpi } from "../../test-utils/harness.js";
import { threadStore } from "../../threads/store.js";
import Today from "../today/index.js";

const loadFixture = fixtureLoader(readFixture);
const snapshot = () => loadFixture("snapshot-1106.json");
const previous = watchStore.getState();
const threadsBefore = threadStore.getState();
let harness: ReturnType<typeof installSpi>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.location.hash = "";
  harness = installSpi({ openExternal: async () => true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => setOpenSelection(null));
  await act(async () => root.unmount());
  container.remove();
  selectionStore.getState().clear();
  watchStore.setState(previous);
  threadStore.setState(threadsBefore, true);
  harness.restore();
  window.location.hash = "";
});

async function render(node: ReactNode) {
  await act(async () => root.render(node));
}

async function mount(body: ViewSnapshot = snapshot(), tab: "template" | "overview" = "template") {
  const selection = createSelectionStore({ postMessage: vi.fn() });
  const store = createWatchStore(vi.fn(), selection);
  store.setState({ snapshot: { cursor: body.cursor, body } });
  await render(<Today store={store} {...(tab === "template" ? { tab } : {})} />);
  return { store, selection };
}

it("draws the tab in Stack's form: no tiles, reading items, folded line, Details or thread list", async () => {
  const body = snapshot();
  const reading = body.readings.find(({ anchor }) => anchor.kind === "engineering")?.content;
  expect(reading?.items.length).toBeGreaterThan(0);
  expect(reading?.folded).toBeNull();
  await mount(body);
  expect(
    container.querySelector('[data-today-tab="template"][aria-selected="true"]'),
  ).not.toBeNull();
  expect(container.querySelector(".place-in-tab")?.getAttribute("data-place-name")).toBe(
    "Template",
  );
  expect(
    container.querySelector(".place-tile, .place-item, .place-folded, .place-headline, details"),
  ).toBeNull();
  expect(
    [".place-in-tab", ".template-own", ".scope-threads"].map(
      (selector) => !!container.querySelector(`.template > ${selector}`),
    ),
  ).toEqual([true, true, false]);
  expect(container.querySelector(".place-in-tab .template-cards")).not.toBeNull();
  expect(container.querySelector(".template-own")?.nextElementSibling).toBeNull();
  expect(container.querySelector(".scope-threads, [data-thread-row]")).toBeNull();
});

it("omits empty and unshipped parts, including before the first sweep", async () => {
  await render(<Today store={createWatchStore(vi.fn())} tab="template" />);
  expect(container.querySelector(".place-before-sweep")?.textContent).toBe(
    "Template opens after the first sweep.",
  );
  expect(container.querySelector(".place-reading, details, [data-part]")).toBeNull();
  const empty = snapshot();
  empty.readings = [];
  delete empty.briefing.repositories.template;
  empty.briefing.focus = [];
  empty.briefing.rest = [];
  empty.briefing.repositories.rows = [];
  empty.briefing.repositories.facts = [];
  for (const place of empty.briefing.places ?? []) delete place.visual;
  await mount(empty);
  expect(container.querySelector(".template :is(.place-reading, details, [data-part])")).toBeNull();
  expect(container.querySelector(".template")?.textContent).not.toMatch(
    /composer|not available yet|gate 3/,
  );
});

it("opens Template through its existing route", async () => {
  const body = snapshot();
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  window.location.hash = "#template";
  await render(<Shell />);
  expect(container.querySelector("main h1")?.textContent).toBe("Today");
  expect(
    container.querySelector('main [data-today-tab="template"]')?.getAttribute("aria-selected"),
  ).toBe("true");
  expect(container.querySelector(".template .template-cards")).not.toBeNull();
  expect(container.querySelectorAll(".popover")).toHaveLength(0);
  expect(selectionStore.getState()).toMatchObject({ selected: null, open: false });
});

const RELEASE_309 = "https://github.com/Azure/osdu-spi/pull/309";

/** osdu-spi's own release row, holding #309 as core read it on 8 Dec. */
function with309(body: ViewSnapshot = snapshot()) {
  const text = JSON.stringify(body)
    .replaceAll("template-pr:263", "template-pr:309")
    .replaceAll("https://github.com/Azure/osdu-spi/pull/263", RELEASE_309)
    .replaceAll("PR #263", "PR #309")
    .replaceAll("release 1.5.0", "release 2.1.0");
  body = JSON.parse(text);
  const line = body.briefing.lines?.find((entry) =>
    entry.members.some(({ subject }) => subject === RELEASE_309),
  );
  if (!line) throw new Error("6 Nov holds osdu-spi's release PR in To do");
  const reading = body.readings.find(({ anchor }) => anchor.kind === "engineering")?.content;
  if (!reading) throw new Error("6 Nov has the engineering reading");
  reading.folded = "On osdu-spi: PR #309 chore: release 2.1.0 · review required.";
  return { body, line, reading };
}

/** Every row on the Template tab that draws osdu-spi's #309. */
const drawing309 = () =>
  [...container.querySelectorAll<HTMLElement>(".template :is(.yours-row, .place-folded)")].filter(
    (row) => row.textContent?.includes("PR #309") || holding(RELEASE_309).includes(row),
  );

const holding = (url: string) =>
  [...container.querySelectorAll<HTMLElement>(".yours-row")].filter(
    (row) =>
      row.querySelector(`[href="${url}"]`) ||
      (row.dataset.cause &&
        row.nextElementSibling?.matches(".yours-body") &&
        row.nextElementSibling.querySelector(`[href="${url}"]`)),
  );

it.each([
  ["the Template tab", "template", ".template-own"],
  ["Overview", "overview", ".today-table"],
] as const)(
  "draws osdu-spi's release PR #309 once in To do on %s and raises that tab's chip once",
  async (_name, tab, table) => {
    const { body, line } = with309();
    const without = structuredClone(body);
    without.briefing.lines = without.briefing.lines?.filter(({ id }) => id !== line.id);
    const chip = () =>
      container
        .querySelector(`[data-today-tab="${tab === "overview" ? "yours" : "template"}"]`)
        ?.querySelectorAll<HTMLElement>(".today-tab-count");
    const todoCount = () =>
      Number.parseInt(
        [...(chip() ?? [])].find(({ textContent }) => textContent?.includes("to do"))
          ?.textContent ?? "0",
        10,
      );
    await mount(without, tab);
    const before = todoCount();
    await mount(body, tab);
    expect(todoCount()).toBe(before + 1);
    const rows = holding(RELEASE_309).filter((row) => row.closest(table));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.closest("[data-section]")?.getAttribute("data-section")).toBe("waiting");
    await act(async () => rows[0]?.querySelector<HTMLElement>(".yours-what button")?.click());
    expect(holding(RELEASE_309)).toHaveLength(1);
    const links = [...container.querySelectorAll(`[href="${RELEASE_309}"]`)];
    if (tab === "overview") expect(links).toHaveLength(1);
    else {
      expect(rows[0]?.querySelector(".yours-open .kit-link")?.getAttribute("href")).toBe(
        RELEASE_309,
      );
      expect(
        links.every(
          (link) =>
            rows[0]?.contains(link) ||
            rows[0]?.nextElementSibling?.contains(link) ||
            link.closest('.template-next .todo-row[data-kind="release"]'),
        ),
      ).toBe(true);
    }
    if (tab === "template") expect(drawing309()).toEqual(holding(RELEASE_309));
  },
);

it("draws a request a thread opened on osdu-spi dashed here and on Overview, then hands its marker to the row that holds it", async () => {
  const { body: swept, line } = with309();
  const unswept: ViewSnapshot = JSON.parse(JSON.stringify(swept), (_key, value) =>
    value === RELEASE_309 ? "https://github.com/Azure/osdu-spi/pull/1309" : value,
  );
  const thread = (id: string, repository: string, requestNumber: number, url: string) => ({
    id,
    thread: {
      scope: "template",
      title: `Thread ${id}`,
      request: { forge: "github" as const, repository, requestNumber, url },
    },
    status: "Open" as const,
    sequence: 1,
    updatedAt: 1,
    activeAt: 1,
    settledAt: null,
    unread: false,
  });
  const stack = "https://github.com/Azure/osdu-spi-stack/pull/9530";
  threadStore.setState({
    threads: [
      thread("release", "Azure/osdu-spi", 309, RELEASE_309),
      thread("stack", "Azure/osdu-spi-stack", 9530, stack),
    ],
  });
  const marks = (scope: ParentNode | null | undefined, url = RELEASE_309) => ({
    pending: scope?.querySelectorAll(`[data-state="pending"][data-request="${url}"]`).length ?? 0,
    owned: scope?.querySelectorAll(`[data-state="owned"][data-request="${url}"]`).length ?? 0,
  });
  const own = () => container.querySelector(".template-own");
  await mount(unswept, "overview");
  expect(marks(container.querySelector('[data-section="pending"]'))).toEqual({
    pending: 1,
    owned: 0,
  });
  expect(marks(container, stack)).toEqual({ pending: 1, owned: 0 });
  const { store } = await mount(unswept);
  expect(marks(own()?.querySelector('[data-section="pending"]'))).toEqual({ pending: 1, owned: 0 });
  expect(marks(own(), stack)).toEqual({ pending: 0, owned: 0 });
  await act(async () => store.setState({ snapshot: { cursor: swept.cursor + 1, body: swept } }));
  expect(own()?.querySelector('[data-section="pending"]')).toBeNull();
  const row = own()?.querySelector<HTMLElement>(`.yours-row[data-line-id="${line.id}"]`);
  await act(async () => row?.querySelector<HTMLElement>(".yours-what button")?.click());
  expect(marks(row)).toEqual({ pending: 0, owned: 1 });
  expect(marks(container)).toEqual({ pending: 0, owned: 1 });
});
