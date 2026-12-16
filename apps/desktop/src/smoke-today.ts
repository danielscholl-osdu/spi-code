// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  fleetLines,
  todayCounts,
  type ViewSnapshot,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import { type BrowserWindow, nativeImage } from "electron";
import { type RailProbe, railFaults, railProbeScript } from "./smoke-flow-rail.js";
import { type SmokeGeometry, viewportNear, widthNotUnder } from "./smoke-geometry.js";
import {
  assertMorningEvidence,
  DRAWN_MEMBERS,
  lineMembersText,
  MORNING_SURFACES,
  type Morning,
  type MorningEvidence,
  membersText,
  morningSections,
  snapshotTodayCount,
  TODAY_HASHES,
} from "./smoke-mornings.js";
import { assertSmokeImage, type SmokeShot } from "./smoke-report.js";
import { type PaneGeometry, type Pixels, stitchPane } from "./smoke-stitch.js";

export interface TodayCaptureContext {
  window: BrowserWindow;
  output: string;
  rendered(condition: string): Promise<void>;
  fixture(type: string, payload: unknown): void;
  measure(rule: "window"): Promise<SmokeGeometry>;
  /** The schema-valid sweep.status and setup.state the other Today captures use. */
  sweepStatus: unknown;
  setupState: unknown;
}

const SCROLLER = 'document.querySelector(".today-frame").closest(".centre-body > *")';

const blocksScript = `(() => {
  const frame = document.querySelector(".today-frame");
  return [...frame.querySelectorAll(".fleet, .today-calm, .yours-section[data-section]")]
    .map(item => {
      const { y, height } = item.getBoundingClientRect();
      const name = item.dataset.section ??
        (item.classList.contains("fleet") ? "flow" : "calm");
      return { name, top: y, height };
    });
})()`;

export function loadMornings(paths: Readonly<Record<Morning, string>>) {
  return Object.fromEntries(
    Object.entries(paths).map(([morning, path]) => {
      const snapshot = ViewSnapshotSchema.parse(JSON.parse(readFileSync(path, "utf8")));
      assert.equal(
        snapshot.sweptAt,
        "2026-11-06T14:02:00.133Z",
        `The ${morning} morning must share the Nov 6 sweep time the fixture clock reads`,
      );
      return [morning, { snapshot, fixture: basename(path) }];
    }),
  ) as Record<Morning, { snapshot: ViewSnapshot; fixture: string }>;
}

/** Points across the centre bar where the pane body draws on top of it. */
const overBarScript = `(() => {
  const bar = document.querySelector(".centre-bar").getBoundingClientRect();
  const over = [];
  for (let x = bar.left + 4; x < bar.right; x += 24)
    for (const y of [bar.top + 2, bar.top + bar.height / 2, bar.bottom - 3]) {
      const hit = document.elementFromPoint(x, y);
      if (hit?.closest(".centre-body")) over.push(\`\${hit.tagName.toLowerCase()}.\${hit.className} at \${Math.round(x)},\${Math.round(y)}\`);
    }
  return over;
})()`;

/** Each flow cell whose label's words draw outside the cell, or whose one-word label takes more than one line. */
const labelsOutsideScript = `(() => {
  const outside = [];
  for (const station of document.querySelectorAll(".today .fleet-cell")) {
    const tile = station.getBoundingClientRect();
    const label = station.querySelector(".fleet-label");
    const lines = new Set();
    for (const part of label.childNodes) {
      const range = document.createRange();
      range.selectNode(part);
      for (const rect of range.getClientRects()) {
        if (!rect.width) continue;
        if (part.nodeType === 3) lines.add(Math.round(rect.top));
        if (rect.left < tile.left - 0.5 || rect.right > tile.right + 0.5)
          outside.push(\`\${station.dataset.station ?? station.dataset.door}: \${Math.round(rect.left)}-\${Math.round(rect.right)} outside \${Math.round(tile.left)}-\${Math.round(tile.right)}\`);
      }
    }
    const words = [...label.childNodes].filter(part => part.nodeType === 3).map(part => part.textContent).join("").trim();
    if (!/\\s/.test(words) && lines.size > 1)
      outside.push(\`\${station.dataset.station ?? station.dataset.door}: one word on \${lines.size} lines\`);
  }
  return outside;
})()`;

