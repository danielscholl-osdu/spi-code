// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UpstreamPlace, ViewSnapshot } from "@spi-code/contracts";
import { widthNotUnder } from "./smoke-geometry.js";
import { assertSmokeImage } from "./smoke-report.js";
import { pageOverflow, type SmokePageContext } from "./smoke-security.js";

/** Each width of the flow, in a window that holds the 232 px sidebar and the pane's margins. */
const WIDTHS = [
  { flow: 840, viewport: 1120 },
  { flow: 520, viewport: 800 },
] as const;

/** The place with every source read: no count is at least, nothing is marked. */
function read(place: UpstreamPlace): UpstreamPlace {
  return JSON.parse(JSON.stringify(place), (key, value) =>
    key === "atLeast" ? false : key === "gaps" ? [] : key === "calm" ? "clear" : value,
  );
}

/** The recorded sweep's place whole, with a red stage, with one fork not read, and as it was read. */
function scenes(recorded: UpstreamPlace): Readonly<Record<string, UpstreamPlace>> {
  const clean = read(recorded);
  const busy = structuredClone(clean);
  const row = busy.stages.open.fork.sections[0]?.rows[0];
  assert(row, "The recorded sweep has an open upstream row");
  const count = { n: 3, atLeast: false };
  busy.opens = "queued";
  Object.assign(busy.stages.queued, {
    chips: { blocked: count, todo: { n: 5, atLeast: false } },
    cell: {
      tone: "bad",
      value: { count, word: "stopped" },
      sub: [{ count: { n: 59, atLeast: false }, word: "commits" }],
      gaps: [],
    },
    fork: {
      sections: [
        {
          id: "blocked",
          label: "Blocked",
          rows: [{ ...row, id: "halt:smoke", icon: "upstream", tone: "bad" }],
        },
      ],
    },
  } satisfies Partial<UpstreamPlace["stages"]["queued"]>);
  const unread = structuredClone(busy);
  const gaps = [{ id: "upstream:storage:list", text: "storage's open merge requests" }];
  unread.gaps = gaps;
  for (const { cell } of Object.values(unread.stages)) {
    cell.gaps = gaps;
    cell.value.count.atLeast = true;
  }
  for (const each of unread.stages.queued.fork.sections[0]?.rows ?? []) each.gaps = gaps;
  return { clean, busy, "one fork unread": unread, "as recorded": recorded };
}

/** Each cell holds its parts apart, and each arrowhead stops short of the next cell. */
export const UPSTREAM_FLOW = `(() => {
  const found = [];
  const box = (item) => item.getBoundingClientRect();
  const cells = [...document.querySelectorAll(".upstream-flow .fleet-cell")];
  const arrows = [...document.querySelectorAll(".upstream-flow .fleet-arrow")];
  if (cells.length !== 3 || arrows.length !== 2) return [cells.length + " cells, " + arrows.length + " arrows"];
  for (const cell of cells) {
    const name = cell.dataset.station;
    const parts = [".today-tile", ".fleet-label > span", ".today-gap", ".fleet-value", ".fleet-sub"]
      .map((part) => [part, cell.querySelector(part)]).filter(([, item]) => item);
    for (const [part, item] of parts) {
      const a = box(item), b = box(cell);
      if (a.left < b.left - 1 || a.right > b.right + 1 || a.top < b.top - 1 || a.bottom > b.bottom + 1)
        found.push(name + " " + part + " leaves its cell");
    }
    for (const [at, [part, item]] of parts.entries())
      for (const [other, next] of parts.slice(at + 1)) {
        const a = box(item), b = box(next);
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1)
          found.push(name + " " + part + " overlaps " + other);
      }
  }
  for (const [at, arrow] of arrows.entries()) {
    const a = box(arrow), from = box(cells[at]), to = box(cells[at + 1]);
    if (a.left < from.right - 1 || a.right > to.left - 1)
      found.push("arrow " + at + " at " + a.left + ".." + a.right + " is not between " + from.right + " and " + to.left);
  }
  return found;
})()`;

const PANE = ".upstream-pane";

