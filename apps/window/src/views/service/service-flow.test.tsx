// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ServiceCellId, type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import recorded from "../../../../../fixtures/watch/snapshot-1106.json?raw";
import { readGenerated } from "../../../../../scripts/watch-generated.mjs";
import { leaveEvidence, parseRoute, relaunch, routeHash } from "../../app/navigation.js";
import { forkCells } from "../today/Forks.js";

const sixth = () => ViewSnapshotSchema.parse(JSON.parse(recorded));
const sixteenth = () =>
  ViewSnapshotSchema.parse(JSON.parse(readGenerated("service/snapshot-1116.json")));
const states = JSON.parse(readGenerated("service/states.json"));

/** The 16 Nov sweep with one fork's page in a constructed state. */
function stateOf(name: string): ViewSnapshot {
  const { fork, service, lines, environment, fleet } = states[name];
  const body = sixteenth();
  Object.assign(body, { provenance: [] });
  Object.assign(body.briefing, { lines, environment });
  Object.assign(body.briefing.today ?? {}, { fleet });
  body.services = (body.services ?? []).map((entry) => (entry.service === fork ? service : entry));
  return ViewSnapshotSchema.parse(body);
}

let container: HTMLElement;
let unmount = async () => {};
const zone = process.env.TZ;

async function mount(body: ViewSnapshot, id: string, tab?: string) {
  const { default: ServicePage } = await import("./index.js");
  const { createTitleStore, TitleEnd, TitleProvider, TitleRow } = await import(
    "../../app/title-row.js"
  );
  const { createSelectionStore } = await import("../../panels/selection.js");
  const { createWatchStore } = await import("../../store/watch.js");
  const post = vi.fn();
  const watch = createWatchStore(post, createSelectionStore({ postMessage: vi.fn() }));
  watch.setState({ snapshot: { cursor: body.cursor, body } });
  const titles = createTitleStore();
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <TitleProvider value={titles}>
        <div className="centre-title">
          <TitleRow store={titles} fallback="" />
        </div>
        <div className="centre-end">
          <TitleEnd store={titles} />
        </div>
        <ServicePage id={id} tab={tab} store={watch} />
      </TitleProvider>,
    ),
  );
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return { post, watch };
}

const $ = <T extends Element = HTMLElement>(selector: string) =>
  container.querySelector<T>(selector);
const text = (selector: string) => $(selector)?.textContent?.replace(/ /g, " ");
const click = (selector: string) => act(async () => $(selector)?.click());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.location.hash = "";
});
afterEach(async () => {
  await unmount();
  unmount = async () => {};
  vi.useRealTimers();
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
  relaunch();
});

const COLUMNS = [
  "upstream",
  "sync",
  "integration",
  "main",
  "template",
  "release",
  "dependabot",
  "other",
] as const satisfies readonly ServiceCellId[];

describe("a service page's flow says what Today's Forks says", () => {
  it.each([
    ["6 Nov", sixth],
    ["16 Nov", sixteenth],
    ...["clean", "red", "running", "held", "partly"].map(
      (name) => [name, () => stateOf(name)] as const,
    ),
  ] as const)("in every cell of 13 forks, %s", (_, snapshot) => {
    const body = snapshot();
    const fleet = body.briefing.today?.fleet;
    if (!fleet || body.services?.length !== 13) throw new Error("A sweep of 13 forks");
    const differ = body.services.flatMap(({ service, view }) => {
      const forks = forkCells(body, fleet, service);
      return COLUMNS.flatMap((id) => {
        const word = forks[id].chip?.text ?? forks[id].value;
        const value = view?.cells.find((cell) => cell.id === id)?.value;
        return word === value ? [] : [`${service} ${id}: Forks ${word}, page ${value}`];
      });
    });
    expect(differ).toEqual([]);
  });
});

