// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ServiceView, type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readGenerated } from "../../../../../scripts/watch-generated.mjs";
import { parseRoute, type Registry, useNavigation } from "../../app/navigation.js";
import { createSelectionStore } from "../../panels/selection.js";
import { createWatchStore } from "../../store/watch.js";
import { threadStore } from "../../threads/store.js";
import ServicePage from "./index.js";

type Page = NonNullable<ServiceView["sync"]>;
const swept = (): ViewSnapshot =>
  ViewSnapshotSchema.parse(JSON.parse(readGenerated("service/snapshot-1116.json")));

let container: HTMLElement;
let unmount = async () => {};
function Routed({ registry }: { registry: Registry }) {
  const { route } = useNavigation(registry);
  return <>{registry.views[route.kind]?.(route as never)}</>;
}

async function mount(
  fork: string,
  edit: (page: Page) => Page | undefined = (page) => page,
  hash = `#service/${fork}/upstream`,
) {
  const body = swept();
  const view = body.services?.find(({ service }) => service === fork)?.view;
  if (!view?.sync) throw new Error(`No Upstream for ${fork}`);
  view.sync = edit(view.sync);
  window.location.hash = hash;
  const watch = createWatchStore(vi.fn(), createSelectionStore({ postMessage: vi.fn() }));
  watch.setState({ snapshot: { cursor: body.cursor, body } });
  const registry: Registry = {
    views: {
      service: (route) => (
        <ServicePage id={route.id} tab={route.tab} row={route.row} store={watch} />
      ),
    },
    fallback: { kind: "today" },
  };
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Routed registry={registry} />));
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
}
const all = (selector: string) => [...container.querySelectorAll<HTMLElement>(selector)];
const tab = () => container.querySelector('[data-tab="upstream"]');
const row = (id: string) => container.querySelector<HTMLElement>(`[data-row="${id}"]`);
const sections = () => all("[data-section]").map(({ dataset }) => dataset.section);
const none = { n: 0, atLeast: false };

const initialThreads = threadStore.getState();
beforeEach(() => {
  window.location.hash = "";
});
afterEach(async () => {
  await unmount();
  threadStore.setState(initialThreads, true);
  window.location.hash = "";
});

it.each<[string, Page["chip"], string, boolean]>([
  [
    "both actions",
    { blocked: { n: 1, atLeast: false }, todo: { n: 2, atLeast: true }, queued: none },
    "Upstream12+",
    true,
  ],
  [
    "the queue when nothing needs action",
    { blocked: none, todo: none, queued: { n: 6, atLeast: false } },
    "Upstream6",
    false,
  ],
  ["no chip for nothing", { blocked: none, todo: none, queued: none }, "Upstream", false],
  [
    "a queue not read as ?",
    { blocked: none, todo: none, queued: { n: 0, atLeast: true } },
    "Upstream?",
    true,
  ],
  [
    "the mark where only an action may hide",
    { blocked: { n: 0, atLeast: true }, todo: none, queued: { n: 6, atLeast: false } },
    "Upstream6",
    true,
  ],
])("counts %s", async (_, chip, text, partial) => {
  await mount("search", (page) => ({ ...page, chip }));
  expect(tab()?.textContent).toBe(text);
  expect(tab()?.querySelector(".service-tab-gap") !== null).toBe(partial);
});

it("says a sweep saved before the tab was not read, and draws no row or count", async () => {
  await mount("search", () => undefined);
  expect(sections()).toEqual(["open"]);
  expect(container.querySelector('[data-section="open"] .today-gap')).not.toBeNull();
  expect(all("[data-row]")).toEqual([]);
  expect(tab()?.textContent).toBe("Upstream");
  expect(tab()?.querySelector(".service-tab-gap")).not.toBeNull();
});

const commitGroup = {
  id: "unit:arrives",
  label: "Arrives",
  count: { n: 1, atLeast: false },
  items: [{ id: "c", title: "A commit" }],
};
const linkGroup = { id: "queued", label: "Queued", items: [{ id: "queued", title: "holds 9" }] };
const waitGroup = { id: "waits", items: [{ id: "monitor", title: "next run" }] };
it.each<[string, string, typeof commitGroup | typeof linkGroup | typeof waitGroup, boolean]>([
  ["a sync that owns queued commits", "automation:sync:due", commitGroup, true],
  ["a sync that only links to its PR", "automation:sync:due", linkGroup, false],
  ["a cascade's wait", "automation:cascade:due", waitGroup, false],
])(
  "once its time has passed, keeps %s without its time or drops it",
  async (_, id, group, kept) => {
    const put =
      (due: string) =>
      ({ chip, sections }: Page): Page => ({
        chip,
        sections: sections.map((section) => ({
          ...section,
          rows: section.rows.map((own) => (own.due ? { ...own, id, due, groups: [group] } : own)),
        })),
      });
    const read = () => [row(id) !== null, !!row(id)?.querySelector(".yours-when")?.textContent];
    await mount("unit", put("2099-01-01T00:00:00.000Z"));
    expect(read()).toEqual([true, true]);
    await unmount();
    await mount("unit", put("2020-01-01T00:00:00.000Z"));
    expect(read()).toEqual([kept, false]);
  },
);

it("puts a pending merge request after To do and before Open upstream, in no count", async () => {
  const url =
    "https://community.opengroup.org/osdu/platform/system/search-service/-/merge_requests/9001";
  threadStore.setState({
    threads: [
      {
        id: "thread-9001",
        thread: {
          scope: "search",
          title: "Fix the request",
          request: { forge: "gitlab", repository: "fixture/repository", requestNumber: 9001, url },
        },
        status: "Open",
        sequence: 1,
        updatedAt: 1,
        activeAt: 1,
        settledAt: null,
        unread: false,
      },
    ],
  });
  await mount("search");
  expect(sections()).toEqual(["blocked", "waiting", "pending", "open", "synced"]);
  expect(tab()?.textContent).toBe("Upstream12");
});

it.each<[string, string[]]>([
  ["upstream:synced:search", ["synced:72"]],
  [
    "mr:osdu/platform/system/search-service!904",
    ["open:draft", "mr:osdu/platform/system/search-service!904"],
  ],
  ["mr:osdu/platform/system/search-service!1", []],
  ["open:draft", ["open:draft"]],
])("opens a saved route to %s where its row is now", async (from, opened) => {
  await mount("search", undefined, `#service/search/upstream/${encodeURIComponent(from)}`);
  expect(parseRoute(window.location.hash)).toMatchObject({ id: "search", tab: "upstream" });
  expect(all("[data-row][data-open]").map(({ dataset }) => dataset.row)).toEqual(opened);
});

it("closes a fold its route opened, and opens it again for the same route", async () => {
  await mount("search", undefined, "#service/search/upstream/open%3Adraft");
  const head = () => row("open:draft")?.querySelector<HTMLElement>("button");
  expect(document.activeElement).toBe(head());
  await act(async () => head()?.click());
  expect(head()?.getAttribute("aria-expanded")).toBe("false");
  expect(window.location.hash).toBe("#service/search/upstream");
  await act(async () => {
    window.location.hash = "#service/search/upstream/open%3Adraft";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  expect(head()?.getAttribute("aria-expanded")).toBe("true");
});
