// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  clearStaleWindowsPackages,
  stopThreadRuntimeMessage,
  windowsConfinementEnabled,
} from "@spi-code/host";
import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  MessageChannelMain,
  type MessagePortMain,
  nativeTheme,
  powerMonitor,
  shell,
  type UtilityProcess,
  utilityProcess,
} from "electron";
import { clipboardHandler } from "./clipboard.js";
import { externalLinkHandlers } from "./external-links.js";
import { hostLaunch } from "./host-launch.js";
import { QUIT_BUDGET_MS, stopHostTree } from "./host-tree.js";
import { createInterruptNotifications } from "./interrupts.js";
import { windowLeave, windowLeaveSignal } from "./leave.js";
import {
  createLifecycle,
  hostGone,
  leaseReleaseWaitMs,
  stopHostAndReleaseLeases,
  stopWithin,
} from "./lifecycle.js";
import { createOutageNotifications } from "./outage.js";
import { HostSupervisor, hostPortCallbacks } from "./supervisor.js";
import { createSweepTray, trayChannel } from "./tray.js";
import { addUpdateMenu, bindDesktopUpdates } from "./updates/desktop.js";
import { installFailureReason } from "./updates/install-failure.js";
import { wakeSweep } from "./wake.js";
import { bindTitleBarAppearance, windowTitleBarOptions } from "./window-chrome.js";
import { showDestination } from "./window-navigation.js";

