// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import * as contracts from "@spi-code/contracts";
import { PROTOCOL_VERSION } from "@spi-code/contracts";
import * as hostPackage from "@spi-code/host";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseAst } from "vitest/node";

const electron = { current: undefined as ReturnType<typeof harness> | undefined };
vi.mock("./tray.js", () => ({
  createSweepTray: vi.fn((..._args: Parameters<typeof import("./tray.js").createSweepTray>) => ({
    dispose: vi.fn(),
    disconnected: vi.fn(),
  })),
  trayChannel: () => ({ dispose: vi.fn(), connected: () => false, request: () => false }),
}));
vi.mock("./interrupts.js", () => ({
  createInterruptNotifications: vi.fn(
    (_options: Parameters<typeof import("./interrupts.js").createInterruptNotifications>[0]) => ({
      dispose: vi.fn(),
    }),
  ),
}));
vi.mock("./outage.js", () => ({
  createOutageNotifications: vi.fn(
    (_options: Parameters<typeof import("./outage.js").createOutageNotifications>[0]) => ({
      dispose: vi.fn(),
    }),
  ),
}));
const receiveNotice = vi.hoisted(() => vi.fn());
vi.mock("./rollout-notifications.js", () => ({
  createRolloutNotifications: vi.fn(
    (
      _options: Parameters<
        typeof import("./rollout-notifications.js").createRolloutNotifications
      >[0],
    ) => ({ receive: receiveNotice, dispose: vi.fn() }),
  ),
}));
const smokeModules = readdirSync(new URL(".", import.meta.url))
  .filter((name) => /^smoke-.*\.ts$/.test(name) && !name.endsWith(".test.ts"))
  .map((name) => `./${name.replace(/\.ts$/, ".js")}`);

function harness() {
  const directory = mkdtempSync(join(tmpdir(), "spi-start-"));
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    requestSingleInstanceLock: () => true,
    quit: vi.fn(),
    whenReady: async () => {},
    getPath: () => directory,
    getVersion: () => "0.0.0",
    setPath: vi.fn(),
    setName: vi.fn(),
    exit: vi.fn(),
    dock: { setIcon: vi.fn<(path: string) => void>(), setBadge: vi.fn() },
  });
  const ipcMain = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const loadFile = vi.fn(async () => {});
  const host = Object.assign(new EventEmitter(), {
    pid: 999999,
    postMessage: vi.fn<(data: unknown) => void>(),
    kill: vi.fn(() => {
      queueMicrotask(() => host.emit("exit", 0));
      return true;
    }),
  });
  class BrowserWindow extends EventEmitter {
    static windows: BrowserWindow[] = [];
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: {},
      isLoadingMainFrame: () => false,
      session: {
        setPermissionCheckHandler: vi.fn(),
        setPermissionRequestHandler: vi.fn(),
      },
      setWindowOpenHandler: vi.fn(),
      getURL: vi.fn(() => "file:///window/index.html#today"),
      isDestroyed: () => false,
      send: vi.fn(),
    });
    isDestroyed = vi.fn(() => false);
    isMinimized = () => false;
    isVisible = () => true;
    isFocused = vi.fn(() => false);
    hide = vi.fn();
    show = vi.fn();
    focus = vi.fn();
    loadFile = loadFile;
    constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
      super();
      BrowserWindow.windows.push(this);
    }
  }
  return {
    directory,
    app,
    BrowserWindow,
    clipboard: { writeText: vi.fn(async () => {}) },
    dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
    ipcMain,
    Menu: {
      getApplicationMenu: () => ({ items: [{ submenu: { insert: vi.fn() } }] }),
      setApplicationMenu: vi.fn(),
    },
    MenuItem: class {},
    nativeTheme: { shouldUseDarkColors: false },
    powerMonitor: new EventEmitter(),
    powerSaveBlocker: { start: vi.fn(() => 23), stop: vi.fn() },
    shell: { openExternal: vi.fn(async () => {}) },
    utilityProcess: { fork: vi.fn(() => host) },
    loadFile,
    host,
  };
}

type StopHostTree = typeof import("./host-tree.js").stopHostTree;
/** One host-tree mock per test, so a test's spy never races a second registration of the module. */
const hostTree: { stop?: StopHostTree | undefined } = {};

const originalArgv = process.argv;
beforeEach(() => {
  vi.resetModules();
  const current = harness();
  electron.current = current;
  vi.doMock("electron", () => current);
  // Each test gets a fresh desktop, not a fresh copy of the packages under it.
  vi.doMock("@spi-code/contracts", () => contracts);
  vi.doMock("@spi-code/host", () => hostPackage);
  vi.doMock("./host-tree.js", async (original) => ({
    ...(await original<typeof import("./host-tree.js")>()),
    stopHostTree: ((pid, stop, options) =>
      hostTree.stop ? hostTree.stop(pid, stop, options) : stop()) as StopHostTree,
  }));
  process.argv = ["electron", "."];
});
afterEach(async () => {
  hostTree.stop = undefined;
  process.argv = originalArgv;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock("./updates/desktop.js");
  for (const module of smokeModules) vi.doUnmock(module);
  if (electron.current) await rm(electron.current.directory, { recursive: true, force: true });
});