it.each([
  ["UTC", "due 00:00"],
  ["Pacific/Kiritimati", "due 14:00"],
])("draws a cell's word, then which or when, on the operator's clock in TZ=%s", async (tz, due) => {
  process.env.TZ = tz;
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-11-17T01:06:12.682Z"));
  const body = sixteenth();
  const view = body.services?.find(({ service }) => service === "search")?.view;
  const integration = view?.cells.find(({ id }) => id === "integration");
  if (!integration) throw new Error("search has an Integration cell");
  integration.value = "Didn't start";
  integration.sub = [{ text: "due", at: "2026-11-17T00:00:00.000Z", as: "clock" }];
  await mount(body, "search");
  const cell = (id: string) =>
    ["label", "value", "sub"].map((part) => text(`[data-station="${id}"] .fleet-${part}`));
  expect(cell("upstream")).toEqual(["Upstream", "Stopped", "retry in 22h"]);
  expect(cell("sync")).toEqual(["Sync PR", "To upgrade", "PR #77"]);
  expect(cell("integration")).toEqual(["Integration", "Didn't start", due]);
  expect(cell("main")).toEqual(["Main", "Passing", "PR #70 · 7d"]);
  expect(cell("environment")).toEqual(["Environment", "Ready", "v0.35.5 · 2 busy"]);
  expect(text('[data-door="release"] .fleet-value')).toBe("1 open · 31d");
  expect($('[data-station="upstream"]')?.dataset.tone).toBe("bad");
  expect($('[data-door="template"]')?.dataset.tone).toBe("warn");
});

it.each([
  ['[data-station="upstream"]', { tab: "overview", row: "sync-run:search" }],
  ['[data-door="template"]', { tab: "overview", row: "rollout:search" }],
  ['[data-station="main"]', { tab: "runs" }],
])("%s opens its row or tab", async (cell, route) => {
  await mount(sixteenth(), "search");
  await click(`${cell} .fleet-hit`);
  expect(parseRoute(window.location.hash)).toEqual({ kind: "service", id: "search", ...route });
});

it("opens Environment from its cell, and nothing from a 0", async () => {
  await mount(sixteenth(), "file");
  expect($('[data-station="sync"] .fleet-hit')).toBeNull();
  await click('[data-station="environment"] .fleet-hit');
  expect(parseRoute(window.location.hash)).toEqual({ kind: "environment" });
});

it("marks each cell its unread lists hide", async () => {
  await mount(stateOf("held"), "search");
  const gaps = [...container.querySelectorAll(".service-flow .today-gap")].map((mark) =>
    mark.closest("[data-station], [data-door]"),
  );
  expect(
    gaps.map((cell) => cell?.getAttribute("data-station") ?? cell?.getAttribute("data-door")),
  ).toEqual(["upstream", "sync", "integration", "template", "release", "dependabot", "other"]);
  expect(text('[data-door="dependabot"] .fleet-value')).toContain("2+");
});

it("says what was not read beside the read state, and opens the fork's gaps", async () => {
  const body = stateOf("held");
  const page = { kind: "service", id: "search", tab: "overview", row: "gate1:search" } as const;
  window.location.hash = routeHash(page);
  await mount(body, "search");
  const gap = $(".centre-end .today-read-gap");
  expect(gap?.textContent).toBe("2 not read");
  expect(gap?.getAttribute("aria-label")).toBe(
    "2 not read. Not read: pull requests, issues. Opens Evidence",
  );
  await click(".centre-end .today-read-gap");
  const route = parseRoute(window.location.hash);
  if (route?.kind !== "evidence") throw new Error("The pill opens Evidence");
  expect(route.selection).toEqual({ kind: "gap", id: "search:pull requests" });
  await unmount();
  const { EvidencePage } = await import("../../components/evidence/EvidencePage.js");
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<EvidencePage route={route} snapshot={body} sweep={null} />));
  expect(
    [...container.querySelectorAll(".evidence-not-read li")].map((gap) => [
      gap.textContent,
      gap.getAttribute("aria-current"),
    ]),
  ).toEqual([
    ["⌀ pull requests", "true"],
    ["⌀ issues", null],
  ]);
  await act(async () => leaveEvidence(route));
  expect(parseRoute(window.location.hash)).toEqual(page);
  await act(async () => root.unmount());
  container.remove();
  await mount(sixteenth(), "search");
  expect($(".centre-end .today-read-gap")).toBeNull();
});

it.each([
  [undefined, ["https://github.com/Azure/osdu-spi-search"]],
  ["pulls", ["https://github.com/Azure/osdu-spi-search/pulls"]],
  ["issues", ["https://github.com/Azure/osdu-spi-search/issues"]],
  ["runs", ["https://github.com/Azure/osdu-spi-search/actions"]],
  ["security", ["https://github.com/Azure/osdu-spi-search/security"]],
  ["upstream", ["https://community.opengroup.org/osdu/platform/system/search-service"]],
  ["threads", ["https://github.com/Azure/osdu-spi-search"]],
])("the header's one pill is the page %s is about", async (tab, urls) => {
  await mount(sixteenth(), "search", tab);
  expect(
    [...container.querySelectorAll(".centre-end .kit-link")].map((link) =>
      link.getAttribute("title"),
    ),
  ).toEqual(urls);
});