export function createDesktop({
  smoke,
  proof,
  onError,
}: {
  smoke: boolean;
  proof: boolean;
  onError(error: unknown): void;
}) {
  const desktopDir = fileURLToPath(new URL("..", import.meta.url));
  const hostEntry = app.isPackaged
    ? join(app.getAppPath(), "scripts/packaged-host.mjs")
    : fileURLToPath(new URL("../../../packages/host/dist/main.js", import.meta.url));
  const windowEntry = app.isPackaged
    ? join(app.getAppPath(), "apps/window/build/index.html")
    : fileURLToPath(new URL("../../window/build/index.html", import.meta.url));
  const dockIcon = fileURLToPath(
    new URL("../../../assets/icons/spi-code-512.png", import.meta.url),
  );
  let child: UtilityProcess | undefined;
  let supervisor: HostSupervisor<UtilityProcess> | undefined;
  let hostPorts: ReturnType<typeof hostPortCallbacks<MessagePortMain>> | undefined;
  let tray: ReturnType<typeof createSweepTray> | undefined;
  let interrupts: ReturnType<typeof createInterruptNotifications> | undefined;
  let outage: ReturnType<typeof createOutageNotifications> | undefined;
  let relay: ReturnType<typeof trayChannel<MessagePortMain>> | undefined;
  let wake: ReturnType<typeof wakeSweep> | undefined;
  let storePath: string | undefined;
  let leaving: ReturnType<typeof windowLeave> | undefined;
  const managesPackages = process.platform === "win32" && windowsConfinementEnabled();
  const leaseWindow = { claimed: false };
  /** The first Windows stop's end: its tree's budget and the lease release's wait. */
  let stopDeadline: number | undefined;
  let exitConfirmed: UtilityProcess | undefined;
  /** Set by the first Windows stop: a host started after it would outlive quit unstopped. */
  let stopBegun = false;
  function clearPackages(): void {
    if (managesPackages && storePath)
      clearStaleWindowsPackages(join(dirname(storePath), "thread-runtime"));
  }

  function killHost(): void {
    if (!child?.pid) throw new Error("Host has no pid to kill");
    process.kill(child.pid, "SIGKILL");
  }

  async function stopHost(): Promise<void> {
    if (process.platform !== "win32") return stopHostOutsideWindows();
    stopBegun = true;
    // No restart may replace the host between its pid's capture and its stop.
    supervisor?.hold();
    const host = child;
    const pid = host?.pid;
    if (managesPackages && !exitConfirmed) host?.postMessage(stopThreadRuntimeMessage);
    stopDeadline ??= performance.now() + QUIT_BUDGET_MS + leaseReleaseWaitMs();
    const stop = async () => {
      if (supervisor) {
        await supervisor.stop();
        return;
      }
      if (!host) return;
      const exited = once(host, "exit");
      if (!host.kill()) throw new Error("Could not kill host");
      await exited;
      if (child === host) child = undefined;
    };
    const kill = () => {
      if (!pid) throw new Error("Host has no pid to kill");
      process.kill(pid, "SIGKILL");
    };
    const gone = hostGone(pid);
    const carry = { ms: 0 };
    // Listened for from the capture on, so a stop that fails still ends at this host's exit.
    const reported =
      gone && host ? new Promise<void>((resolve) => host.once("exit", () => resolve())) : undefined;
    await stopHostAndReleaseLeases(
      async () => {
        // A failed quit's cleanup stops again; a host whose exit was confirmed needs no new capture.
        if (host && host === exitConfirmed) return;
        await stopHostTree(pid, () =>
          stopWithin(stop, kill, gone && reported ? { gone, reported, carry } : {}),
        );
        clearPackages();
        exitConfirmed = host;
      },
      storePath,
      undefined,
      { window: leaseWindow, carry, budgetMs: QUIT_BUDGET_MS },
    );
  }

  /** Restarts run until the supervisor's stop, and the kill reads the host current at the kill. */
  async function stopHostOutsideWindows(): Promise<void> {
    const stop = async () => {
      if (supervisor) {
        await supervisor.stop();
        return;
      }
      if (!child) return;
      const exited = once(child, "exit");
      if (!child.kill()) throw new Error("Could not kill host");
      await exited;
      child = undefined;
    };
    await stopHostAndReleaseLeases(
      () => stopHostTree(child?.pid, () => stopWithin(stop, killHost)),
      storePath,
      undefined,
      { window: leaseWindow },
    );
  }

  function forkHost(args: string[]): UtilityProcess {
    const launch = hostLaunch(app.isPackaged, smoke, proof, process.env);
    const host = utilityProcess.fork(hostEntry, [...args, ...launch.args], {
      env: launch.env,
      serviceName: "SPI Code host",
      stdio: "pipe",
    });
    child = host;
    host.stderr?.on("data", (data: Buffer) => process.stderr.write(data));
    host.stdout?.on("data", (data: Buffer) => process.stdout.write(data));
    host.once("exit", () => {
      if (child === host) {
        child = undefined;
        relay?.dispose();
        clearPackages();
      }
      tray?.disconnected();
    });
    return host;
  }

  function dispose(): void {
    hostPorts?.dispose();
    relay?.dispose();
    wake?.dispose();
    tray?.dispose();
    interrupts?.dispose();
    outage?.dispose();
  }

  async function start() {
    let updates: ReturnType<typeof bindDesktopUpdates> | undefined;
    const lifecycle = createLifecycle(app, {
      onQuitStart: () => updates?.stop(),
      prepareInstall: () => updates?.prepareInstall(),
      onInstallError: (error) => console.warn(`Updates: ${installFailureReason(error)}`),
      stopHost,
      dispose,
      onError,
      leave: () => leaving?.leave() ?? Promise.resolve(),
    });
    if (!lifecycle) return;
    await app.whenReady();
    if (process.platform === "darwin") powerMonitor.on("shutdown", lifecycle.markSessionEnd);
    if (!app.isPackaged && process.platform === "darwin") {
      try {
        app.dock?.setIcon(dockIcon);
      } catch (error) {
        console.warn("Could not set the Dock icon", error);
      }
    }
    const dataDir = smoke
      ? join(app.getPath("userData"), "smoke", randomUUID())
      : app.getPath("userData");
    mkdirSync(dataDir, { recursive: true });
    storePath = join(dataDir, "runs.sqlite");
    const window = new BrowserWindow({
      width: smoke ? 1280 : 900,
      height: smoke ? 800 : 650,
      minWidth: 740,
      useContentSize: true,
      show: !smoke,
      ...windowTitleBarOptions(nativeTheme.shouldUseDarkColors, process.platform),
      webPreferences: {
        preload: app.isPackaged
          ? join(app.getAppPath(), "apps/desktop/src/preload.cjs")
          : join(desktopDir, "src/preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        additionalArguments: proof ? ["--spi-proof", ...(smoke ? ["--spi-smoke"] : [])] : [],
      },
    });
    lifecycle.setWindow(window);
    const windowUpdates = bindDesktopUpdates(window, {
      smoke,
      proof,
      dataDir,
      countTurns: () => {
        lifecycle.noteAppUse();
        return child && relay?.activeTurnCount();
      },
      isQuitting: () => lifecycle.ending() !== undefined,
      restart: lifecycle.restart,
    });
    updates = windowUpdates;
    addUpdateMenu(() => {
      if (!windowUpdates.check()) return;
      showDestination(lifecycle.open, window.webContents, { to: "about" });
    });
    leaving = windowLeave(windowLeaveSignal(window, () => relay?.connected() ?? false));
    tray = createSweepTray(lifecycle.open, () => void lifecycle.quit().catch(onError), {
      hidden: () => window.isDestroyed() || !window.isVisible() || window.isMinimized(),
      request: (message) => {
        lifecycle.noteAppUse();
        return relay?.request(message) ?? false;
      },
      viewSweep: () => showDestination(lifecycle.open, window.webContents, { to: "evidence" }),
      // AU-09: the dock carries the Today count on macOS; Windows reads it in the tooltip.
      ...(process.platform === "darwin"
        ? { badge: (text: string) => app.dock?.setBadge(text) }
        : {}),
    });
    wake = wakeSweep(powerMonitor, (message) => relay?.request(message) ?? false);
    interrupts = createInterruptNotifications({
      focused: () => !window.isDestroyed() && window.isFocused(),
      open: (destination) => showDestination(lifecycle.open, window.webContents, destination),
    });
    outage = createOutageNotifications({
      focused: () => !window.isDestroyed() && window.isFocused(),
      open: (destination) => showDestination(lifecycle.open, window.webContents, destination),
      power: powerMonitor,
    });
    relay = trayChannel(
      () => new MessageChannelMain(),
      (message) => {
        leaving?.observe(message);
        wake?.observe(message);
        tray?.observe(message);
        interrupts?.observe(message);
        outage?.observe(message);
      },
      interrupts.outgoing,
    );
    const channels: MessageChannelMain[] = [];
    hostPorts = hostPortCallbacks(() => {
      assert(relay);
      const channel = relay.connect();
      if (smoke) channels.push(channel);
      return channel;
    }, window);
    let deniedPermissionRequests = 0;
    window.webContents.session.setPermissionCheckHandler(() => false);
    window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => {
      deniedPermissionRequests++;
      callback(false);
    });
    const externalLinks = externalLinkHandlers(window.webContents, {
      openExternal: (url) => shell.openExternal(url),
      warn: (message) => console.warn(message),
    });
    ipcMain.handle("external:open", externalLinks.openFromRenderer);
    ipcMain.handle(
      "clipboard:write",
      clipboardHandler(window.webContents, {
        writeText: (text) => clipboard.writeText(text),
        warn: (message) => console.warn(message),
      }),
    );
    window.on("closed", () => {
      ipcMain.removeHandler("external:open");
      ipcMain.removeHandler("clipboard:write");
    });
    bindTitleBarAppearance(ipcMain, window, process.platform);
    window.webContents.setWindowOpenHandler(externalLinks.windowOpen);
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    const hostStorePath = storePath;
    const ports = hostPorts;
    return {
      window,
      dataDir,
      storePath: hostStorePath,
      channels,
      tray,
      deniedPermissionRequests: () => deniedPermissionRequests,
      updateState: windowUpdates.state,
      currentHost: () => {
        assert(child, "Supervised utility process is missing");
        return child;
      },
      startHost(
        args = () => [hostStorePath],
        clock?: ConstructorParameters<typeof HostSupervisor<UtilityProcess>>[0]["clock"],
      ) {
        if (stopBegun) return;
        supervisor = new HostSupervisor<UtilityProcess>({
          spawn: () => forkHost(args()),
          onSpawn: ports.onSpawn,
          onGiveUp: ports.onGiveUp,
          ...(clock ? { clock } : {}),
        });
        supervisor.start();
      },
      loadWindow: () => window.loadFile(windowEntry),
      stopHost,
      dispose,
    };
  }

  return {
    start,
    stopHost,
    stopDeadline: () => stopDeadline,
    disposeHostPorts: () => hostPorts?.dispose(),
  };
}

export type DesktopHandles = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createDesktop>["start"]>>
>;