it.each([undefined, "0", "1"])(
  "gates the quit prompt and sleep blocker on a live phase dispatch, flag %s",
  async (flag) => {
    vi.stubEnv("SPI_CODE_ROLLOUT_PHASES", flag);
    const current = electron.current;
    if (!current) throw new Error("Missing Electron fixture.");
    const { createDesktop } = await import("./start.js");
    const onError = vi.fn();
    const handles = await createDesktop({ smoke: false, proof: false, onError }).start();
    if (!handles) throw new Error("Missing desktop fixture.");
    const powerListeners = () =>
      ["suspend", "resume", "unlock-screen"].map((event) =>
        current.powerMonitor.listenerCount(event),
      );
    const attached = powerListeners();
    current.powerMonitor.emit("suspend");
    current.powerMonitor.emit("resume");
    expect(current.host.postMessage).not.toHaveBeenCalled();
    handles.startHost();
    expect(powerListeners()).toEqual(attached);
    const quit = () => current.app.emit("before-quit", { preventDefault: vi.fn() });
    for (const [event, message] of [
      ["suspend", "rollout-suspend"],
      ["resume", "rollout-wake"],
    ] as const) {
      current.host.postMessage.mockClear();
      current.powerMonitor.emit(event);
      expect(
        current.host.postMessage.mock.calls.filter(
          ([value]) => value === "rollout-suspend" || value === "rollout-wake",
        ),
      ).toEqual(flag === "1" ? [[message]] : []);
    }
    current.host.emit("message", { type: "rollout-sending", active: true });
    if (flag !== "1") {
      quit();
      await vi.waitFor(() => expect(current.app.quit).toHaveBeenCalledOnce());
      expect(current.powerSaveBlocker.start).not.toHaveBeenCalled();
      expect(current.dialog.showMessageBox).not.toHaveBeenCalled();
    } else {
      expect(current.powerSaveBlocker.start).toHaveBeenCalledWith("prevent-app-suspension");
      current.host.emit("message", { type: "rollout-sending", active: false });
      expect(current.powerSaveBlocker.stop).toHaveBeenCalledWith(23);
      current.host.emit("message", { type: "rollout-sending", active: true });
      quit();
      await vi.waitFor(() => expect(current.dialog.showMessageBox).toHaveBeenCalledOnce());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(current.host.kill).not.toHaveBeenCalled();
      current.dialog.showMessageBox.mockResolvedValueOnce({ response: 1 });
      quit();
      await vi.waitFor(() =>
        expect(current.host.postMessage).toHaveBeenCalledWith("pause-rollout-for-quit"),
      );
      expect(current.host.kill).not.toHaveBeenCalled();
      current.host.emit("message", "rollout-paused-for-quit");
      await vi.waitFor(() => expect(current.app.quit).toHaveBeenCalledOnce());
    }
    expect(powerListeners()).toEqual([0, 0, 0]);
    expect(onError).not.toHaveBeenCalled();
  },
);

it.each([undefined, "0", "1"])("passes a rollout notice to the banners, flag %s", async (flag) => {
  vi.stubEnv("SPI_CODE_ROLLOUT_PHASES", flag);
  const current = electron.current;
  if (!current) throw new Error("Missing Electron fixture.");
  receiveNotice.mockClear();
  const { createRolloutNotifications } = await import("./rollout-notifications.js");
  vi.mocked(createRolloutNotifications).mockClear();
  const { createDesktop } = await import("./start.js");
  const handles = await createDesktop({ smoke: false, proof: false, onError: vi.fn() }).start();
  if (!handles) throw new Error("Missing desktop fixture.");
  handles.startHost();
  const notice = {
    type: "rollout-notice",
    id: "phase-1:done",
    threadId: "thread-1",
    title: "Rollout 3fa9c21",
    body: "Rollout done.",
  };
  current.host.emit("message", notice);
  const options = vi.mocked(createRolloutNotifications).mock.calls[0]?.[0];
  if (flag !== "1") {
    expect(options).toBeUndefined();
    expect(receiveNotice).not.toHaveBeenCalled();
    return;
  }
  expect(receiveNotice).toHaveBeenCalledExactlyOnceWith(notice);
  const window = current.BrowserWindow.windows.at(-1);
  if (!options || !window) throw new Error("Missing the rollout banners.");
  window.isFocused.mockReturnValue(true);
  expect(options.inView("thread-1")).toBe(false);
  window.webContents.getURL.mockReturnValue("file:///window/index.html#thread/thread-1");
  expect(options.inView("thread-1")).toBe(true);
  expect(options.inView("thread-10")).toBe(false);
  window.isFocused.mockReturnValue(false);
  expect(options.inView("thread-1")).toBe(false);
  options.open({ to: "thread", id: "thread-1" });
  expect(window.webContents.send).toHaveBeenCalledWith("window:navigate", {
    to: "thread",
    id: "thread-1",
  });
});

