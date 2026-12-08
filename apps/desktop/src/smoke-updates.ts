// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, type BrowserWindow, ClipboardItem, clipboard, Menu } from "electron";
import type { SmokeReport } from "./smoke-report.js";
import { updaterModulePath } from "./updates/desktop.js";
import type { UpdateState } from "./updates/state.js";

async function until(read: () => boolean | Promise<boolean>, description: string) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (await read()) return;
    await delay(50);
  }
  assert.fail(description);
}

async function macMenuCopyPaste(window: BrowserWindow) {
  const menu = Menu.getApplicationMenu();
  const items = menu?.items.flatMap((item) => item.submenu?.items ?? []);
  assert(items?.some(({ label }) => label === "Check for Updates…"));
  assert(items?.some(({ role }) => role === "copy"));
  assert(items?.some(({ role }) => role === "paste"));
  const contents = window.webContents;
  const original = await Promise.all(
    (await clipboard.read()).map(
      async (item) =>
        new ClipboardItem(
          Object.fromEntries(
            await Promise.all(
              item.types.map(async (type) => [type, await item.getType(type)] as const),
            ),
          ),
        ),
    ),
  );
  const visible = window.isVisible();
  try {
    window.show();
    window.focus();
    contents.focus();
    await until(() => window.isFocused(), "The smoke window could not take focus for menu editing");
    await contents.executeJavaScript(`{
      const input = document.createElement("input");
      input.id = "smoke-menu-input";
      input.value = "SPI Code menu smoke";
      document.body.append(input);
      input.focus();
      input.select();
    }`);
    Menu.sendActionToFirstResponder("copy:");
    await until(
      async () => (await clipboard.readText()) === "SPI Code menu smoke",
      "The macOS Copy role failed",
    );
    await contents.executeJavaScript('document.getElementById("smoke-menu-input").value = ""');
    Menu.sendActionToFirstResponder("paste:");
    await until(
      () =>
        contents.executeJavaScript(
          'document.getElementById("smoke-menu-input").value === "SPI Code menu smoke"',
        ),
      "The macOS Paste role failed",
    );
  } finally {
    if (original.length) await clipboard.write(original);
    else clipboard.clear();
    await contents.executeJavaScript('document.getElementById("smoke-menu-input")?.remove()');
    if (!visible) window.hide();
  }
}

export async function smokeUpdates(
  window: BrowserWindow,
  state: UpdateState,
): Promise<SmokeReport["updates"]> {
  assert(state.status === "disabled" && state.reason === "smoke");
  const asar = app.getAppPath();
  const updaterFromAsar =
    asar.endsWith(".asar") &&
    updaterModulePath().startsWith(join(asar, "node_modules", "electron-updater") + sep);
  assert.equal(updaterFromAsar, app.isPackaged);
  if (app.isPackaged) {
    const notices = readFileSync(join(process.resourcesPath, "THIRD_PARTY_NOTICES.md"), "utf8");
    for (const name of ["electron-updater", "builder-util-runtime", "lazy-val"]) {
      assert(notices.includes(`\n## ${name}@`), `Packaged notices omit ${name}`);
    }
  }
  if (process.platform === "darwin") await macMenuCopyPaste(window);
  return {
    state: { status: state.status, reason: state.reason },
    updaterFromAsar,
    menuCopyPaste: process.platform === "darwin" ? "passed" : "not-applicable",
  };
}
