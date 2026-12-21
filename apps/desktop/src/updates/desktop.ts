// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { app, autoUpdater, type BrowserWindow, ipcMain, Menu, MenuItem, shell } from "electron";
import type { InstallUpdate } from "../lifecycle.js";
import { createUpdateController, type DownloadedUpdate } from "./controller.js";
import { createGitHubUpdater } from "./github.js";
import { installMacUpdate, installWindowsUpdate } from "./install.js";
import { readInstallFailure, recordInstallFailure } from "./install-failure.js";
import { createRestartHandler } from "./restart.js";
import { type BuildInfo, disabledReason, type UpdateSnapshot, type UpdateState } from "./state.js";

const STATE_CHANNEL = "updates:state";
const CHECK_CHANNEL = "updates:check";
const NOTICES_CHANNEL = "updates:notices";
const RESTART_CHANNEL = "updates:restart";

export function updaterModulePath(): string {
  return createRequire(import.meta.url).resolve("electron-updater");
}

function buildInfo(): BuildInfo {
  const version = app.getVersion();
  const dev = !app.isPackaged || version === "0.0.0";
  let commit = "unknown";
  if (app.isPackaged) {
    try {
      const manifest = JSON.parse(readFileSync(join(app.getAppPath(), "package.json"), "utf8"));
      const stamp: unknown = manifest?.spiCode?.commit;
      if (typeof stamp === "string" && /^[0-9a-f]{7}$/u.test(stamp)) commit = stamp;
    } catch {
      console.warn("Updates: build stamp could not be read");
    }
  }
  return { version, commit, dev };
}

export function bindDesktopUpdates(
  window: BrowserWindow,
  {
    smoke,
    proof,
    dataDir,
    countTurns,
    isQuitting,
    restart,
  }: {
    smoke: boolean;
    proof: boolean;
    dataDir: string;
    countTurns(): Promise<number | undefined> | undefined;
    isQuitting(): boolean;
    restart(install: InstallUpdate): boolean | Promise<boolean>;
  },
) {
  const contents = window.webContents;
  const build = buildInfo();
  const reason = disabledReason({
    smoke,
    proof,
    disable: process.env.SPI_CODE_DISABLE_AUTO_UPDATE,
    packaged: app.isPackaged,
    version: build.version,
    hasConfig: () => existsSync(join(process.resourcesPath, "app-update.yml")),
  });
  let initial: UpdateState = reason ? { status: "disabled", reason } : { status: "idle" };
  let driver: ReturnType<typeof createGitHubUpdater>["driver"] | undefined;
  if (!reason) {
    try {
      if (process.platform !== "darwin" && process.platform !== "win32")
        throw new Error("unsupported platform");
      ({ driver } = createGitHubUpdater(process.platform));
      if (process.platform === "darwin") {
        const failure = readInstallFailure(dataDir, build.version);
        if (failure)
          initial = { status: "error", reason: failure.reason, updateVersion: failure.version };
      }
    } catch {
      initial = { status: "error", reason: "updater could not start" };
    }
  }

  let stopped = false;
  let loaded = false;
  const send = (state: UpdateState) => {
    if (!stopped && loaded && !contents.isDestroyed()) {
      const snapshot: UpdateSnapshot = { ...build, ...state };
      contents.send(STATE_CHANNEL, snapshot);
    }
  };
  const updates = createUpdateController({ initial, ...(driver ? { driver } : {}), send });
  const install =
    (update: DownloadedUpdate): InstallUpdate =>
    async (restart, allowNativeQuit) => {
      if (process.platform === "win32") return installWindowsUpdate(update, restart);
      try {
        return await installMacUpdate(update, restart, allowNativeQuit, autoUpdater, app);
      } catch (error) {
        recordInstallFailure(dataDir, update.version, error);
        throw error;
      }
    };
  ipcMain.handle(
    RESTART_CHANNEL,
    createRestartHandler({
      contents,
      prepare: updates.prepareInstall,
      countTurns,
      isQuitting,
      restart: (update) => restart(install(update)),
    }),
  );
  const ready = () => {
    loaded = true;
    send(updates.state());
    updates.ready();
  };
  contents.on("did-finish-load", ready);
  const allowed = (event: Electron.IpcMainInvokeEvent, args: unknown[]) =>
    !stopped &&
    args.length === 0 &&
    event.sender === contents &&
    event.senderFrame === contents.mainFrame;
  ipcMain.handle(CHECK_CHANNEL, (event, ...args: unknown[]) => {
    if (!allowed(event, args)) return false;
    void updates.check();
    return true;
  });
  ipcMain.handle(NOTICES_CHANNEL, async (event, ...args: unknown[]) => {
    if (!allowed(event, args) || !app.isPackaged) return false;
    const path = join(process.resourcesPath, "THIRD_PARTY_NOTICES.md");
    return existsSync(path) && (await shell.openPath(path)) === "";
  });

  function stop() {
    if (stopped) return;
    stopped = true;
    updates.stop();
    contents.removeListener("did-finish-load", ready);
    ipcMain.removeHandler(CHECK_CHANNEL);
    ipcMain.removeHandler(NOTICES_CHANNEL);
  }
  window.once("closed", () => {
    stop();
    ipcMain.removeHandler(RESTART_CHANNEL);
  });
  return {
    check() {
      if (stopped) return false;
      void updates.check();
      return true;
    },
    prepareInstall() {
      const update = updates.prepareInstall();
      if (update) return install(update);
    },
    state: updates.state,
    stop,
  };
}

export function addUpdateMenu(check: () => void) {
  if (process.platform !== "darwin") return;
  const menu =
    Menu.getApplicationMenu() ??
    Menu.buildFromTemplate([
      { role: "appMenu" },
      { role: "editMenu" },
      { role: "viewMenu" },
      { role: "windowMenu" },
    ]);
  const appMenu = menu.items[0]?.submenu;
  appMenu?.insert(1, new MenuItem({ label: "Check for Updates…", click: check }));
  Menu.setApplicationMenu(menu);
}