async function assertLabelsInside(window: BrowserWindow, where: string) {
  const outside: string[] = await window.webContents.executeJavaScript(labelsOutsideScript);
  assert.deepEqual(
    outside,
    [],
    `${where}: every flow station label must sit inside its tile, a one-word label on one line`,
  );
}

const flowBoxScript = `(() => {
  const { left, width } = document.querySelector(".today .fleet-flow").getBoundingClientRect();
  return { left: Math.round(left), width: Math.round(width) };
})()`;

/** The flow keeps its left edge and width when Today moves from Yours to Forks. */
async function assertFlowSteady(context: TodayCaptureContext, where: string) {
  const { window, rendered } = context;
  const yours: { left: number; width: number } =
    await window.webContents.executeJavaScript(flowBoxScript);
  await window.webContents.executeJavaScript(
    'document.querySelector(".today [data-today-tab=forks]").click()',
  );
  await rendered("document.querySelector('.today [data-today-tab=forks][aria-selected=\"true\"]')");
  const forks = await window.webContents.executeJavaScript(flowBoxScript);
  assert.deepEqual(forks, yours, `${where}: the flow must keep its left edge and width on Forks`);
  console.log(`Packaged Today ${where}: flow at ${yours.left}+${yours.width} on Yours and Forks`);
}

export const PENDING_URL = "https://github.com/fixture/smoke-pending/pull/901";

/** A thread's request no sweep holds yet, on the first Yours fork. */
export function pendingThread(snapshot: ViewSnapshot) {
  const fork = snapshot.briefing.today?.fleet?.forks.yours[0];
  assert(fork, "A pending request needs a Yours fork");
  return [
    {
      id: "smoke-pending",
      thread: {
        scope: fork,
        title: "Pin the toolchain",
        request: {
          forge: "github",
          repository: `fixture/${fork}`,
          requestNumber: 901,
          url: PENDING_URL,
        },
      },
      status: "Open",
      sequence: 1,
      updatedAt: Date.parse(snapshot.sweptAt) - 600_000,
      activeAt: Date.parse(snapshot.sweptAt) - 600_000,
      settledAt: null,
      unread: false,
    },
  ];
}

/**
 * At a narrow centre, every visible glyph, word and arrow stays inside its row and box. Status
 * starts below Where and Open below What; pending requests use the same six-column row.
 */
const narrowRowsScript = `(() => {
  const centre = document.querySelector(".centre-body").getBoundingClientRect().width;
  const faults = [];
  for (const row of document.querySelectorAll(".today .yours-row")) {
    const where = row.closest("[data-section]")?.dataset.section ?? row.dataset.state ?? "row";
    const rowBox = row.getBoundingClientRect();
    const box = row.closest(".yours-box")?.getBoundingClientRect();
    const what = row.querySelector(":scope > .yours-what")?.getBoundingClientRect();
    const whereBox = row.querySelector(":scope > .yours-where")?.getBoundingClientRect();
    const status = row.querySelector(":scope > .yours-status > *")?.getBoundingClientRect();
    const open = row.querySelector(":scope > .yours-open")?.getBoundingClientRect();
    if (!what || !whereBox || !status || !open || !box) continue;
    if (status.top < whereBox.bottom - 0.5) faults.push(\`\${where}: Status is beside Where, not under it\`);
    if (Math.abs(status.left - whereBox.left) > 1) faults.push(\`\${where}: Status does not align with Where\`);
    if (open.top < what.bottom - 0.5) faults.push(\`\${where}: Open beside What, not under it\`);
    const parts = row.querySelectorAll(":scope > .today-tile, :scope > .yours-where, :scope > .yours-what, :scope > .yours-status, :scope > .yours-open, :scope > .yours-when, :scope .today-gap, :scope .yours-due, :scope .yours-name, :scope .yours-chevron, :scope .kit-link, :scope button, :scope a");
    for (const part of parts) {
      for (const rect of part.getClientRects()) {
        if (!rect.width || !rect.height) continue;
        if (rect.left < rowBox.left - 0.5 || rect.right > rowBox.right + 0.5 ||
            rect.top < rowBox.top - 0.5 || rect.bottom > rowBox.bottom + 0.5)
          faults.push(\`\${where}: \${part.className} crosses its row\`);
        if (rect.left < box.left - 0.5 || rect.right > box.right + 0.5 ||
            rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5)
          faults.push(\`\${where}: \${part.className} crosses its box\`);
      }
    }
  }
  const pending = [...document.querySelectorAll('.today .yours-row[data-state="pending"]')];
  for (const request of pending) {
    const cells = [...request.children].map(cell => cell.className).join(" ");
    if (!request.matches(".yours-section .yours-row") ||
        cells !== "today-tile yours-where yours-where--one yours-what yours-status yours-open yours-when")
      faults.push(\`pending \${request.dataset.request}: outside the six-column row\`);
  }
  return { faults, pending: pending.length };
})()`;

