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
  dialog,
  ipcMain,
  MessageChannelMain,
  type MessagePortMain,
  nativeTheme,
  powerMonitor,
  powerSaveBlocker,
  shell,
  type UtilityProcess,
  utilityProcess,
} from "electron";
import { clipboardHandler } from "./clipboard.js";
import { externalLinkHandlers } from "./external-links.js";
import { hostLaunch } from "./host-launch.js";
import { type GhProcess, QUIT_BUDGET_MS, quitWorstCaseMs, stopHostTree } from "./host-tree.js";
import { createInterruptNotifications } from "./interrupts.js";
import { windowLeave, windowLeaveSignal } from "./leave.js";
import {
  createLifecycle,
  HOST_STOP_GRACE_MS,
  hostGone,
  leaseReleaseWaitMs,
  stopHostAndReleaseLeases,
  stopWithin,
} from "./lifecycle.js";
import { createOutageNotifications } from "./outage.js";
import { createRolloutNotifications } from "./rollout-notifications.js";
import { HostSupervisor, hostPortCallbacks } from "./supervisor.js";
import { createSweepTray, trayChannel } from "./tray.js";
import { addUpdateMenu, bindDesktopUpdates } from "./updates/desktop.js";
import { installFailureReason } from "./updates/install-failure.js";
import { focusSweep, wakeSweep } from "./wake.js";
import { bindTitleBarAppearance, windowTitleBarOptions } from "./window-chrome.js";
import { showDestination, showsThread } from "./window-navigation.js";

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
  let rolloutNotices: ReturnType<typeof createRolloutNotifications> | undefined;
  let relay: ReturnType<typeof trayChannel<MessagePortMain>> | undefined;
  let wake: ReturnType<typeof wakeSweep> | undefined;
  let focus: ReturnType<typeof focusSweep> | undefined;
  let storePath: string | undefined;
  let leaving: ReturnType<typeof windowLeave> | undefined;
  const spawnedHosts = new WeakSet<UtilityProcess>();
  const exitedHosts = new WeakSet<UtilityProcess>();
  const hostGh = new WeakMap<UtilityProcess, Map<string, GhProcess>>();
  const managesPackages = process.platform === "win32" && windowsConfinementEnabled();
  const leaseWindow = { claimed: false };
  /** The first Windows stop's end: its tree's budget and the lease release's wait. */
  let stopDeadline: number | undefined;
  let exitConfirmed: UtilityProcess | undefined;
  /** A host started after the first stop would outlive quit unstopped. */
  let stopBegun = false;
  let stopping: Promise<void> | undefined;
  const phasesEnabled = process.env.SPI_CODE_ROLLOUT_PHASES === "1";
  let rolloutBlocker: number | undefined;
  const suspendRollout = () => child?.postMessage("rollout-suspend");
  const wakeRollout = () => child?.postMessage("rollout-wake");
  function rolloutSending(active: boolean) {
    if (active && rolloutBlocker === undefined)
      rolloutBlocker = powerSaveBlocker.start("prevent-app-suspension");
    else if (!active && rolloutBlocker !== undefined) {
      powerSaveBlocker.stop(rolloutBlocker);
      rolloutBlocker = undefined;
    }
  }

  async function confirmRolloutQuit() {
    const host = child;
    if (!host || rolloutBlocker === undefined) return true;
    const answer = await dialog.showMessageBox({
      type: "warning",
      message: "A rollout is sending. Quitting pauses it.",
      buttons: ["Cancel", "Pause and quit"],
      defaultId: 0,
      cancelId: 0,
    });
    if (answer.response !== 1) return false;
    if (child !== host) return false;
    return await new Promise<boolean>((resolve) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        host.off("message", receive);
        host.off("exit", exit);
        if (error) {
          if (child === host) host.postMessage("cancel-rollout-quit");
          console.warn(error.message);
        }
        resolve(error === undefined);
      };
      const receive = (message: unknown) => {
        if (message === "rollout-paused-for-quit") finish();
        else if (message === "rollout-pause-failed")
          finish(new Error("Could not pause the rollout."));
      };
      const exit = () => finish(new Error("The rollout host stopped before confirming pause."));
      const timer = setTimeout(
        () => finish(new Error("The rollout host did not confirm pause.")),
        33_000,
      );
      host.on("message", receive);
      host.once("exit", exit);
      host.postMessage("pause-rollout-for-quit");
    });
  }
  function clearPackages(): void {
    if (managesPackages && storePath)
      clearStaleWindowsPackages(join(dirname(storePath), "thread-runtime"));
  }

  function stopHost(): Promise<void> {
    if (stopping) return stopping;
    stopBegun = true;
    supervisor?.hold();
    const current = process.platform === "win32" ? stopHostOnWindows() : stopHostOutsideWindows();
    stopping = current;
    const clear = () => {
      if (stopping === current) stopping = undefined;
    };
    void current.then(clear, clear);
    return current;
  }

  async function stopHostWhenSpawnSettles(host: UtilityProcess | undefined): Promise<void> {
    if (!supervisor) return;
    const spawned = host ? spawnedHosts.has(host) : false;
    try {
      await supervisor.stop();
    } catch (error) {
      if (!host || !(error instanceof Error) || error.message !== "Could not stop host")
        throw error;
      if (spawned) throw error;
      if (!spawnedHosts.has(host) && !exitedHosts.has(host))
        await Promise.race([once(host, "spawn"), once(host, "exit")]);
      if (!exitedHosts.has(host)) await supervisor.stop();
    }
  }

  async function waitForHostStartup(host: UtilityProcess, waitMs: number): Promise<void> {
    if (spawnedHosts.has(host) || exitedHosts.has(host)) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        host.off("spawn", finish);
        host.off("exit", finish);
        resolve();
      };
      host.once("spawn", finish);
      host.once("exit", finish);
      const timer = setTimeout(finish, waitMs);
    });
  }

  async function stopHostOnWindows(): Promise<void> {
    const host = child;
    if (managesPackages && !exitConfirmed) host?.postMessage(stopThreadRuntimeMessage);
    stopDeadline ??= performance.now() + QUIT_BUDGET_MS + leaseReleaseWaitMs();
    let graceMs = HOST_STOP_GRACE_MS;
    if (host && host.pid === undefined && !spawnedHosts.has(host) && !exitedHosts.has(host)) {
      const started = performance.now();
      await waitForHostStartup(host, graceMs);
      graceMs = Math.max(0, graceMs - (performance.now() - started));
    }
    const pid = host?.pid;
    const stop = async () => {
      if (supervisor) {
        await stopHostWhenSpawnSettles(host);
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
        await stopHostTree(
          pid,
          () =>
            stopWithin(
              stop,
              kill,
              gone && reported ? { gone, reported, carry, graceMs } : { graceMs },
            ),
          { reported: host && hostGh.get(host) },
        );
        clearPackages();
        exitConfirmed = host;
      },
      storePath,
      undefined,
      { window: leaseWindow, carry, budgetMs: QUIT_BUDGET_MS },
    );
  }

  async function stopHostOutsideWindows(): Promise<void> {
    const host = child;
    const stop = async () => {
      if (supervisor) {
        await stopHostWhenSpawnSettles(host);
        return;
      }
      if (!host) return;
      const exited = once(host, "exit");
      if (!host.kill()) throw new Error("Could not kill host");
      await exited;
      if (child === host) child = undefined;
    };
    const kill = () => {
      if (!host?.pid) throw new Error("Host has no pid to kill");
      process.kill(host.pid, "SIGKILL");
    };
    await stopHostAndReleaseLeases(
      () =>
        stopHostTree(host?.pid, () => stopWithin(stop, kill), {
          reported: host && hostGh.get(host),
        }),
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
    const reported = new Map<string, GhProcess>();
    hostGh.set(host, reported);
    host.on("message", (value: (GhProcess & { type?: string }) | null) => {
      if (value?.type !== "gh-process") return;
      const before = Date.now() - quitWorstCaseMs();
      for (const [key, { ended = before }] of reported) if (ended < before) reported.delete(key);
      reported.set(`${value.pid}:${value.started}`, value);
    });
    if (phasesEnabled) {
      host.on("message", (value: unknown) => {
        if (
          child === host &&
          value &&
          typeof value === "object" &&
          "type" in value &&
          value.type === "rollout-sending" &&
          "active" in value &&
          typeof value.active === "boolean"
        )
          rolloutSending(value.active);
        else if (child === host) rolloutNotices?.receive(value);
      });
    }
    host.stderr?.on("data", (data: Buffer) => process.stderr.write(data));
    host.stdout?.on("data", (data: Buffer) => process.stdout.write(data));
    host.once("spawn", () => spawnedHosts.add(host));
    host.once("exit", () => {
      exitedHosts.add(host);
      if (child === host) {
        rolloutSending(false);
        child = undefined;
        relay?.dispose();
        clearPackages();
      }
      tray?.disconnected();
    });
    return host;
  }

  function dispose(): void {
    rolloutSending(false);
    if (phasesEnabled) {
      powerMonitor.off("suspend", suspendRollout);
      powerMonitor.off("resume", wakeRollout);
    }
    hostPorts?.dispose();
    relay?.dispose();
    wake?.dispose();
    focus?.dispose();
    tray?.dispose();
    interrupts?.dispose();
    outage?.dispose();
    rolloutNotices?.dispose();
  }

  async function start() {
    let updates: ReturnType<typeof bindDesktopUpdates> | undefined;
    const lifecycle = createLifecycle(app, {
      ...(phasesEnabled ? { confirmQuit: confirmRolloutQuit } : {}),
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
    if (phasesEnabled) {
      powerMonitor.on("suspend", suspendRollout);
      powerMonitor.on("resume", wakeRollout);
    }
    focus = focusSweep(window, (message) => relay?.request(message) ?? false);
    interrupts = createInterruptNotifications({
      focused: () => !window.isDestroyed() && window.isFocused(),
      open: (destination) => showDestination(lifecycle.open, window.webContents, destination),
    });
    outage = createOutageNotifications({
      focused: () => !window.isDestroyed() && window.isFocused(),
      open: (destination) => showDestination(lifecycle.open, window.webContents, destination),
      power: powerMonitor,
    });
    if (phasesEnabled)
      rolloutNotices = createRolloutNotifications({
        inView: (threadId) =>
          !window.isDestroyed() &&
          window.isFocused() &&
          showsThread(window.webContents.getURL(), threadId),
        open: (destination) => showDestination(lifecycle.open, window.webContents, destination),
      });
    relay = trayChannel(
      () => new MessageChannelMain(),
      [leaving.observe, wake.observe, tray.observe, interrupts.observe, outage.observe],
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
      ending: lifecycle.ending,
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
