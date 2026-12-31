// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ViewSnapshot } from "@spi-code/contracts";
import { ipcMain } from "electron";
import type { SmokePageContext } from "./smoke-security.js";
import type { RestartUpdateResult, UpdateSnapshot } from "./updates/state.js";

const RESTART_CHANNEL = "updates:restart";
const PINS_KEY = "spi-code.sidebar.pins.v4";
const release = { version: "0.1.0", commit: "1713713", dev: false };
const ready: UpdateSnapshot = { ...release, status: "downloaded", updateVersion: "0.2.0" };
const known: RestartUpdateResult = { status: "needs-confirmation", version: "0.2.0", count: 2 };
const unknown: RestartUpdateResult = {
  status: "needs-confirmation",
  version: "0.2.0",
  count: null,
};

/** Each state, the status its bar shows (a check keeps the last answer) and the bar's words. */
const ABOUT_STATES: readonly [string, string, string, UpdateSnapshot][] = [
  ["ready", "downloaded", "0.2.0 is ready", ready],
  [
    "up-to-date",
    "up-to-date",
    "Up to date",
    { ...release, status: "up-to-date", checkedAt: "2026-11-06T15:04:00.000Z" },
  ],
  ["checking", "up-to-date", "Up to date", { ...release, status: "checking" }],
  [
    "downloading",
    "downloading",
    "Downloading 0.2.0",
    { ...release, status: "downloading", updateVersion: "0.2.0", percent: 40 },
  ],
  [
    "error-feed",
    "error",
    "Couldn't check · the release feed couldn't be read",
    { ...release, status: "error", reason: "release feed could not be read" },
  ],
  [
    "error-download",
    "error",
    "Couldn't download the update",
    { ...release, status: "error", reason: "download failed" },
  ],
  [
    "error-install",
    "error",
    "0.2.0 couldn't install",
    {
      ...release,
      status: "error",
      reason: "macOS update staging timed out",
      updateVersion: "0.2.0",
    },
  ],
  [
    "off-dev",
    "disabled",
    "Updates off · this is a development build",
    { version: "0.0.0", commit: "1713713", dev: true, status: "disabled", reason: "dev" },
  ],
  [
    "off-switch",
    "disabled",
    "Updates off · SPI_CODE_DISABLE_AUTO_UPDATE is set",
    { ...release, status: "disabled", reason: "switch" },
  ],
];

/**
 * Settings → About in each update state, the update band, the band waiting behind Undo, and main's
 * two warnings in About and on the band, from fixture update states and restart answers.
 */