/** Upstream clean, busy, with one fork unread, as recorded and on a first read, at 840 and 520 px in both themes. */
export async function captureUpstream(
  context: SmokePageContext,
  snapshot: ViewSnapshot,
  progress: unknown,
): Promise<string[]> {
  const { window, output, rendered, fixture, setupState } = context;
  assert(snapshot.upstreamPlace, "The recorded sweep has an Upstream place");
  const js = <T>(source: string): Promise<T> => window.webContents.executeJavaScript(source);
  const states = Object.entries(scenes(snapshot.upstreamPlace));
  const files: string[] = [];
  let cursor: number = snapshot.cursor;
  const capture = async (name: string, where: string) => {
    assert.deepEqual(await js(pageOverflow(PANE)), [], `Upstream ${where}`);
    const image = await window.webContents.capturePage();
    const png = image.toPNG();
    const file = `upstream-${name.replaceAll(" ", "-")}.png`;
    assertSmokeImage(file, { ...image.getSize(), bitmap: image.toBitmap(), bytes: png.length });
    writeFileSync(join(output, file), png);
    files.push(file);
  };
  for (const theme of ["light", "dark"] as const) {
    for (const { flow, viewport } of WIDTHS) {
      window.setContentSize(viewport, 800);
      await js(`{
        localStorage.removeItem("spi-code.panes");
        localStorage.setItem("spi-code.appearance", ${JSON.stringify(theme)});
        location.hash = "#upstream";
      }`);
      const loaded = once(window.webContents, "did-finish-load");
      window.webContents.reload();
      await loaded;
      await rendered('document.querySelector(".shell [data-sidebar-row=settings]")');
      fixture("setup.state", setupState);
      fixture("sweep.progress", progress);
      await rendered(
        `document.querySelector("${PANE} .today-calm")?.textContent === "Reading the fleet."`,
      );
      assert.equal(await js(`document.querySelector("${PANE} .fleet") === null`), true);
      const at = `${flow}-${theme}`;
      await capture(`first-read-${at}`, `first read ${at}`);
      for (const [name, place] of states) {
        fixture("view.snapshot", { ...snapshot, upstreamPlace: place, cursor: ++cursor });
        await js('location.hash = "#today"');
        await rendered('document.querySelector(".today .place-reading")');
        await js(`location.hash = "#upstream/${place.opens}"`);
        await rendered(
          `location.hash === "#upstream" && document.querySelector('${PANE} [data-station="${place.opens}"] .fleet-hit[aria-pressed=true]')`,
        );
        const where = `${name} ${at}`;
        const fleet = `document.querySelector("${PANE} .fleet").getBoundingClientRect().width`;
        const scale = await js<number>("devicePixelRatio");
        let drawn = await js<number>(fleet);
        // At a fractional ratio the flow moves in device pixels and may never measure the flow
        // exactly, so it takes the first width not under it.
        for (let attempt = 0; attempt < 3 && !widthNotUnder(drawn, flow, scale); attempt++) {
          const width = window.getContentSize()[0] ?? viewport;
          window.setContentSize(
            drawn < flow
              ? width + Math.ceil(flow - drawn)
              : width - Math.max(1, Math.floor(drawn - flow)),
            800,
          );
          await rendered(`${fleet} !== ${drawn}`);
          drawn = await js<number>(fleet);
        }
        assert(
          widthNotUnder(drawn, flow, scale),
          `Upstream flow ${where} is ${drawn} at ${scale}x`,
        );
        assert.deepEqual(await js(UPSTREAM_FLOW), [], `Upstream flow ${where}`);
        await capture(`${name}-${at}`, where);
        for (const stage of ["open", "queued", "synced"] as const)
          for (const tab of ["By change", "By fork"]) {
            await js(
              `document.querySelector('${PANE} [data-station="${stage}"] .fleet-hit').click()`,
            );
            await js(
              `[...document.querySelectorAll("${PANE} [role=tab]")].find(({ textContent }) => textContent.startsWith(${JSON.stringify(tab)})).click()`,
            );
            await rendered(
              `document.querySelector("${PANE} [role=tab][aria-selected=true]")?.textContent.startsWith(${JSON.stringify(tab)})`,
            );
            await js(`document.querySelector("${PANE} .yours-head-button")?.click()`);
            await rendered("true");
            assert.deepEqual(await js(pageOverflow(PANE)), [], `Upstream ${stage} ${tab} ${where}`);
          }
      }
    }
  }
  window.setContentSize(740, 800);
  writeFileSync(
    join(output, "upstream.html"),
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>Upstream</title>
<style>body{font:14px system-ui;margin:24px}figure{margin:24px 0}img{max-width:100%}</style>
<h1>Upstream</h1><p>Compare with design/spi-code-upstream.html; design/spi-code-upstream.md wins where they differ.</p>
${files.map((file) => `<figure><figcaption>${file}</figcaption><img src="${file}" alt="${file}"></figure>`).join("\n")}`,
  );
  return files;
}
