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
import ServicePage from "./index.js";

type Page = NonNullable<ServiceView["security"]>;
const swept = (): ViewSnapshot =>
  ViewSnapshotSchema.parse(JSON.parse(readGenerated("service/snapshot-1116.json")));

let container: HTMLElement;
let unmount = async () => {};
function Routed({ registry }: { registry: Registry }) {
  const { route } = useNavigation(registry);
  return <>{registry.views[route.kind]?.(route as never)}</>;
}

async function mount(fork: string, edit: (page: Page) => Page | undefined = (page) => page) {
  const body = swept();
  const view = body.services?.find(({ service }) => service === fork)?.view;
  if (!view?.security) throw new Error(`No Security for ${fork}`);
  view.security = edit(view.security);
  window.location.hash = `#service/${fork}/security`;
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
const tab = () => container.querySelector('[data-tab="security"]');
const row = (id: string) => container.querySelector<HTMLElement>(`[data-row="${id}"]`);
const heads = () => all(".yours-section h2").map((head) => head.textContent);

beforeEach(() => {
  window.location.hash = "";
});
afterEach(async () => {
  await unmount();
  window.location.hash = "";
});

it("gives the severity by weight alone, and a closed bump as a grey link no part of the row's own", async () => {
  await mount("legal");
  expect(heads()).toEqual(["Shipped SPI code", "Shipped upstream code", "Tests"]);
  const weights = all(".yours-where").map(({ textContent, className }) => [
    textContent,
    className.includes("yours-where--one"),
  ]);
  expect(weights).toEqual([
    ["High", true],
    ["Medium", false],
    ["High", true],
    ["High", true],
    ["Medium", false],
  ]);
  expect(all(".yours-tile[data-tone], .yours-where [data-tone]")).toEqual([]);
  const bump = row("tests:dep:org.apache.commons:commons-lang3");
  expect(bump?.querySelector(".yours-what .service-closed a")?.getAttribute("href")).toBe(
    "https://github.com/Azure/osdu-spi-legal/pull/28",
  );
  expect(bump?.querySelector(".yours-open")?.textContent).not.toContain("PR #28");
  expect(tab()?.textContent).toBe("Security3");
});

it("opens a mixed group to each alert at its own address", async () => {
  await mount("legal");
  const id = "tests:dep:com.google.guava:guava";
  await act(async () => row(id)?.querySelector("button")?.click());
  expect(parseRoute(window.location.hash)).toEqual({
    kind: "service",
    id: "legal",
    tab: "security",
    row: id,
  });
  expect(all(".upstream-opened .upstream-item-link").map((link) => link.textContent)).toEqual([
    "Dependabot #4 ↗",
    "Dependabot #1 ↗",
    "Dependabot #2 ↗",
  ]);
});

it("keeps a critical count in its tone where grey counts drop, and a lower bound beside the triangle", async () => {
  const chip = { open: { n: 4, atLeast: true }, tone: "bad" as const };
  await mount("legal", (page) => ({ ...page, chip }));
  const count = tab()?.querySelector(".service-tab-count");
  expect([count?.textContent, count?.getAttribute("data-tone")]).toEqual(["4+", "bad"]);
  expect(tab()?.querySelector(".service-tab-gap")).not.toBeNull();
});

it.each([
  ["both read with none open", { n: 0, atLeast: false }, [], [], "Security", false],
  [
    "one list not read",
    { n: 0, atLeast: true },
    [{ id: "code" as const, label: "Code scanning alerts", gap: "legal's", rows: [] }],
    ["Code scanning alerts not read"],
    "Security",
    true,
  ],
])("%s", async (_, open, sections, expected, label, triangle) => {
  await mount("legal", () => ({ chip: { open }, sections }));
  expect(heads()).toEqual(expected);
  expect(container.textContent?.includes("No open alerts.")).toBe(!triangle);
  expect(tab()?.textContent).toBe(label);
  expect(!!tab()?.querySelector(".service-tab-gap")).toBe(triangle);
});

it("claims nothing on a sweep saved before core gave the tab", async () => {
  await mount("legal", () => undefined);
  expect(heads()).toEqual(["Security alerts not read"]);
  expect(container.textContent).not.toContain("No open alerts.");
  expect(tab()?.querySelector(".service-tab-count")).toBeNull();
  expect(tab()?.querySelector(".service-tab-gap")).not.toBeNull();
});
