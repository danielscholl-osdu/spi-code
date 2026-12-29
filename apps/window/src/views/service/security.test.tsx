// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ServiceView, type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readGenerated } from "../../../../../scripts/watch-generated.mjs";
import { parseRoute, type Registry, useNavigation } from "../../app/navigation.js";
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
  const watch = createWatchStore(vi.fn());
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
    "Alert #4 ↗",
    "Alert #1 ↗",
    "Alert #2 ↗",
  ]);
  const [first] = all(".upstream-opened .upstream-item-link");
  expect(first?.getAttribute("aria-label")).toBe("Dependabot #4");
  expect(first?.title).toMatch(/^Dependabot #4\n/);
});

it("says Open for one alert and names its scanner on hover, and still draws a sweep saved before either", async () => {
  const id = "tests:dep:org.apache.commons:commons-lang3";
  const read = () => {
    const link = row(id)?.querySelector<HTMLElement>(".yours-open a");
    return [
      row(id)?.querySelector(".yours-status")?.textContent,
      link?.textContent,
      link?.getAttribute("aria-label"),
      link?.title.split("\n")[0],
    ];
  };
  await mount("legal");
  expect(read()).toEqual(["Open", "Alert #3↗", "Dependabot #3", "Dependabot #3"]);
  await unmount();
  await mount("legal", (page) => ({
    ...page,
    sections: page.sections.map((own) => ({
      ...own,
      rows: own.rows.map(({ states: _, link, ...rest }) => {
        const { short: __, ...saved } = link ?? { label: "", url: "" };
        return { ...rest, ...(link ? { link: saved } : {}) };
      }),
    })),
  }));
  expect(read()).toEqual(["1open", "Dependabot #3↗", null, "Dependabot #3"]);
});

it("keeps a critical count in its tone where grey counts drop, and a lower bound beside the triangle", async () => {
  const chip = { open: { n: 4, atLeast: true }, tone: "bad" as const };
  await mount("legal", (page) => ({ ...page, chip }));
  const count = tab()?.querySelector(".service-tab-count");
  expect([count?.textContent, count?.getAttribute("data-tone")]).toEqual(["4+", "bad"]);
  expect(tab()?.querySelector(".service-tab-gap")).not.toBeNull();
});

it("draws a failure line directly above the rows it covers, and ends it before a current row", async () => {
  const at = "2026-11-16T22:14:00.000Z";
  await mount("legal", ({ chip, sections: [spi, upstream, tests] }) => {
    const [first, second, third] = tests?.rows ?? [];
    const [own] = upstream?.rows ?? [];
    if (!spi || !first || !second || !third || !own) throw new Error("Legal's rows missing");
    const text = "Dependabot alerts not read";
    const band = (id: string, after?: number) => ({
      text,
      at,
      rows: [{ ...own, id, held: true as const }],
      ...(after === undefined ? {} : { after }),
    });
    const rows = [first, second, third];
    return { chip, sections: [{ ...spi, rows, held: [band("leads", 1), band("last")] }] };
  });
  const drawn = all(".yours-box > *").map(
    (line) => line.dataset.row?.replace(/^tests:/, "") ?? (line.textContent || line.tagName),
  );
  expect(drawn.map((line) => line.replace(/ · Showing.*/, ""))).toEqual([
    "dep:com.google.guava:guava",
    "Dependabot alerts not read",
    "leads",
    "HR",
    "code:CodeQL:java/insecure-trustmanager",
    "dep:org.apache.commons:commons-lang3",
    "Dependabot alerts not read",
    "last",
  ]);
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