it.each(["host exited", "timeout"] as const)(
  "keeps the app open when quit waits and the %s",
  async (failure) => {
    vi.stubEnv("SPI_CODE_ROLLOUT_PHASES", "1");
    const current = electron.current;
    if (!current) throw new Error("Missing Electron fixture.");
    const { createDesktop } = await import("./start.js");
    const onError = vi.fn();
    const handles = await createDesktop({ smoke: false, proof: false, onError }).start();
    if (!handles) throw new Error("Missing desktop fixture.");
    handles.startHost();
    current.host.emit("message", { type: "rollout-sending", active: true });
    current.dialog.showMessageBox.mockResolvedValueOnce({ response: 1 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    current.app.emit("before-quit", { preventDefault: vi.fn() });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(current.host.postMessage).toHaveBeenCalledWith("pause-rollout-for-quit");
    if (failure === "host exited") {
      current.host.emit("exit", 1);
      expect(current.host.postMessage).not.toHaveBeenCalledWith("cancel-rollout-quit");
    } else {
      await vi.advanceTimersByTimeAsync(32_999);
      expect(current.host.postMessage).not.toHaveBeenCalledWith("cancel-rollout-quit");
      await vi.advanceTimersByTimeAsync(1);
      expect(
        current.host.postMessage.mock.calls.filter(([m]) => m === "cancel-rollout-quit"),
      ).toHaveLength(1);
      current.host.emit("message", "rollout-paused-for-quit");
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(warn).toHaveBeenCalledOnce();
    expect(current.app.quit).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  },
);

it("keeps the app open and cancels the quit pause if the host cannot acknowledge it", async () => {
  vi.stubEnv("SPI_CODE_ROLLOUT_PHASES", "1");
  const current = electron.current;
  if (!current) throw new Error("Missing Electron fixture.");
  const { createDesktop } = await import("./start.js");
  const onError = vi.fn();
  const handles = await createDesktop({ smoke: false, proof: false, onError }).start();
  handles?.startHost();
  current.host.emit("message", { type: "rollout-sending", active: true });
  current.dialog.showMessageBox.mockResolvedValueOnce({ response: 1 });
  current.app.emit("before-quit", { preventDefault: vi.fn() });
  await vi.waitFor(() =>
    expect(current.host.postMessage).toHaveBeenCalledWith("pause-rollout-for-quit"),
  );
  current.host.emit("message", "rollout-pause-failed");
  await vi.waitFor(() =>
    expect(current.host.postMessage).toHaveBeenCalledWith("cancel-rollout-quit"),
  );
  expect(current.app.quit).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});

it("keeps every renderer limit when the start function builds a fake BrowserWindow", async () => {
  const { createDesktop } = await import("./start.js");
  const desktop = createDesktop({ smoke: false, proof: false, onError: vi.fn() });
  await desktop.start();
  const window = electron.current?.BrowserWindow.windows[0];
  expect(window).toBeDefined();
  expect(window?.options.webPreferences).toEqual({
    preload: expect.stringMatching(/[/\\]src[/\\]preload\.cjs$/),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    additionalArguments: [],
  });
  const session = window?.webContents.session;
  expect(session?.setPermissionCheckHandler.mock.calls[0]?.[0]()).toBe(false);
  const denied = vi.fn();
  session?.setPermissionRequestHandler.mock.calls[0]?.[0]({}, "notifications", denied);
  expect(denied).toHaveBeenCalledExactlyOnceWith(false);
  const event = { preventDefault: vi.fn() };
  window?.webContents.emit("will-navigate", event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  const windowOpen = window?.webContents.setWindowOpenHandler.mock.calls[0]?.[0];
  expect(windowOpen?.({ url: "https://example.com" })).toEqual({ action: "deny" });
  expect(electron.current?.shell.openExternal).not.toHaveBeenCalled();
  const url = "https://github.com/Azure/stack";
  expect(windowOpen?.({ url })).toEqual({ action: "deny" });
  expect(electron.current?.shell.openExternal).toHaveBeenCalledExactlyOnceWith(url);
});

it.each([
  ["darwin", true],
  ["darwin", false],
  ["win32", true],
  ["win32", false],
] as const)(
  "gives the %s window a content width of at least 740 px, packaged: %s",
  async (platform, packaged) => {
    const current = electron.current;
    if (!current) throw new Error("Missing Electron harness");
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    current.app.isPackaged = packaged;
    Object.assign(current.app, { getAppPath: () => current.directory });
    const { createDesktop } = await import("./start.js");
    await createDesktop({ smoke: false, proof: false, onError: vi.fn() }).start();
    expect(current.BrowserWindow.windows.map(({ options }) => options)).toEqual([
      expect.objectContaining({ minWidth: 740, useContentSize: true }),
    ]);
  },
);

it("holds back banners only while the window has the focus, not while it is merely visible", async () => {
  const { createDesktop } = await import("./start.js");
  const { createInterruptNotifications } = await import("./interrupts.js");
  const { createOutageNotifications } = await import("./outage.js");
  await createDesktop({ smoke: false, proof: false, onError: vi.fn() }).start();
  const window = electron.current?.BrowserWindow.windows[0];
  const focused = () =>
    [createInterruptNotifications, createOutageNotifications].map((create) =>
      vi.mocked(create).mock.lastCall?.[0].focused(),
    );
  expect(window?.isVisible()).toBe(true);
  expect(focused()).toEqual([false, false]);
  window?.isFocused.mockReturnValue(true);
  expect(focused()).toEqual([true, true]);
  window?.isDestroyed.mockReturnValue(true);
  expect(focused()).toEqual([false, false]);
});

it.each([
  { start: "an unpackaged darwin start", platform: "darwin", packaged: false, sets: true },
  { start: "a packaged darwin start", platform: "darwin", packaged: true, sets: false },
  { start: "a Windows start", platform: "win32", packaged: false, sets: false },
  { start: "a packaged Windows start", platform: "win32", packaged: true, sets: false },
] as const)("$start sets the Dock icon: $sets", async ({ platform, packaged, sets }) => {
  const current = electron.current;
  if (!current) throw new Error("Missing Electron harness");
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  current.app.isPackaged = packaged;
  Object.assign(current.app, { getAppPath: () => current.directory });
  const { createDesktop } = await import("./start.js");
  await createDesktop({ smoke: false, proof: false, onError: vi.fn() }).start();
  expect(current.BrowserWindow.windows).toHaveLength(1);
  const paths = current.app.dock.setIcon.mock.calls.map(([path]) => path);
  expect(paths).toEqual(
    sets ? [fileURLToPath(new URL("../../../assets/icons/spi-code-512.png", import.meta.url))] : [],
  );
  for (const path of paths) expect(existsSync(path)).toBe(true);
});

it("starts when the Dock icon is missing or unreadable", async () => {
  const current = electron.current;
  if (!current) throw new Error("Missing Electron harness");
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  current.app.dock.setIcon.mockImplementation(() => {
    throw new TypeError("Failed to load image from path");
  });
  const { createDesktop } = await import("./start.js");
  const handles = await createDesktop({ smoke: false, proof: false, onError: vi.fn() }).start();
  expect(current.app.dock.setIcon).toHaveBeenCalledOnce();
  expect(handles?.window).toBe(current.BrowserWindow.windows[0]);
});

type Node = { type: string; [key: string]: unknown };
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as Node).type === "string";

function moduleLoads(
  name: string,
  source = readFileSync(new URL(name, import.meta.url), "utf8"),
): { specifier: string | undefined; dynamic: boolean }[] {
  const loads: { specifier: string | undefined; dynamic: boolean }[] = [];
  const literal = (node: unknown) =>
    isNode(node) && node.type === "Literal" && typeof node.value === "string"
      ? node.value
      : undefined;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isNode(value)) return;
    // verbatimModuleSyntax erases only whole `import type`; `import { type X }` still loads.
    const typeOnly = value.importKind === "type" || value.exportKind === "type";
    const declaration = /^(Import|ExportNamed|ExportAll)Declaration$/.test(value.type);
    if (declaration && value.source && !typeOnly)
      loads.push({ specifier: literal(value.source), dynamic: false });
    const reference = value.moduleReference;
    if (value.type === "TSImportEqualsDeclaration" && !typeOnly && isNode(reference))
      if (reference.type === "TSExternalModuleReference")
        loads.push({ specifier: literal(reference.expression), dynamic: false });
    if (value.type === "ImportExpression")
      loads.push({ specifier: literal(value.source), dynamic: true });
    for (const child of Object.values(value)) visit(child);
  };
  visit(parseAst(source, { lang: "ts", sourceType: "module" }, name));
  return loads;
}

const guardedEntryImports = ["./smoke-messages.js", "./smoke-report.js", "./smoke-run.js"];

it("reaches no smoke module through the static import graph of the entry and start module", () => {
  const visited = new Set<string>();
  const pending = ["index.ts", "start.ts"];
  const reached: string[] = [];
  const entryGuarded: string[] = [];
  const root = new URL(".", import.meta.url).pathname;
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    if (visited.has(name)) continue;
    visited.add(name);
    expect(existsSync(new URL(name, import.meta.url)), name).toBe(true);
    for (const { specifier, dynamic } of moduleLoads(name)) {
      if (specifier === undefined) {
        reached.push(`${name} -> import(<not a string literal>)`);
        continue;
      }
      if (!/^\.{1,2}\//.test(specifier)) continue;
      const url = new URL(specifier.replace(/\.js$/, ".ts"), new URL(name, import.meta.url));
      const path = url.pathname.slice(root.length);
      if (/^smoke-[^/]*\.ts$/.test(path)) {
        if (name === "index.ts" && dynamic) entryGuarded.push(specifier);
        else reached.push(`${name} -> ${path}`);
        continue;
      }
      pending.push(path);
    }
  }
  expect([...visited]).toEqual(
    expect.arrayContaining(["start.ts", "tray.ts", "interrupts.ts", "outage.ts", "host-tree.ts"]),
  );
  expect(reached).toEqual([]);
  // These sit behind --smoke/--proof; the production start test below fails if one runs.
  expect(entryGuarded.sort()).toEqual(guardedEntryImports);
});

it("starts production wiring without loading smoke or registering proof:message", async () => {
  const loadSmoke = vi.fn(() => {
    throw new Error("Production loaded smoke");
  });
  expect(smokeModules).toEqual(expect.arrayContaining(["./smoke-run.js", "./smoke-listeners.js"]));
  for (const module of smokeModules) vi.doMock(module, loadSmoke);
  vi.doUnmock("./host-tree.js");
  vi.useFakeTimers();
  await import("./index.js");
  await vi.waitFor(() => expect(electron.current?.utilityProcess.fork).toHaveBeenCalledOnce());
  await vi.dynamicImportSettled();
  await vi.runOnlyPendingTimersAsync();
  await vi.dynamicImportSettled();
  expect(electron.current?.ipcMain.listenerCount("proof:message")).toBe(0);
  expect(loadSmoke).not.toHaveBeenCalled();
  expect(electron.current?.app.exit).not.toHaveBeenCalled();
  const { setName, setPath, getPath } = electron.current?.app ?? {};
  expect(setName?.mock.calls).toEqual(process.platform === "darwin" ? [["SPI Code"]] : []);
  if (process.platform === "darwin") expect(setPath).toHaveBeenCalledWith("userData", getPath?.());
});

it.each(["load", "run"])(
  "writes an error report and stops the host when smoke fails to %s before reporting",
  async (failure) => {
    const current = electron.current;
    if (!current) throw new Error("Missing Electron harness");
    await import("./smoke-report.js");
    vi.useFakeTimers();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error(`Smoke ${failure} failed`);
    vi.doMock("./smoke-run.js", () => {
      if (failure === "load") throw error;
      return {
        runSmoke: async (handles: { startHost(): void }) => {
          handles.startHost();
          throw error;
        },
      };
    });
    const report = join(current.directory, "smoke.json");
    process.argv.push("--smoke", `--user-data-dir=${current.directory}`, "--smoke-report", report);
    await import("./index.js");
    await vi.waitFor(() => expect(current.app.exit).toHaveBeenCalledExactlyOnceWith(1));
    const caught: unknown = logged.mock.calls[0]?.[0];
    expect(caught).toBeInstanceOf(Error);
    expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({
      error: (caught as Error).message,
    });
    if (failure === "run") expect(caught).toBe(error);
    else expect(caught).toHaveProperty("cause", error);
    expect(current.host.kill).toHaveBeenCalledTimes(failure === "run" ? 1 : 0);
    expect(current.app.exit).not.toHaveBeenCalledWith(0);
  },
);

function treeSpy(during: (pid: number | undefined) => Promise<void> = async () => {}) {
  const tree = vi.fn<StopHostTree>(async (pid, stop) => {
    await during(pid);
    await stop();
  });
  hostTree.stop = tree;
  return tree;
}

function updateInstallSpy() {
  const install = vi.fn(async () => false);
  const prepareInstall = vi.fn(() => install);
  const stop = vi.fn();
  const bind = vi.fn(
    (..._args: Parameters<typeof import("./updates/desktop.js").bindDesktopUpdates>) => ({
      prepareInstall,
      stop,
    }),
  );
  vi.doMock("./updates/desktop.js", () => ({
    bindDesktopUpdates: bind,
    addUpdateMenu: vi.fn(),
  }));
  return { install, prepareInstall, stop, bind };
}

it.each(["darwin", "win32"] as const)(
  "tells a %s quit which gh the host ran and which have ended, up to the host's last message",
  async (platform) => {
    const current = electron.current;
    if (!current) throw new Error("Missing Electron harness");
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const gh = (pid: number, ended?: number) =>
      current.host.emit("message", {
        type: "gh-process",
        pid,
        started: 5,
        mayBeEnded: pid === 22,
        ...(ended === undefined ? {} : { ended }),
      });
    const now = Date.now();
    const tree = treeSpy(async () => {
      gh(21, now);
      gh(23);
    });
    const { createDesktop } = await import("./start.js");
    const handles = await createDesktop({ smoke: false, proof: false, onError: vi.fn() }).start();
    handles?.startHost();
    gh(20, now - 10_000);
    gh(21);
    gh(22);
    current.host.emit("message", null);
    current.host.emit("message", "rollout-paused-for-quit");
    current.app.emit("before-quit", { preventDefault: vi.fn() });
    await vi.waitFor(() => expect(current.app.quit).toHaveBeenCalledOnce());
    expect(tree).toHaveBeenCalledOnce();
    expect([...(tree.mock.calls[0]?.[2]?.reported?.values() ?? [])]).toEqual([
      expect.objectContaining({ pid: 21, started: 5, mayBeEnded: false, ended: now }),
      expect.objectContaining({ pid: 22, started: 5, mayBeEnded: true }),
      expect.objectContaining({ pid: 23, started: 5, mayBeEnded: false }),
    ]);
  },
);

it.each([100, 5000])(
  "spares what an ended wrapper left when a send takes its pid %i ms later, during quit",
  async (later) => {
    const current = electron.current;
    if (!current) throw new Error("Missing Electron harness");
    const { reapProcesses, stopHostTree } =
      await vi.importActual<typeof import("./host-tree.js")>("./host-tree.js");
    const at = Date.now();
    const started = String((BigInt(at) + 11_644_473_600_000n) * 10_000n);
    const gh = (fields: object) =>
      current.host.emit("message", { type: "gh-process", pid: 20, ...fields });
    const wrapper = { started: at + 5, mayBeEnded: false };
    const killed: number[] = [];
    hostTree.stop = (pid, stop, options) =>
      stopHostTree(pid, stop, {
        ...options,
        capture: async (ppid) => [
          { pid: 20, ppid, started, gh: false },
          { pid: 30, ppid: 20, started, gh: true },
          { pid: 40, ppid, started, gh: false },
        ],
        reap: (targets, waitMs, spared) => {
          gh({ ...wrapper, ended: at + 50 });
          gh({ started: at + later, mayBeEnded: true });
          return reapProcesses(targets, {
            waitMs,
            spared,
            alive: (one) => !killed.includes(one),
            identify: async () => new Map([30, 40].map((one) => [one, started])),
            kill: (one) => void killed.push(one),
          });
        },
      });
    const { createDesktop } = await import("./start.js");
    const handles = await createDesktop({ smoke: false, proof: false, onError: vi.fn() }).start();
    handles?.startHost();
    gh(wrapper);
    current.app.emit("before-quit", { preventDefault: vi.fn() });
    await vi.waitFor(() => expect(current.app.quit).toHaveBeenCalledOnce());
    expect(killed).toEqual([40]);
  },
);

it.each(["before quit", "during quit", "during Restart"] as const)(
  "skips the installer when macOS signals shutdown %s",
  async (when) => {
    const current = electron.current;
    if (!current) throw new Error("Missing Electron harness");
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const { install, prepareInstall, bind } = updateInstallSpy();
    let stopped!: () => void;
    const stop = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    const tree = treeSpy(() => stop);
    const onError = vi.fn();
    const { createDesktop } = await import("./start.js");
    await createDesktop({ smoke: false, proof: false, onError }).start();
    const window = current.BrowserWindow.windows[0];
    const updates = bind.mock.lastCall?.[1];
    if (!window || !updates) throw new Error("Missing window or updates");
    const quit = () => current.app.emit("before-quit", { preventDefault: vi.fn() });
    if (when === "during quit") quit();
    if (when === "during Restart") expect(updates.restart(install)).toBe(true);
    if (when !== "before quit") await vi.waitFor(() => expect(tree).toHaveBeenCalledOnce());

    current.powerMonitor.emit("shutdown");
    if (when === "before quit") {
      // AppKit delivers termination separately from the power notification.
      await new Promise<void>((resolve) => setImmediate(resolve));
      quit();
    } else {
      current.app.emit("activate");
      window.emit("focus");
      const close = { preventDefault: vi.fn() };
      window.emit("close", close);
      expect(window.show).not.toHaveBeenCalled();
      expect(close.preventDefault).not.toHaveBeenCalled();
    }
    stopped();
    await vi.waitFor(() => expect(current.app.quit).toHaveBeenCalledOnce());
    expect(tree).toHaveBeenCalledOnce();
    expect(prepareInstall).toHaveBeenCalledTimes(when === "during quit" ? 1 : 0);
    expect(install).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  },
);

it("a macOS shutdown signal alone leaves desktop running", async () => {
  const current = electron.current;
  if (!current) throw new Error("Missing Electron harness");
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  const { bind, stop, prepareInstall } = updateInstallSpy();
  const tree = treeSpy();
  const { createDesktop } = await import("./start.js");
  await createDesktop({ smoke: false, proof: false, onError: vi.fn() }).start();
  const updates = bind.mock.lastCall?.[1];
  if (!updates) throw new Error("Missing updates");

  current.powerMonitor.emit("shutdown");
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(updates.isQuitting()).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(prepareInstall).not.toHaveBeenCalled();
  expect(tree).not.toHaveBeenCalled();
  expect(current.app.quit).not.toHaveBeenCalled();
});

it.each([
  "activate",
  "focus",
  "second launch",
  "close",
  "tray Open",
  "tray Sweep now",
  "tray Quit",
  "Restart",
  "Restart turn count",
] as const)("handles a pending macOS shutdown hint on %s", async (action) => {
  const current = electron.current;
  if (!current) throw new Error("Missing Electron harness");
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  const { install, prepareInstall, bind } = updateInstallSpy();
  let finishStop!: () => void;
  const stop = new Promise<void>((resolve) => {
    finishStop = resolve;
  });
  const tree = treeSpy(() => stop);
  const onError = vi.fn();
  const { createDesktop } = await import("./start.js");
  const { createSweepTray } = await import("./tray.js");
  await createDesktop({ smoke: false, proof: false, onError }).start();
  const window = current.BrowserWindow.windows[0];
  const updates = bind.mock.lastCall?.[1];
  const tray = vi.mocked(createSweepTray).mock.lastCall;
  if (!window || !updates || !tray) throw new Error("Missing window, updates, or tray");
  const [open, quit, options] = tray;
  const close = { preventDefault: vi.fn() };

  current.powerMonitor.emit("shutdown");
  const actions = {
    activate: () => current.app.emit("activate"),
    focus: () => window.emit("focus"),
    "second launch": () => current.app.emit("second-instance"),
    close: () => window.emit("close", close),
    "tray Open": open,
    "tray Sweep now": () =>
      options?.request?.({
        version: PROTOCOL_VERSION,
        id: "sweep",
        kind: "request",
        type: "sweep.request",
        payload: { now: true },
      }),
    "tray Quit": quit,
    Restart: () => expect(updates.restart(install)).toBe(true),
    "Restart turn count": () => updates.countTurns(),
  };
  actions[action]();
  if (action === "activate" || action === "second launch" || action === "tray Open") {
    expect(window.show).toHaveBeenCalledOnce();
    expect(window.focus).toHaveBeenCalledOnce();
  }
  if (action === "close") {
    expect(close.preventDefault).toHaveBeenCalledOnce();
    expect(window.hide).toHaveBeenCalledOnce();
  }
  if (action === "Restart" || action === "tray Quit") {
    await vi.waitFor(() => expect(tree).toHaveBeenCalledOnce());
  } else {
    expect(tree).not.toHaveBeenCalled();
  }
  const nativeQuit = { preventDefault: vi.fn() };
  current.app.emit("before-quit", nativeQuit);
  expect(nativeQuit.preventDefault).toHaveBeenCalledOnce();
  finishStop();
  await vi.waitFor(() => expect(current.app.quit).toHaveBeenCalledOnce());
  expect(tree).toHaveBeenCalledOnce();
  if (action === "focus") {
    expect(prepareInstall).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  } else {
    expect(prepareInstall).toHaveBeenCalledTimes(action === "Restart" ? 0 : 1);
    expect(install).toHaveBeenCalledExactlyOnceWith(action === "Restart", expect.any(Function));
  }
  expect(onError).not.toHaveBeenCalled();
});

async function makePackagesJunction(directory: string) {
  const local = join(directory, "thread-runtime", "copilot", "home", "AppData", "Local");
  const link = join(local, "Packages");
  const target = join(directory, "real-local", "Packages");
  const canary = join(target, "canary.txt");
  await mkdir(local, { recursive: true });
  await mkdir(target, { recursive: true });
  await writeFile(canary, "kept");
  await symlink(target, link, "junction");
  return { link, canary };
}

it.each(["normal quit", "normal quit before Electron reports exit", "host crash"] as const)(
  "on confined Windows, %s unlinks Packages even when the host runs no cleanup",
  async (path) => {
    const current = electron.current;
    if (!current) throw new Error("Missing Electron harness");
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.stubEnv("SPI_CODE_WINDOWS_CONFINEMENT", "1");
    const { createDesktop } = await import("./start.js");
    vi.spyOn(console, "error").mockImplementation(() => {});
    if (path === "normal quit before Electron reports exit") {
      current.host.kill.mockReturnValue(true);
      vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      });
    }
    const desktop = createDesktop({ smoke: false, proof: false, onError: vi.fn() });
    (await desktop.start())?.startHost();
    const { link, canary } = await makePackagesJunction(current.directory);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    if (path === "host crash") {
      current.host.emit("exit", 1);
      await expect(lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
      await desktop.stopHost();
    } else {
      current.app.emit("before-quit", { preventDefault: vi.fn() });
      await vi.waitFor(() => expect(current.app.quit).toHaveBeenCalledOnce());
      expect(current.host.postMessage).toHaveBeenCalledExactlyOnceWith("stop-thread-runtime");
      await expect(lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expect(readFile(canary, "utf8")).resolves.toBe("kept");
  },
);

it("on confined Windows, closing the main window keeps Copilot running and Packages linked", async () => {
  const current = electron.current;
  if (!current) throw new Error("Missing Electron harness");
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.stubEnv("SPI_CODE_WINDOWS_CONFINEMENT", "1");
  const { createDesktop } = await import("./start.js");
  const desktop = createDesktop({ smoke: false, proof: false, onError: vi.fn() });
  const handles = await desktop.start();
  if (!handles) throw new Error("Missing desktop handles");
  handles.startHost();
  const { link, canary } = await makePackagesJunction(current.directory);
  const window = current.BrowserWindow.windows[0];
  if (!window) throw new Error("Missing BrowserWindow harness");
  const close = { preventDefault: vi.fn() };
  window.emit("close", close);
  expect(close.preventDefault).toHaveBeenCalledOnce();
  expect(window.hide).toHaveBeenCalledOnce();
  expect(handles.currentHost()).toBe(current.host);
  expect(current.host.kill).not.toHaveBeenCalled();
  expect(current.host.postMessage).not.toHaveBeenCalled();
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  await expect(readFile(canary, "utf8")).resolves.toBe("kept");
  current.app.emit("activate");
  expect(window.show).toHaveBeenCalledOnce();
  expect(current.host.postMessage).not.toHaveBeenCalled();
  await desktop.stopHost();
});

// Electron has not reported the exit, but the pid has gone, and the store cannot be read.
function exitPendingWithAFailingRelease(current: ReturnType<typeof harness>) {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  current.host.kill.mockImplementation(() => true);
  writeFileSync(join(current.directory, "runs.sqlite"), "x".repeat(4096));
}

it.each([
  {
    platform: "win32",
    outcome: "holds restarts, so the crashed host is never replaced",
    forks: 1,
  },
  {
    platform: "darwin",
    outcome: "holds restarts, so the crashed host is never replaced",
    forks: 1,
  },
] as const)(
  "on $platform, a host crash during a slow tree capture $outcome",
  async ({ platform, forks }) => {
    const current = electron.current;
    if (!current) throw new Error("Missing Electron harness");
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const pids = [41001, 41002];
    // A replacement refuses to stop.
    current.utilityProcess.fork.mockImplementation(() => {
      const host = Object.assign(new EventEmitter(), {
        pid: pids.shift(),
        kill: vi.fn(() => false),
      });
      return host as unknown as typeof current.host;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tree = treeSpy(async () => {
      const crashed = current.utilityProcess.fork.mock.results[0]?.value as
        | EventEmitter
        | undefined;
      if (!crashed) throw new Error("No host was forked");
      crashed.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(700);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { createDesktop } = await import("./start.js");
    const onError = vi.fn();
    const desktop = createDesktop({ smoke: false, proof: false, onError });
    (await desktop.start())?.startHost();
    current.app.emit("before-quit", { preventDefault: vi.fn() });
    await vi.waitFor(() => expect(current.app.quit).toHaveBeenCalledOnce());
    expect(tree).toHaveBeenCalledExactlyOnceWith(41001, expect.any(Function), {
      reported: new Map(),
    });
    expect(current.utilityProcess.fork).toHaveBeenCalledTimes(forks);
    expect(onError).not.toHaveBeenCalled();
  },
);

it.each(["darwin", "win32"] as const)(
  "on %s, waits for a starting host to spawn before quit kills it and releases leases",
  async (platform) => {
    const current = electron.current;
    if (!current) throw new Error("Missing Electron harness");
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    if (platform === "win32")
      vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      });
    let spawned = false;
    Object.defineProperty(current.host, "pid", {
      configurable: true,
      get: () => (spawned ? 999999 : undefined),
    });
    current.host.kill.mockImplementation(() => {
      if (!spawned) return false;
      if (platform === "darwin") queueMicrotask(() => current.host.emit("exit", 0));
      return true;
    });
    const store = new DatabaseSync(join(current.directory, "runs.sqlite"));
    store.exec(
      "CREATE TABLE leases (name TEXT PRIMARY KEY, owner TEXT, fence INTEGER, expires_at INTEGER)",
    );
    store.exec("INSERT INTO leases VALUES ('sweep', 'starting-host', 1, 9999999999999)");
    try {
      const { createDesktop } = await import("./start.js");
      const onError = vi.fn();
      const desktop = createDesktop({ smoke: false, proof: false, onError });
      (await desktop.start())?.startHost();
      current.app.emit("before-quit", { preventDefault: vi.fn() });
      await vi.waitFor(() => expect(current.host.listenerCount("spawn")).toBeGreaterThan(2));
      spawned = true;
      current.host.emit("spawn");
      await vi.waitFor(() => expect(current.app.quit).toHaveBeenCalledOnce());
      expect(current.host.kill).toHaveBeenCalledTimes(platform === "win32" ? 1 : 2);
      expect(store.prepare("SELECT owner FROM leases").get()?.owner).toBeNull();
      expect(onError).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  },
);

it("shares an in-flight host stop when a window-load rejection enters failure cleanup", async () => {
  const current = electron.current;
  if (!current) throw new Error("Missing Electron harness");
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  let rejectLoad!: (error: Error) => void;
  const loading = new Promise<void>((_resolve, reject) => {
    rejectLoad = reject;
  });
  current.loadFile.mockReturnValueOnce(loading);
  let finishStop!: () => void;
  const stopped = new Promise<void>((resolve) => {
    finishStop = resolve;
  });
  hostTree.stop = vi.fn(async () => stopped);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const exiting = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  const store = new DatabaseSync(join(current.directory, "runs.sqlite"));
  store.exec(
    "CREATE TABLE leases (name TEXT PRIMARY KEY, owner TEXT, fence INTEGER, expires_at INTEGER)",
  );
  store.exec("INSERT INTO leases VALUES ('sweep', 'quitting-host', 1, 9999999999999)");
  try {
    await import("./index.js");
    await vi.waitFor(() => expect(current.loadFile).toHaveBeenCalledOnce());
    const quitting = { preventDefault: vi.fn() };
    current.app.emit("before-quit", quitting);
    await vi.waitFor(() => expect(hostTree.stop).toHaveBeenCalledOnce());
    const loadError = new Error("Window load failed during quit");
    rejectLoad(loadError);
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(loadError));
    expect(hostTree.stop).toHaveBeenCalledOnce();
    finishStop();
    await vi.waitFor(() => expect(current.app.quit).toHaveBeenCalledOnce());
    expect(current.app.exit).not.toHaveBeenCalled();
    expect(exiting).not.toHaveBeenCalled();
    expect(store.prepare("SELECT owner FROM leases").get()?.owner).toBeNull();
  } finally {
    store.close();
  }
});

it("skips the tree when a failed stop's cleanup finds the host it confirmed gone, and keeps the first deadline", async () => {
  const current = electron.current;
  if (!current) throw new Error("Missing Electron harness");
  exitPendingWithAFailingRelease(current);
  const tree = treeSpy();
  const { createDesktop } = await import("./start.js");
  const { LEASE_RELEASE_WAIT_MS } = await import("./lifecycle.js");
  const { QUIT_BUDGET_MS } = await import("./host-tree.js");
  const desktop = createDesktop({ smoke: false, proof: false, onError: vi.fn() });
  (await desktop.start())?.startHost();
  expect(desktop.stopDeadline()).toBeUndefined();
  const started = performance.now();
  await expect(desktop.stopHost()).rejects.toMatchObject({ errcode: 26 });
  const deadline = desktop.stopDeadline() ?? 0;
  expect(deadline - started).toBeGreaterThanOrEqual(QUIT_BUDGET_MS + LEASE_RELEASE_WAIT_MS);
  expect(deadline - started).toBeLessThan(QUIT_BUDGET_MS + LEASE_RELEASE_WAIT_MS + 100);
  await desktop.stopHost();
  expect(tree).toHaveBeenCalledOnce();
  expect(desktop.stopDeadline()).toBe(deadline);
});

it("on Windows, ends a failed quit's cleanup by the quit's own deadline, not 2 s after the failure", async () => {
  const current = electron.current;
  if (!current) throw new Error("Missing Electron harness");
  exitPendingWithAFailingRelease(current);
  const { QUIT_BUDGET_MS } = await import("./host-tree.js");
  const { LEASE_RELEASE_WAIT_MS } = await import("./lifecycle.js");
  const now = performance.now.bind(performance);
  let spent = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now() + spent);
  // The tree and the release use the quit's whole budget, and the release fails 400 ms past it.
  const tree = treeSpy(async () => {
    spent = QUIT_BUDGET_MS + LEASE_RELEASE_WAIT_MS + 400;
  });
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await import("./index.js");
  await vi.waitFor(() => expect(current.utilityProcess.fork).toHaveBeenCalledOnce());
  current.app.emit("before-quit", { preventDefault: vi.fn() });
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1), { timeout: 1000 });
  await vi.waitFor(() => expect(current.app.exit).toHaveBeenCalledWith(1));
  expect(tree).toHaveBeenCalledOnce();
});

it.each([
  ["darwin", "2 s after the failure"],
  ["win32", "at the first stop's deadline"],
] as const)("on %s, a quit whose first stop fails 3 s in exits %s", async (platform, _when) => {
  const current = electron.current;
  if (!current) throw new Error("Missing Electron harness");
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  vi.useFakeTimers();
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { QUIT_BUDGET_MS } = await import("./host-tree.js");
  const { LEASE_RELEASE_WAIT_MS } = await import("./lifecycle.js");
  const failsAt = 3000;
  const exitsAt = platform === "win32" ? QUIT_BUDGET_MS + LEASE_RELEASE_WAIT_MS : failsAt + 2000;
  let stops = 0;
  hostTree.stop = async () => {
    // The cleanup's stop never ends, so only the exit timer ends the app.
    if (stops++) return new Promise<void>(() => {});
    await new Promise((resolve) => setTimeout(resolve, failsAt));
    throw new Error("Host did not stop");
  };
  await import("./index.js");
  await vi.waitFor(() => expect(current.utilityProcess.fork).toHaveBeenCalledOnce());
  current.app.emit("before-quit", { preventDefault: vi.fn() });
  await vi.advanceTimersByTimeAsync(exitsAt - 1);
  expect(stops).toBe(2);
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(current.app.exit).not.toHaveBeenCalled();
});

it("starts no host once a stop has begun, even while the stop's lease release retries a busy store", async () => {
  const current = electron.current;
  if (!current) throw new Error("Missing Electron harness");
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const { SQLITE_BUSY } = await import("./lifecycle.js");
  const store = new DatabaseSync(join(current.directory, "runs.sqlite"));
  store.exec(
    "CREATE TABLE leases (name TEXT PRIMARY KEY, owner TEXT, fence INTEGER, expires_at INTEGER)",
  );
  store.exec("INSERT INTO leases VALUES ('sweep', 'earlier-host', 1, 9999999999999)");
  let busy = true;
  const prepare = DatabaseSync.prototype.prepare;
  const reads = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
    this: DatabaseSync,
    sql,
  ) {
    if (busy && sql.includes("sqlite_master"))
      throw Object.assign(new Error("database is locked"), {
        code: "ERR_SQLITE_ERROR",
        errcode: SQLITE_BUSY,
        errstr: "database is locked",
      });
    return prepare.call(this, sql);
  });
  try {
    const { createDesktop } = await import("./start.js");
    const desktop = createDesktop({ smoke: false, proof: false, onError: vi.fn() });
    const handles = await desktop.start();
    // Quit begins before the window has loaded, so no host has started yet.
    const stopping = desktop.stopHost();
    await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThanOrEqual(2));
    // The window loads, and index.ts starts the host.
    handles?.startHost();
    busy = false;
    await stopping;
    expect(current.utilityProcess.fork).not.toHaveBeenCalled();
    expect(store.prepare("SELECT owner FROM leases").get()?.owner).toBeNull();
  } finally {
    reads.mockRestore();
    store.close();
  }
});