it("reads again from the header, once at a time", async () => {
  const { watch } = await mount(sixteenth(), "search");
  const requestReadAgain = vi.fn(async () => undefined);
  await act(async () => watch.setState({ requestReadAgain: requestReadAgain as never }));
  await click('.centre-end [aria-label="Read again"]');
  expect(requestReadAgain).toHaveBeenCalledTimes(1);
  await act(async () => watch.setState({ sweepRequest: "1" as never }));
  expect($<HTMLButtonElement>('.centre-end [aria-label="Read again"]')?.disabled).toBe(true);
});

it.each([
  ["busy", "search", ["1 blocked", "3 to do"], null],
  ["held", "search", ["1+ blocked", "1+ to do"], "Not read"],
  ["clean", "file", [], null],
  ["partly", "file", [], "Not read"],
])("Overview's chips are core's, %s", async (name, id, words, gap) => {
  await mount(stateOf(name), id);
  const chips = [...container.querySelectorAll('[data-tab="overview"] .service-tab-count')];
  expect(chips.map((chip) => chip.textContent)).toEqual(words);
  expect(chips.map((chip) => chip.getAttribute("title"))).toEqual(words);
  expect($('[data-tab="overview"] .service-tab-gap')?.getAttribute("aria-label") ?? null).toBe(gap);
});

it("counts the threads that wait on you in amber, else the working ones in grey", async () => {
  const { threadStore } = await import("../../threads/store.js");
  const { threads } = threadStore.getState();
  const thread = (id: string, status: string) => ({ thread: { id, scope: "search" }, status });
  threadStore.setState({
    threads: [
      thread("a", "Waiting on you"),
      thread("b", "Working"),
      thread("c", "Working"),
      thread("d", "Done"),
    ] as never,
  });
  await mount(sixteenth(), "search");
  expect(
    [...container.querySelectorAll('[data-tab="threads"] .service-tab-count')].map((chip) => [
      chip.textContent,
      chip.getAttribute("data-tone"),
    ]),
  ).toEqual([["1", "warn"]]);
  await act(async () =>
    threadStore.setState({ threads: [thread("b", "Working"), thread("c", "Working")] as never }),
  );
  expect(text('[data-tab="threads"] .service-tab-count')).toBe("2");
  expect($('[data-tab="threads"] .service-tab-count')?.hasAttribute("data-tone")).toBe(false);
  await act(async () => threadStore.setState({ threads }));
});

it("brings the focused tab, else the selected one, into view when the bar changes width", async () => {
  let resized = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(run: () => void) {
        resized = run;
      }
      observe() {}
      disconnect() {}
    },
  );
  await mount(sixteenth(), "search", "threads");
  const bar = $('[role="tablist"]') as HTMLElement;
  const edges = (element: HTMLElement | null, left: number, right: number) => {
    if (element) element.getBoundingClientRect = () => ({ left, right }) as DOMRect;
  };
  edges(bar, 0, 100);
  edges($('[data-tab="threads"]'), 130, 160);
  edges($('[data-tab="overview"]'), -20, 30);
  bar.scrollLeft = 0;
  resized();
  expect(bar.scrollLeft).toBe(60);
  $('[data-tab="overview"]')?.focus();
  bar.scrollLeft = 60;
  resized();
  expect(bar.scrollLeft).toBe(40);
  vi.stubGlobal("ResizeObserver", undefined);
});

it("draws the tabs with no flow and no chips on a sweep saved before core gave a view", async () => {
  const body = sixteenth();
  for (const service of body.services ?? []) delete service.view;
  await mount(body, "search");
  expect($(".service-flow")).toBeNull();
  expect(container.querySelectorAll('[role="tab"]')).toHaveLength(7);
  expect($('[data-tab="overview"] .service-tab-count')).toBeNull();
});

it("says it is reading before the first sweep, and that a fork it lacks was not read", async () => {
  const { watch } = await mount(sixteenth(), "nowhere");
  expect($('[data-quiet="unread"]')?.textContent).toBe("⌀ This fork was not read.");
  await act(async () => watch.setState({ snapshot: null, sweepRequest: "1" as never }));
  expect(container.textContent).toContain("Reading nowhere.");
});
