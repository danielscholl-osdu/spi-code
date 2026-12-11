// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../../scripts/watch-generated.mjs";
import { openSelection, setOpenSelection } from "../../app/navigation.js";
import { Shell } from "../../app/Shell.js";
import { createSelectionStore, selectionStore } from "../../panels/selection.js";
import { createWatchStore, watchStore } from "../../store/watch.js";
import { fixtureLoader, installSpi } from "../../test-utils/harness.js";
import { threadStore } from "../../threads/store.js";
import { timedText } from "../../time.js";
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

async function click(selector: string) {
  const target = container.querySelector<HTMLElement>(selector);
  expect(target, `Missing one-click target ${selector}`).not.toBeNull();
  await act(async () => target?.click());
  return target;
}

async function openDetails() {
  const summary = await click(".template-details > summary");
  expect(summary?.closest("details")?.open).toBe(true);
}

const part = (name: string) => container.querySelector(`[data-part="${name}"]`);
const parts = () =>
  [...container.querySelectorAll("[data-part]")].map((node) => node.getAttribute("data-part"));
const popover = () => container.querySelector<HTMLElement>(".popover");

it("renders the engineering reading with verified-on-target, open-PR and rollout tiles", async () => {
  const body = snapshot();
  const reading = body.readings.find(({ anchor }) => anchor.kind === "engineering")?.content;
  expect(reading).toBeTruthy();
  // The merged/adopted fact is not the reading's verified-on-target measure.
  const template = body.briefing.repositories.template;
  if (template) template.figure = "13 of 13";
  await mount(body);
  expect(
    container.querySelector('[data-today-tab="template"][aria-selected="true"]'),
  ).not.toBeNull();
  expect(container.querySelector(".place-in-tab")?.getAttribute("data-place-name")).toBe(
    "Template",
  );
  expect(container.querySelector(".place-headline")?.textContent).toBe(reading?.headline);
  expect(
    container.querySelector(".place-headline")?.textContent?.split(/\s+/).length,
  ).toBeLessThanOrEqual(12);
  expect(
    [...container.querySelectorAll(".place-tile")].map((tile) =>
      ["dt", ".place-tile-value", ".place-tile-counts"].map(
        (selector) => tile.querySelector(selector)?.textContent,
      ),
    ),
  ).toEqual([
    ["Template", "0 of 13", "forks on 7d269b5"],
    ["Template PRs", "13", "open across the forks"],
    ["Rollout", "In progress", "13 forks left to verify"],
  ]);
  expect(container.querySelector(".place-item-title")?.textContent).toBe(
    "Rollout to template 7d269b5",
  );
  expect(container.querySelectorAll(".place-item")).toHaveLength(reading?.items.length ?? 0);
  expect(reading?.folded).toContain("PR #263");
  expect(container.querySelector(".place-folded")).toBeNull();
  expect(container.querySelector("details")?.open).toBe(false);
  expect(
    [".place-in-tab", ".template-own", ".template-details", ".scope-threads"].map(
      (selector) => !!container.querySelector(`.template > ${selector}`),
    ),
  ).toEqual([true, true, true, false]);
  expect(container.querySelector(".template-own")?.nextElementSibling?.className).toBe(
    "template-details",
  );
  expect(container.querySelector(".template-details")?.nextElementSibling).toBeNull();
  expect(container.querySelector(".scope-threads, [data-thread-row]")).toBeNull();
});

it("opens a reading item in the shared popover, leaving the panel closed", async () => {
  const { selection } = await mount();
  await click('.place-item-content[data-selection-id="rollout"]');
  expect(openSelection()).toEqual({ kind: "item", id: "rollout" });
  expect(selection.getState()).toMatchObject({ selected: null, open: false });
  expect(popover()?.querySelector("h3")?.textContent).toMatch(/^13 forks · /);
  expect(container.querySelector<HTMLDetailsElement>(".template-details")?.open).toBe(false);
});

