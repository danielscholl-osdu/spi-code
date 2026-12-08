// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { app, Menu } from "electron";
import type { SmokeReport } from "./smoke-report.js";
import { updaterModulePath } from "./updates/desktop.js";
import type { UpdateState } from "./updates/state.js";

function assertMacMenuRoles() {
  const menu = Menu.getApplicationMenu();
  const items = menu?.items.flatMap((item) => item.submenu?.items ?? []);
  assert(items?.some(({ label }) => label === "Check for Updates…"));
  assert(items?.some(({ role }) => role === "copy"));
  assert(items?.some(({ role }) => role === "paste"));
}

export function smokeUpdates(state: UpdateState): SmokeReport["updates"] {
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
  if (process.platform === "darwin") assertMacMenuRoles();
  return {
    state: { status: state.status, reason: state.reason },
    updaterFromAsar,
    menuRoles: process.platform === "darwin" ? "passed" : "not-applicable",
  };
}