async function grab(window: BrowserWindow): Promise<Pixels> {
  const image = nativeImage.createFromBuffer((await window.webContents.capturePage()).toPNG());
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap();
  assert.equal(bitmap.length, width * height * 4, "Invalid capture bitmap");
  return { width, height, bitmap };
}

/** Today's whole frame: the window at rest with its pane stitched to full height. */
export async function captureTodayFrame(
  context: Pick<TodayCaptureContext, "window" | "rendered">,
  path: string,
) {
  const { window, rendered } = context;
  const page: PaneGeometry = await window.webContents.executeJavaScript(`(() => {
    const scroller = ${SCROLLER};
    scroller.scrollTop = 0;
    if (scroller.offsetWidth - scroller.clientWidth - 2 * scroller.clientLeft === 0)
      scroller.style.scrollbarWidth = "none";
    const { left, top } = scroller.getBoundingClientRect();
    return { width: innerWidth, height: innerHeight, left: left + scroller.clientLeft, top: top + scroller.clientTop,
      clientWidth: scroller.clientWidth, clientHeight: scroller.clientHeight, scrollHeight: scroller.scrollHeight };
  })()`);
  await rendered(`${SCROLLER}.scrollTop === 0`);
  const blocks: MorningEvidence["blocks"] =
    await window.webContents.executeJavaScript(blocksScript);
  const image = await stitchPane(page, await grab(window), async (target) => {
    await window.webContents.executeJavaScript(`void (${SCROLLER}.scrollTop = ${target})`);
    await rendered(`Math.abs(${SCROLLER}.scrollTop - ${target}) < 1`);
    const scrolled: number = await window.webContents.executeJavaScript(`${SCROLLER}.scrollTop`);
    const over: string[] = await window.webContents.executeJavaScript(overBarScript);
    assert.deepEqual(over, [], `Today scrolled to ${scrolled} must not draw over the centre bar`);
    return { scrolled, strip: await grab(window) };
  });
  await window.webContents.executeJavaScript(
    `{ const scroller = ${SCROLLER}; scroller.scrollTop = 0; scroller.style.scrollbarWidth = ""; }`,
  );
  writeFileSync(
    path,
    nativeImage
      .createFromBitmap(image.bitmap, { width: image.width, height: image.height })
      .toPNG(),
  );
  const pageHeight = page.height + Math.max(0, page.scrollHeight - page.clientHeight);
  return { ...page, pageHeight, blocks };
}

export async function showToday(
  context: TodayCaptureContext,
  snapshot: ViewSnapshot,
  hash: string,
  appearance: "light" | "dark",
  viewportWidth: number,
  palette: "warm" | "neutral" = "warm",
) {
  const { window, rendered, fixture } = context;
  await window.webContents.executeJavaScript(`{
    localStorage.removeItem("spi-code.panes");
    localStorage.setItem("spi-code.appearance", ${JSON.stringify(appearance)});
    localStorage.setItem("spi-code.palette", ${JSON.stringify(palette)});
    location.hash = ${JSON.stringify(hash)};
  }`);
  const loaded = once(window.webContents, "did-finish-load");
  window.webContents.reload();
  await loaded;
  await rendered('document.querySelector(".shell [data-sidebar-row=settings]")');
  fixture("view.snapshot", snapshot);
  fixture("sweep.status", context.sweepStatus);
  fixture("setup.state", context.setupState);
  await rendered(
    `document.querySelector(".today .today-frame") && !document.querySelector(".today-leaving") && document.documentElement.dataset.theme === ${JSON.stringify(appearance)} && document.documentElement.dataset.palette === ${JSON.stringify(palette)} && ${viewportNear("innerWidth", viewportWidth)}`,
  );
}