it.each([
  ["November", "snapshot-1106.json"],
  ["October", "snapshot-59d6895.json"],
] as const)(
  "keeps every former Template field one disclosure away in the %s sweep",
  async (_name, fixture) => {
    const body = loadFixture(fixture);
    const fact = body.briefing.repositories.template;
    const rollout = [...body.briefing.focus, ...body.briefing.rest].find(
      ({ id }) => id === "rollout",
    );
    const repository = body.briefing.repositories.rows.find(({ name }) => name === "osdu-spi");
    if (!fact || !rollout || !repository) throw new Error("Recorded Template fields missing");
    await mount(body);
    await openDetails();
    expect(parts()).toEqual(["fact", "rollout", "repository"]);
    const factNode = part("fact")?.querySelector(".inbox-fact");
    expect(factNode?.getAttribute("data-pointer")).toBe("/briefing/repositories/template");
    expect(factNode?.getAttribute("data-tone")).toBe(fact.tone);
    expect(
      [".inbox-fact-label", ".inbox-fact-figure", ".inbox-fact-sub"].map(
        (selector) => factNode?.querySelector(selector)?.textContent,
      ),
    ).toEqual([fact.label, fact.figure, fact.sub]);
    const queue = part("rollout");
    for (const [selector, value] of [
      [".inbox-priority", `P${rollout.rung}`],
      [".inbox-scope", rollout.scope],
      [".inbox-row-title", rollout.title],
      [".inbox-class", rollout.cls],
      [".inbox-sub", rollout.sub],
    ])
      expect(queue?.querySelector(selector ?? "")?.textContent).toBe(value);
    expect(
      [...(queue?.querySelectorAll(".template-detail > div") ?? [])].map((line) => ({
        label: line.querySelector("dt")?.textContent,
        text: line.querySelector("dd")?.textContent,
      })),
    ).toEqual(
      rollout.more?.map(({ label, text }) => ({ label, text: timedText(text, { hint: false }) })),
    );
    const repoNode = part("repository");
    expect(repoNode?.querySelector(".inbox-section-count")?.textContent).toBe(repository.name);
    expect(repoNode?.querySelector(".template-repo-title")?.textContent).toBe(repository.title);
    expect(repoNode?.querySelector(".template-repo-title")?.getAttribute("data-tone")).toBe(
      repository.tone,
    );
    expect(repoNode?.querySelector(".template-repo-lead .template-line-sub")?.textContent).toBe(
      repository.sub,
    );
    expect(repoNode?.querySelector(".template-note")?.textContent).toBe(repository.note);
    const sections = repoNode?.querySelectorAll(".template-repo-section");
    expect(sections).toHaveLength(repository.sections.length);
    for (const [sectionIndex, section] of repository.sections.entries()) {
      const sectionNode = sections?.[sectionIndex];
      expect(sectionNode?.getAttribute("data-weight")).toBe(section.weight ?? null);
      expect(sectionNode?.querySelector("h3")?.textContent).toBe(
        `${section.title} ${section.count}${section.rest ?? ""}`,
      );
      const lines = sectionNode?.querySelectorAll(".template-lines li");
      expect(lines).toHaveLength(section.lines.length);
      for (const [index, line] of section.lines.entries()) {
        expect(lines?.[index]?.getAttribute("data-tone")).toBe(line.tone);
        expect(lines?.[index]?.getAttribute("data-upstream")).toBe(line.upstream ? "true" : null);
        expect(lines?.[index]?.querySelector(".template-line-tag")?.textContent).toBe(line.tag);
        expect(lines?.[index]?.querySelector(".template-line-text")?.textContent).toBe(line.text);
        expect(lines?.[index]?.querySelector(".template-line-sub")?.textContent).toBe(line.sub);
      }
    }
  },
);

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