export async function captureAbout(
  context: SmokePageContext,
  snapshot: ViewSnapshot,
): Promise<string[]> {
  const { window, output, rendered } = context;
  const contents = window.webContents;
  const js = <T>(script: string): Promise<T> => contents.executeJavaScript(script);
  const files: string[] = [];
  const figures: string[] = [];
  const answers: RestartUpdateResult[] = [];
  const capture = async (file: string, selector: string | null, caption: string) => {
    const rect = selector
      ? await js<{ x: number; y: number; width: number; height: number } | null>(`(() => {
          const rect = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();
          return rect && { x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
        })()`)
      : undefined;
    assert(rect !== null, `${file}: ${selector} is out of sight`);
    writeFileSync(join(output, file), (await contents.capturePage(rect)).toPNG());
    files.push(file);
    figures.push(
      `<figure><figcaption>${caption}</figcaption><img src="${file}" alt="${caption}"></figure>`,
    );
  };
  const state = (snapshot: UpdateSnapshot) => contents.send("updates:state", snapshot);
  const text = (selector: string) =>
    js<string | null>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  const savedPins = await js<string | null>(`localStorage.getItem(${JSON.stringify(PINS_KEY)})`);
  const restorePins =
    savedPins === null
      ? `localStorage.removeItem(${JSON.stringify(PINS_KEY)});`
      : `localStorage.setItem(${JSON.stringify(PINS_KEY)}, ${JSON.stringify(savedPins)});`;
  ipcMain.removeHandler(RESTART_CHANNEL);
  ipcMain.handle(RESTART_CHANNEL, () => answers.shift() ?? { status: "refused" });
  try {
    for (const theme of ["light", "dark"] as const) {
      window.setContentSize(1000, 800);
      await js(`{
        localStorage.removeItem("spi-code.panes");
        localStorage.removeItem("spi-code.update-later");
        localStorage.setItem("spi-code.appearance", ${JSON.stringify(theme)});
        location.hash = "#today";
      }`);
      const loaded = once(contents, "did-finish-load");
      contents.reload();
      await loaded;
      await rendered(
        `document.querySelector(".shell [data-sidebar-row=settings]") && document.documentElement.dataset.theme === "${theme}"`,
      );
      context.fixture("setup.state", context.setupState);
      context.fixture("view.snapshot", snapshot);

      for (const [name, shown, words, snapshot] of ABOUT_STATES) {
        state(snapshot);
        if (name === "ready") {
          await js(`document.querySelector(".shell [data-sidebar-row=settings]").click()`);
          await rendered('document.querySelector("[role=dialog].settings")');
          await js(`{
            const general = document.querySelector(".settings-tabs [data-section=general]");
            general.focus();
            general.click();
          }`);
        }
        await rendered(
          `document.querySelector("[data-settings-section=general] .about-status[data-update-status=${shown}] .about-clip")?.textContent === ${JSON.stringify(words)}`,
        );
        if (name === "checking")
          assert.equal(await text("[data-settings-section=general] .about-check"), "Checking");
        await capture(
          `about-${name}-${theme}.png`,
          name === "ready" ? null : "[role=dialog].settings",
          `About, ${name} (${theme})`,
        );
      }

      state(ready);
      await js(`document.querySelector(".about-primary").click()`);
      await rendered(
        `document.querySelector("[data-settings-section=general] .about-status[data-update-status=downloaded] [role=status]")?.textContent === "Didn't restart · 0.2.0 is still ready"`,
      );
      await capture(
        `about-refused-${theme}.png`,
        "[role=dialog].settings",
        `About, refused (${theme})`,
      );
      for (const [name, answer] of [
        ["known", known],
        ["unknown", unknown],
      ] as const) {
        answers.push(answer);
        await js(`document.querySelector(".about-primary").click()`);
        await rendered('document.querySelector("[data-restart-answer=confirm]")');
        assert.equal(
          await text("[data-restart-answer=confirm] .about-clip"),
          name === "known" ? "Restarting stops 2 turns" : "Restarting may stop turns",
        );
        assert.equal(
          await js<string>(
            `document.querySelector("[data-restart-answer=confirm]").getAttribute("title")`,
          ),
          name === "known"
            ? "2 turns in progress will be stopped"
            : "Turns in progress may be stopped",
        );
        await capture(
          `about-warning-${name}-${theme}.png`,
          "[role=dialog].settings",
          `About, ${name} count (${theme})`,
        );
        await js(
          `[...document.querySelectorAll(".about-card button")].find(item => item.textContent === "Not yet").click()`,
        );
        await rendered('!document.querySelector("[data-restart-answer]")');
      }
      await js(`document.querySelector("[aria-label='Close settings']").click()`);
      await rendered('!document.querySelector("[role=dialog]")');

      await rendered('document.querySelector(".update-band button")');
      assert.equal(await text(".update-band"), "SPI Code 0.2.0 is ready ·Restart·Later");
      await capture(
        `band-ready-${theme}.png`,
        "#app-sidebar[data-state=expanded]",
        `Band, the slot free (${theme})`,
      );
      for (const [name, answer, words] of [
        ["known", known, "2 turns in progress will be stopped ·"],
        ["unknown", unknown, "Turns in progress may be stopped ·"],
      ] as const) {
        answers.push(answer);
        await js(`document.querySelector(".update-band button").click()`);
        await rendered(
          `document.querySelector(".update-band-text")?.textContent === ${JSON.stringify(words)}`,
        );
        await capture(
          `band-warning-${name}-${theme}.png`,
          "#app-sidebar[data-state=expanded]",
          `Band, ${name} count (${theme})`,
        );
        await js(
          `[...document.querySelectorAll(".update-band button")].find(item => item.textContent === "Not yet").click()`,
        );
        await rendered(
          'document.querySelector(".update-band-text")?.textContent === "SPI Code 0.2.0 is ready ·"',
        );
      }

      await js('location.hash = "#service/partition"');
      await rendered('document.querySelector(".centre-end .pin-control")');
      if (
        await js<boolean>('!!document.querySelector(".centre-end .pin-control[data-pinned=true]")')
      )
        await js('document.querySelector(".centre-end .pin-control").click()');
      else {
        await js('document.querySelector(".centre-end .pin-control").click()');
        await rendered('document.querySelector(".centre-end .pin-control[data-pinned=true]")');
        await js('document.querySelector(".centre-end .pin-control").click()');
      }
      await rendered('document.querySelector(".pin-notice[data-placement=sidebar] button")');
      await js(
        'document.querySelector(".pin-notice[data-placement=sidebar]").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))',
      );
      await rendered('document.querySelector(".update-band:empty")');
      await capture(
        `band-undo-${theme}.png`,
        "#app-sidebar[data-state=expanded]",
        `Band waiting behind Undo (${theme})`,
      );
      await js('document.querySelector(".pin-notice-undo").click()');
      await rendered(
        '!document.querySelector(".pin-notice[data-placement=sidebar] button") && document.querySelector(".update-band button")',
      );
      await capture(
        `band-undo-clears-${theme}.png`,
        "#app-sidebar[data-state=expanded]",
        `Band after Undo clears (${theme})`,
      );
      await js(`{ ${restorePins} location.hash = "#today"; }`);
    }
  } finally {
    ipcMain.removeHandler(RESTART_CHANNEL);
    ipcMain.handle(RESTART_CHANNEL, () => ({ status: "refused" }));
    await js(`{
      ${restorePins}
      localStorage.removeItem("spi-code.update-later");
      location.hash = "#today";
    }`);
    const loaded = once(contents, "did-finish-load");
    contents.reload();
    await loaded;
    await rendered('document.querySelector(".shell [data-sidebar-row=settings]")');
  }
  writeFileSync(
    join(output, "about.html"),
    `<!doctype html><meta charset="utf-8"><title>About and the update band</title><style>body{font:14px system-ui;padding:24px}figure{margin:24px 0}figcaption{margin-bottom:8px}img{max-width:100%}</style><h1>Settings → About and the update band</h1><p>Compare with design/spi-code-settings.md, About, and design/spi-code-window.md, The sidebar's frame.</p>${figures.join("")}`,
  );
  return files;
}