/**
 * At a fractional ratio a 752 px window can draw a 521.6 px centre, and no whole window size
 * draws 520 exactly, so the window takes the narrowest size whose centre is not under it: under
 * it the sidebar folds away.
 */
async function sizeCentre(
  context: TodayCaptureContext,
  viewport: number,
  expected: number,
  show: (width: number) => Promise<void>,
) {
  const measure = (): Promise<number> =>
    context.window.webContents.executeJavaScript(
      'document.querySelector(".centre-body").getBoundingClientRect().width',
    );
  const scale: number = await context.window.webContents.executeJavaScript("devicePixelRatio");
  let centre = await measure();
  for (let attempt = 0; attempt < 3 && !widthNotUnder(centre, expected, scale); attempt++) {
    viewport =
      centre < expected
        ? viewport + Math.ceil(expected - centre)
        : viewport - Math.max(1, Math.floor(centre - expected));
    context.window.setContentSize(viewport, 800);
    await show(viewport);
    centre = await measure();
  }
  return viewport;
}

/**
 * Today on the calm, busy and bad mornings at each width and appearance, with its first row's card
 * pinned, and busy with Sync PR pressed, each captured as the whole frame so blocks
 * below the window's fold are in the image.
 */
export async function captureMornings(
  context: TodayCaptureContext,
  mornings: Record<Morning, { snapshot: ViewSnapshot; fixture: string }>,
): Promise<SmokeShot[]> {
  const { window, output, rendered } = context;
  const shots: SmokeShot[] = [];
  window.setContentSize(900, 800);
  for (const morning of ["busy", "bad"] as const) {
    await showToday(context, mornings[morning].snapshot, TODAY_HASHES.yours, "light", 900);
    await assertLabelsInside(window, `Today ${morning} at 900`);
  }
  const widths = [...new Set(MORNING_SURFACES.flatMap(({ widths }) => widths))];
  for (const viewportWidth of widths) {
    let viewport = viewportWidth;
    window.setContentSize(viewport, 800);
    for (const appearance of ["light", "dark"] as const) {
      for (const surface of MORNING_SURFACES) {
        if (!(surface.widths as readonly number[]).includes(viewportWidth)) continue;
        const { snapshot, fixture: fixtureName } = mornings[surface.morning];
        const show = (width: number) =>
          showToday(context, snapshot, TODAY_HASHES[surface.view], appearance, width);
        await show(viewport);
        if (viewportWidth === 752) {
          viewport = await sizeCentre(context, viewport, 520, show);
          context.fixture("threads.result", { threads: pendingThread(snapshot) });
          await rendered(
            surface.view === "yours"
              ? `document.querySelector('.today [data-state="pending"][data-request="${PENDING_URL}"]')`
              : "true",
          );
        }
        let opened: string | undefined;
        if (surface.open) {
          await window.webContents.executeJavaScript(
            '(document.querySelector(".today [data-section] .yours-row .yours-what .row-card-trigger") ?? document.querySelector(".today [data-section] .yours-row .yours-where .row-card-trigger")).click()',
          );
          await rendered(
            `(() => { const card = document.querySelector(".today .yours-row .row-card[data-pinned][data-shown]");
              const body = card?.querySelector(".row-card-body");
              return !!body && getComputedStyle(body).display !== "none" && body.getBoundingClientRect().height > 0 &&
                card.querySelector(".row-card-trigger").getAttribute("aria-expanded") === "true" &&
                !document.querySelector(".today .yours-body, .today .opened-body, .today [data-expanded]"); })()`,
          );
          opened = await window.webContents.executeJavaScript(
            'document.querySelector(".today .yours-row .row-card[data-pinned] .row-card-trigger").getAttribute("aria-label")',
          );
        }
        await assertLabelsInside(window, `Today ${surface.id} at ${viewportWidth}`);
        if (viewportWidth === 752) {
          const [centre, scale]: [number, number] = await window.webContents.executeJavaScript(
            '[document.querySelector(".centre-body").getBoundingClientRect().width, devicePixelRatio]',
          );
          assert.ok(
            widthNotUnder(centre, 520, scale),
            `Today busy at ${viewportWidth}: centre ${centre} at ${scale}x, not 520`,
          );
          const probe: RailProbe = await window.webContents.executeJavaScript(railProbeScript);
          assert.deepEqual(
            railFaults(probe),
            [],
            `Today busy at the 520 centre (${appearance}): the flow restacks onto a rail that lands on Main`,
          );
          const narrow: { faults: string[]; pending: number } =
            await window.webContents.executeJavaScript(narrowRowsScript);
          assert.deepEqual(
            narrow.faults,
            [],
            `Today busy at the 520 centre (${appearance}): every Yours row, pending requests included, restacks to two lines`,
          );
          assert.equal(
            narrow.pending,
            surface.view === "yours" ? 1 : 0,
            `Today busy at the 520 centre (${appearance}): the pending request draws on Yours only`,
          );
        }
        const geometry = [await context.measure("window")];
        const [headline, members, tab, pressed, todayCount, ...qualifiers]: [
          string,
          Record<string, string[]>,
          string,
          string,
          string,
          ...string[],
        ] = await window.webContents.executeJavaScript(`[
          document.querySelector(".today .today-calm")?.textContent.trim() ?? "",
          ${DRAWN_MEMBERS},
          document.querySelector('.today .today-tab[aria-selected="true"]')?.dataset.todayTab ?? "",
          [...document.querySelectorAll('.today .fleet-flow [aria-pressed="true"]')].map(item => item.closest(".fleet-cell")?.dataset.station ?? item.closest(".fleet-cell")?.dataset.door ?? "").join(" "),
          document.querySelector('[data-sidebar-row=today] .sidebar-mark[data-mark=count]')?.textContent.trim() ?? "",
          document.getElementById(document.querySelector("[data-sweep-line]")?.getAttribute("aria-labelledby") ?? "")?.textContent ?? "",
          document.querySelector("main .today-read-gap")?.dataset.tip ?? ""
        ]`);
        const file = `${surface.id}-${viewportWidth}-${appearance}.png`;
        const path = join(output, file);
        const page = await captureTodayFrame(context, path);
        const saved = nativeImage.createFromPath(path);
        const image = assertSmokeImage(surface.id, {
          ...saved.getSize(),
          bitmap: saved.toBitmap(),
          bytes: readFileSync(path).length,
        });
        const shot: SmokeShot = {
          surface: surface.id,
          viewportWidth,
          appearance,
          file: `views/${file}`,
          geometry,
          ...image,
          qualifiers: qualifiers.map((text) => text ?? ""),
          morning: {
            morning: surface.morning,
            fixture: fixtureName,
            open: surface.open,
            view: surface.view,
            sections: morningSections(surface.morning, surface.open, viewportWidth, surface.view),
            headline: headline ?? "",
            members: membersText(members),
            lineMembers: lineMembersText(snapshot.briefing.lines),
            ...(surface.view === "sync"
              ? { filtered: lineMembersText(fleetLines(snapshot.briefing.lines ?? [], "sync")) }
              : {}),
            tab: tab ?? "",
            pressed: pressed ?? "",
            todayCount: todayCount ?? "",
            coreTodayCount: todayCounts(snapshot.briefing).total,
            expectedTodayCount: snapshotTodayCount(snapshot.briefing.lines),
            viewportHeight: page.height,
            scrollHeight: page.scrollHeight,
            clientHeight: page.clientHeight,
            pageHeight: page.pageHeight,
            blocks: page.blocks,
            ...(opened === undefined ? {} : { opened }),
          },
        };
        assertMorningEvidence(surface, shot);
        console.log(
          `Packaged Today ${surface.id}/${viewportWidth}/${appearance}: page ${page.pageHeight} of window ${page.height} (pane ${Math.round(page.top)}+${page.clientHeight}), blocks ${page.blocks.map(({ name, top, height }) => `${name}@${Math.round(top)}+${Math.round(height)}`).join(" ")}${qualifiers[1] ? `; not read "${qualifiers[1]}"` : ""}`,
        );
        shots.push(shot);
        if (surface.view === "yours" && !surface.open && appearance === "light")
          await assertFlowSteady(context, `${surface.id}/${viewportWidth}`);
      }
    }
  }
  return shots;
}