it("omits missing facts, rollout details and empty sections", async () => {
  const body = snapshot();
  delete body.briefing.repositories.template;
  const rollout = body.briefing.focus.find(({ id }) => id === "rollout");
  if (!rollout) throw new Error("Recorded rollout missing");
  rollout.more = undefined;
  const repo = body.briefing.repositories.rows.find(({ name }) => name === "osdu-spi");
  if (!repo) throw new Error("Recorded template repository missing");
  repo.sections = [
    { title: "Empty", count: "0", lines: [] },
    {
      title: "Issues",
      count: "1",
      lines: [{ tag: "bug", tone: "neutral", text: "No id", sub: "opened 1d ago" }],
    },
  ];
  await mount(body);
  await openDetails();
  expect(parts()).toEqual(["rollout", "repository"]);
  expect(container.querySelector(".template-detail")).toBeNull();
  expect(container.querySelectorAll(".template-repo-section")).toHaveLength(1);
  const line = container.querySelector(".template-lines li");
  expect(line?.textContent).toBe("bugNo idopened 1d ago");
});

it("opens Template through its existing route and its repository's popover", async () => {
  const body = snapshot();
  watchStore.setState({ snapshot: { cursor: body.cursor, body } });
  window.location.hash = "#template";
  await render(<Shell />);
  expect(container.querySelector("main h1")?.textContent).toBe("Today");
  expect(
    container.querySelector('main [data-today-tab="template"]')?.getAttribute("aria-selected"),
  ).toBe("true");
  await openDetails();
  await click('[data-part="repository"] .template-repo-lead');
  expect(container.querySelectorAll(".popover")).toHaveLength(1);
  expect(selectionStore.getState()).toMatchObject({ selected: null, open: false });
});