it("on Windows, ends a failed stop at Electron's report of its host's exit and never kills the pid it read as occupied", async () => {
  const current = electron.current;
  if (!current) throw new Error("Missing Electron harness");
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // Electron's kill() fails, and every read of the pid finds a running process.
  current.host.kill.mockImplementation(() => false);
  const signals = vi.spyOn(process, "kill").mockImplementation(() => true);
  treeSpy();
  const { createDesktop } = await import("./start.js");
  const desktop = createDesktop({ smoke: false, proof: false, onError: vi.fn() });
  (await desktop.start())?.startHost();
  const stopping = desktop.stopHost();
  await vi.waitFor(() => expect(signals).toHaveBeenCalledWith(current.host.pid, 0));
  current.host.emit("exit", 0);
  await stopping;
  expect(current.host.kill).toHaveBeenCalledOnce();
  expect(signals).not.toHaveBeenCalledWith(current.host.pid, "SIGKILL");
});

it("pins the preload malformed probe version to PROTOCOL_VERSION", () => {
  const ipcRenderer = new EventEmitter();
  const port = { start: vi.fn(), postMessage: vi.fn() };
  runInNewContext(readFileSync(new URL("preload.cjs", import.meta.url), "utf8"), {
    require: () => ({ contextBridge: { exposeInMainWorld: vi.fn() }, ipcRenderer }),
    process: { argv: ["--spi-smoke"] },
  });
  ipcRenderer.emit("host:port", { ports: [port] });
  ipcRenderer.emit("smoke:malformed");
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({
    version: PROTOCOL_VERSION,
    id: "bad",
    kind: "request",
    type: "ping",
    payload: { extra: true },
  });
});

it.each(['export * from "./smoke-run.js";', 'export { run } from "./smoke-run.js";'])(
  "scans a runtime re-export: %s",
  (source) => {
    expect(moduleLoads("planted.ts", source)).toEqual([
      { specifier: "./smoke-run.js", dynamic: false },
    ]);
  },
);
