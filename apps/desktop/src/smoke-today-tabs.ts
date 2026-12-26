// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ViewSnapshot } from "@spi-code/contracts";
import { viewportNear } from "./smoke-geometry.js";
import type { TodayCaptureContext } from "./smoke-today.js";

export const TODAY_TAB_READY = {
  yours: ".today .fleet-flow",
  forks: ".today .forks-scroll",
  template: ".today .place-in-tab[data-place-name=Template] .place-reading",
  stack: ".today .environment .place-in-tab[data-place-name=Environment]",
  releases: ".today .place-in-tab[data-place-name=Releases] .place-reading",
  security: ".today .security-pane .security-headline",
} as const;

export const TODAY_TAB_WIDTHS = [1440, 752] as const;

const tabState = `(() => {
  const strip = document.querySelector(".today .today-tabs");
  const selected = strip?.querySelector("[aria-selected=true]");
  const body = document.querySelector(".centre-body");
  const scroller = document.querySelector(".today-frame")?.closest(".centre-body > *");
  const s = strip?.getBoundingClientRect();
  const t = selected?.getBoundingClientRect();
  return {
    tab: selected?.dataset.todayTab ?? "",
    title: [...document.querySelectorAll("[data-place]")].map((h) => h.textContent).join("|"),
    places: document.querySelectorAll(".today section.place").length,
    nested: document.querySelectorAll(".today .place .place").length,
    centre: Math.round(body?.getBoundingClientRect().width ?? 0),
    sideways:
      !scroller ||
      scroller.scrollWidth > scroller.clientWidth + 1 ||
      document.scrollingElement.scrollWidth > innerWidth + 1,
    widths: scroller ? scroller.scrollWidth + " > " + scroller.clientWidth : "no scroller",
    wide: body
      ? [...body.querySelectorAll("*")]
          .filter((element) => /absolute|fixed/.test(getComputedStyle(element).position) && element.getBoundingClientRect().right > body.getBoundingClientRect().right + 1)
          .slice(0, 6)
          .map((element) => element.tagName.toLowerCase() + "." + String(element.className).replace(/\\s+/g, ".") + " " + Math.round(element.getBoundingClientRect().right))
      : [],
    inView: !!(s && t && t.left >= s.left - 1 && t.right <= s.right + 1),
    newThreadRight: document.querySelector(".today .today-tabrow .ask-in")?.getBoundingClientRect().right ?? null,
  };
})()`;

/**
 * Each of Today's six tabs, reached by its tab button from Overview, at 1440 and at the 520 px
 * centre a 752 px window draws, in light.
 */
export async function captureTodayTabs(
  context: Omit<TodayCaptureContext, "measure" | "sweepStatus">,
  snapshot: ViewSnapshot,
): Promise<string[]> {
  const { window, output, rendered, fixture, setupState } = context;
  const files: string[] = [];
  const figures: string[] = [];
  for (const width of TODAY_TAB_WIDTHS) {
    const newThreadRight = new Map<string, number | null>();
    window.setContentSize(width, 800);
    await window.webContents.executeJavaScript(`{
      localStorage.removeItem("spi-code.panes");
      localStorage.setItem("spi-code.appearance", "light");
      location.hash = "#today";
    }`);
    const loaded = once(window.webContents, "did-finish-load");
    window.webContents.reload();
    await loaded;
    await rendered('document.querySelector(".shell [data-sidebar-row=settings]")');
    await window.webContents.executeJavaScript(
      `void (Date.now = () => ${Date.parse(snapshot.sweptAt)})`,
    );
    fixture("view.snapshot", snapshot);
    fixture("setup.state", setupState);
    await rendered(
      `document.querySelector(".today .today-tabs") && !document.querySelector(".today-leaving") && ${viewportNear("innerWidth", width)}`,
    );
    for (const [tab, ready] of Object.entries(TODAY_TAB_READY)) {
      await window.webContents.executeJavaScript(
        `document.querySelector(".today [data-today-tab=${tab}]").click()`,
      );
      await rendered(
        `document.querySelector(".today [data-today-tab=${tab}]")?.getAttribute("aria-selected") === "true" && document.querySelector(${JSON.stringify(ready)})`,
      );
      await new Promise((settle) => setTimeout(settle, 150));
      const state: {
        tab: string;
        title: string;
        places: number;
        nested: number;
        centre: number;
        sideways: boolean;
        wide: string[];
        widths: string;
        inView: boolean;
        newThreadRight: number | null;
      } = await window.webContents.executeJavaScript(tabState);
      newThreadRight.set(tab, state.newThreadRight);
      const where = `Today ${tab} at ${width}`;
      assert.equal(state.tab, tab, `${where}: the tab is selected`);
      assert.equal(state.title, "Today", `${where}: the title row says Today and nothing else`);
      assert.equal(state.places, 1, `${where}: Today's own place section and no other`);
      assert.equal(state.nested, 0, `${where}: no place nested inside Today's`);
      assert.equal(
        state.sideways,
        false,
        `${where}: the centre does not scroll sideways (${state.widths}; ${state.wide.join(", ")})`,
      );
      assert.equal(state.inView, true, `${where}: the selected tab sits inside the tab row`);
      const file = `today-tab-${tab}-${width}.png`;
      writeFileSync(join(output, file), (await window.webContents.capturePage()).toPNG());
      files.push(file);
      figures.push(
        `<figure><figcaption>${tab}, ${width} px window, ${state.centre} px centre</figcaption><img src="${file}" alt="Today ${tab} at ${width}"></figure>`,
      );
      console.log(`Packaged Today tab ${tab}/${width}: centre ${state.centre}`);
    }
    if (width === 1440) {
      const [overview, forks] = [newThreadRight.get("yours"), newThreadRight.get("forks")];
      assert.ok(
        typeof overview === "number" &&
          typeof forks === "number" &&
          Math.abs(overview - forks) <= 1,
        `Today at 1440: New thread keeps its right edge on Overview and Forks (${overview}, ${forks})`,
      );
    }
  }
  writeFileSync(
    join(output, "today-tabs.html"),
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>Today tabs</title>
<style>body{font:14px system-ui;margin:24px}figure{margin:24px 0}img{max-width:100%;border:1px solid #888}</style>
<h1>Today tabs</h1><p>The 16 Nov sweep's six tabs, each reached by its tab from Overview, at 1440 and at a 752 px window (the 520 px centre), light. Compare with design/spi-code-today-tabs.md, and Security with design/spi-code-security.md.</p>
${figures.join("\n")}`,
  );
  return files;
}