it("opens Details for what is open inside it, and leaves it closed for what the place shows", async () => {
  const body = snapshot();
  await mount(body);
  const details = container.querySelector<HTMLDetailsElement>(".template-details");
  await act(async () => setOpenSelection({ kind: "item", id: "rollout" }));
  expect(
    container.querySelector('.place-item[data-item-id="rollout"]')?.hasAttribute("data-selected"),
  ).toBe(true);
  expect(details?.open).toBe(false);
  expect(popover()).not.toBeNull();
  const repo = body.briefing.repositories.rows.find(({ name }) => name === "osdu-spi");
  if (!repo) throw new Error("Recorded template repository missing");
  await act(async () => setOpenSelection({ kind: "item", id: repo.id }));
  expect(details?.open).toBe(true);
  expect(container.querySelector(".template-repo-lead")?.getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(popover()?.querySelector("h3")?.textContent).toBe(repo.title);
});

it("opens a reading item as its own reading, never as another kind sharing its id", async () => {
  const body = snapshot();
  const queued = body.briefing.focus.find(({ id }) => id === "rollout");
  if (!queued) throw new Error("Recorded rollout missing");
  queued.id = "queued-rollout";
  const repo = body.briefing.repositories.rows.find(({ name }) => name === "osdu-spi");
  if (!repo) throw new Error("Recorded template repository missing");
  repo.id = "rollout";
  const item = body.readings
    .find(({ anchor }) => anchor.kind === "engineering")
    ?.content?.items.find(({ id }) => id === "rollout");
  await mount(ViewSnapshotSchema.parse(body));
  await click('.place-item-content[data-selection-id="rollout"]');
  expect(item).toBeDefined();
  expect(popover()?.querySelector("h3")?.textContent).not.toBe(repo.title);
  expect(container.querySelector<HTMLDetailsElement>(".template-details")?.open).toBe(false);
});

it("opens Details when the open rollout is reachable only inside it", async () => {
  const body = snapshot();
  const reading = body.readings.find(({ anchor }) => anchor.kind === "engineering")?.content;
  if (!reading) throw new Error("Recorded engineering reading missing");
  reading.items = reading.items.filter(({ id }) => id !== "rollout");
  await mount(ViewSnapshotSchema.parse(body));
  await act(async () => setOpenSelection({ kind: "item", id: "rollout" }));
  const details = container.querySelector<HTMLDetailsElement>(".template-details");
  expect(container.querySelector('.place-in-tab [data-selection-id="rollout"]')).toBeNull();
  expect(details?.open).toBe(true);
  expect(details?.querySelector('[data-opens="item~rollout"]')?.getAttribute("aria-expanded")).toBe(
    "true",
  );
});

const RELEASE_309 = "https://github.com/Azure/osdu-spi/pull/309";

/** osdu-spi's own release row, holding #309 as core read it on 8 Dec. */
function with309(body: ViewSnapshot = snapshot()) {
  const cause = body.briefing.today?.causes?.rows.find(({ id }) => id === "release:Azure/osdu-spi");
  const object = cause?.forks[0]?.objects[0];
  if (!cause || !object) throw new Error("6 Nov holds osdu-spi's release PR on its own row");
  Object.assign(object, { id: RELEASE_309, url: RELEASE_309, label: "PR #309" });
  cause.detail = "chore: release 2.1.0";
  const reading = body.readings.find(({ anchor }) => anchor.kind === "engineering")?.content;
  if (!reading) throw new Error("6 Nov has the engineering reading");
  reading.folded = "On osdu-spi: PR #309 chore: release 2.1.0 · review required.";
  return { body, cause, reading };
}

/** Every row on the Template tab that draws osdu-spi's #309: its folded line or a row holding it. */
const drawing309 = () =>
  [
    ...container.querySelectorAll<HTMLElement>(".template .place-folded, .template .yours-row"),
  ].filter((row) => row.textContent?.includes("PR #309") || holding(RELEASE_309).includes(row));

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
  "draws osdu-spi's release PR #309 once, in Backlog where core put it, on %s",
  async (_name, tab, table) => {
    const { body, cause } = with309();
    await mount(body, tab);
    const rows = [
      ...container.querySelectorAll<HTMLElement>(`${table} .yours-row[data-cause]`),
    ].filter(({ dataset }) => dataset.repository === "Azure/osdu-spi");
    expect(rows.map(({ dataset }) => dataset.row)).toEqual([cause.id]);
    expect(rows[0]?.closest("[data-section]")?.getAttribute("data-section")).toBe("can-wait");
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
          (link) => rows[0]?.contains(link) || rows[0]?.nextElementSibling?.contains(link),
        ),
      ).toBe(true);
    }
    if (tab === "template") expect(drawing309()).toEqual(holding(RELEASE_309));
    if (tab === "template")
      expect(
        [...container.querySelectorAll<HTMLElement>(".template-own .yours-row[data-cause]")].every(
          ({ dataset }) => dataset.repository === "Azure/osdu-spi",
        ),
      ).toBe(true);
  },
);

it("keeps osdu-spi's PRs in the folded line where no row on the tab holds them", async () => {
  const { body, reading } = with309();
  reading.folded = `3 more. On osdu-spi: PR #309 chore: release 2.1.0 · review required; PR #300 docs: notes · draft.`;
  const causes = body.briefing.today?.causes;
  if (!causes) throw new Error("6 Nov has Backlog causes");
  await mount(body);
  expect(container.querySelector(".place-folded")?.textContent).toBe(
    "3 more. On osdu-spi: PR #300 docs: notes · draft.",
  );
  causes.rows = causes.rows.filter(({ id }) => id !== "release:Azure/osdu-spi");
  await mount(ViewSnapshotSchema.parse(body));
  expect(container.querySelector(".place-folded")?.textContent).toBe(reading.folded);
  expect(drawing309().map(({ className }) => className)).toEqual(["place-folded"]);
});

it("draws a request a thread opened on osdu-spi dashed here and on Overview, then hands its marker to the row that holds it", async () => {
  const { body: swept, cause } = with309();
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
  const row = own()?.querySelector<HTMLElement>(`.yours-row[data-row="${cause.id}"]`);
  await act(async () => row?.querySelector<HTMLElement>(".yours-what button")?.click());
  expect(marks(row?.nextElementSibling)).toEqual({ pending: 0, owned: 1 });
  expect(marks(container)).toEqual({ pending: 0, owned: 1 });
});
