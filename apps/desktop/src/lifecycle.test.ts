// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { PROTOCOL_VERSION } from "@spi-code/contracts";
import { cacheSchema, createContext, emptyCache, factsSchema, Sweeper } from "@spi-code/core";
import { openRunStore, SweepService } from "@spi-code/host";
import { afterEach, expect, it, vi } from "vitest";
import {
  DESCENDANT_CAPTURE_MS,
  DESCENDANT_IDENTIFY_MS,
  DESCENDANT_KILL_MS,
  DESCENDANT_REAP_MS,
  identifyProcesses,
  type ProcessIdentity,
  QUIT_BUDGET_MS,
  quitWorstCaseMs,
  reapProcesses,
  stopHostTree,
} from "./host-tree.js";
import { WINDOW_LEAVE_ID, windowLeave } from "./leave.js";
import {
  createLifecycle,
  HOST_KILL_WAIT_MS,
  HOST_STOP_GRACE_MS,
  hostGone,
  LEASE_RELEASE_BUSY_STEP_MS,
  LEASE_RELEASE_BUSY_TIMEOUT_MS,
  LEASE_RELEASE_RETRY_MS,
  LEASE_RELEASE_WAIT_MS,
  LEAVE_WAIT_MS,
  SQLITE_BUSY,
  SQLITE_IOERR_TRUNCATE,
  stopHostAndReleaseLeases,
  stopWithin,
} from "./lifecycle.js";

class FakeApp extends EventEmitter {
  requestSingleInstanceLock = vi.fn(() => true);
  exited = false;
  quit = vi.fn(() => {
    const event = { preventDefault: vi.fn() };
    this.emit("before-quit", event);
    if (!event.preventDefault.mock.calls.length) this.exited = true;
  });
}

class FakeWindow extends EventEmitter {
  isDestroyed = vi.fn(() => false);
  isMinimized = vi.fn(() => false);
  restore = vi.fn();
  show = vi.fn();
  focus = vi.fn();
  hide = vi.fn();
}

function fixture(locked = true, stop = vi.fn(async () => {})) {
  const app = new FakeApp();
  app.requestSingleInstanceLock.mockReturnValue(locked);
  const window = new FakeWindow();
  const dispose = vi.fn();
  const onError = vi.fn();
  const lifecycle = createLifecycle(app, { stopHost: stop, dispose, onError });
  lifecycle?.setWindow(window);
  return { app, window, lifecycle, stop, dispose, onError };
}

afterEach(() => vi.useRealTimers());

it("quits a second launch before creating a window or starting a host", () => {
  const { app, lifecycle, stop } = fixture(false);
  expect(lifecycle).toBeUndefined();
  expect(app.requestSingleInstanceLock).toHaveBeenCalledOnce();
  expect(app.exited).toBe(true);
  expect(stop).not.toHaveBeenCalled();
});

it("restores, shows and focuses the existing window on second-instance and activate", () => {
  const { app, window } = fixture();
  window.isMinimized.mockReturnValue(true);
  app.emit("second-instance");
  expect(window.restore).toHaveBeenCalledOnce();
  expect(window.show).toHaveBeenCalledOnce();
  expect(window.focus).toHaveBeenCalledOnce();
  window.isMinimized.mockReturnValue(false);
  app.emit("activate");
  expect(window.restore).toHaveBeenCalledOnce();
  expect(window.show).toHaveBeenCalledTimes(2);
  expect(window.focus).toHaveBeenCalledTimes(2);
});

it("remembers a second launch arriving before the first window is ready", () => {
  const app = new FakeApp();
  const lifecycle = createLifecycle(app, {
    stopHost: async () => {},
    dispose: vi.fn(),
    onError: vi.fn(),
  });
  app.emit("second-instance");
  const window = new FakeWindow();
  lifecycle?.setWindow(window);
  expect(window.show).toHaveBeenCalledOnce();
  expect(window.focus).toHaveBeenCalledOnce();
});

it("waits for shutdown once before quitting, including repeated OS quit events", async () => {
  let finish!: () => void;
  const stop = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  const { app, lifecycle, dispose } = fixture(true, stop);
  app.quit();
  app.quit();
  const stopped = lifecycle?.quit();
  await Promise.resolve();
  expect(stop).toHaveBeenCalledOnce();
  expect(app.exited).toBe(false);
  expect(dispose).not.toHaveBeenCalled();
  finish();
  await stopped;
  expect(dispose).toHaveBeenCalledOnce();
  expect(app.exited).toBe(true);
});

it.each(["quit", "restart"] as const)(
  "installs for %s only after leave and the entire host stop",
  async (mode) => {
    const app = new FakeApp();
    const window = new FakeWindow();
    const steps: string[] = [];
    window.hide.mockImplementation(() => {
      steps.push("window hidden");
    });
    let updatesStopped = false;
    let stopped!: () => void;
    const stop = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    const install = vi.fn(async (restart: boolean) => {
      steps.push(restart ? "install and relaunch" : "install");
      return false;
    });
    const lifecycle = createLifecycle(app, {
      leave: async () => {
        steps.push("leave");
      },
      stopHost: async () => {
        steps.push("host exit observed");
        await stop;
        steps.push("host stopped and leases released");
      },
      prepareInstall: () => (updatesStopped ? undefined : install),
      onQuitStart: () => {
        updatesStopped = true;
      },
      dispose: () => {},
      onError: vi.fn(),
    });
    if (!lifecycle) throw new Error("missing lifecycle");
    lifecycle.setWindow(window);
    expect(install).not.toHaveBeenCalled();
    if (mode === "restart") expect(lifecycle.restart(install)).toBe(true);
    else app.quit();
    await vi.waitFor(() => expect(steps).toEqual(["leave", "host exit observed"]));
    expect(install).not.toHaveBeenCalled();
    expect(lifecycle.restart(install)).toBe(false);
    app.quit();
    const quitting = lifecycle.quit();
    expect(app.exited).toBe(false);
    stopped();
    await quitting;
    expect(steps).toEqual([
      "leave",
      "host exit observed",
      "host stopped and leases released",
      "window hidden",
      mode === "restart" ? "install and relaunch" : "install",
    ]);
    expect(install).toHaveBeenCalledOnce();
    expect(app.exited).toBe(true);
  },
);

it.each(["query-session-end", "session-end"])(
  "quits from %s without starting the installer",
  async (event) => {
    const app = new FakeApp();
    const window = new FakeWindow();
    const prepareInstall = vi.fn(() => vi.fn(async () => false));
    const stopHost = vi.fn(async () => {});
    const lifecycle = createLifecycle(app, {
      stopHost,
      prepareInstall,
      dispose: vi.fn(),
      onError: vi.fn(),
    });
    lifecycle?.setWindow(window);
    window.emit(event);
    app.quit();
    await lifecycle?.quit();
    expect(stopHost).toHaveBeenCalledOnce();
    expect(prepareInstall).not.toHaveBeenCalled();
    expect(app.exited).toBe(true);
  },
);

it.each([
  ["query-session-end", "quit"],
  ["session-end", "restart"],
] as const)("skips the installer when %s arrives during a Windows %s", async (event, mode) => {
  const app = new FakeApp();
  const window = new FakeWindow();
  const install = vi.fn(async () => false);
  let stopped!: () => void;
  const stop = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  const stopHost = vi.fn(() => stop);
  const lifecycle = createLifecycle(app, {
    stopHost,
    prepareInstall: () => install,
    dispose: vi.fn(),
    onError: vi.fn(),
  });
  if (!lifecycle) throw new Error("missing lifecycle");
  lifecycle.setWindow(window);
  if (mode === "restart") expect(lifecycle.restart(install)).toBe(true);
  else app.quit();
  await Promise.resolve();
  expect(stopHost).toHaveBeenCalledOnce();
  window.emit(event);
  stopped();
  await lifecycle.quit();
  expect(lifecycle.ending()).toBe("session");
  expect(stopHost).toHaveBeenCalledOnce();
  expect(install).not.toHaveBeenCalled();
  expect(app.exited).toBe(true);
});

it.each(["host stop timed out", "Windows lease release failed"])(
  "never installs when %s",
  async (message) => {
    const app = new FakeApp();
    const error = new Error(message);
    const onError = vi.fn();
    const install = vi.fn(async () => false);
    const lifecycle = createLifecycle(app, {
      stopHost: async () => {
        throw error;
      },
      dispose: vi.fn(),
      onError,
    });
    expect(lifecycle?.restart(install)).toBe(true);
    await expect(lifecycle?.quit()).rejects.toThrow(message);
    expect(onError).toHaveBeenCalledWith(error);
    expect(install).not.toHaveBeenCalled();
  },
);

it("logs an install failure after the host stops and still quits plainly", async () => {
  const app = new FakeApp();
  const onInstallError = vi.fn();
  const error = new Error("installer refused");
  const lifecycle = createLifecycle(app, {
    stopHost: async () => {},
    dispose: vi.fn(),
    onError: vi.fn(),
    onInstallError,
  });
  expect(
    lifecycle?.restart(async () => {
      throw error;
    }),
  ).toBe(true);
  await lifecycle?.quit();
  expect(onInstallError).toHaveBeenCalledExactlyOnceWith(error);
  expect(app.exited).toBe(true);
});

function leaving(leave: () => Promise<void>, stop = vi.fn(async () => {})) {
  const app = new FakeApp();
  const timers: { ms: number; fire: () => void; cancel: ReturnType<typeof vi.fn> }[] = [];
  const onError = vi.fn();
  const lifecycle = createLifecycle(app, {
    stopHost: stop,
    dispose: vi.fn(),
    onError,
    leave,
    schedule: (ms, fire) => {
      const cancel = vi.fn();
      timers.push({ ms, fire, cancel });
      return cancel;
    },
  });
  lifecycle?.setWindow(new FakeWindow());
  return { app, stop, timers, onError };
}

it("lets the window acknowledge what Today showed before the host stops", async () => {
  const handled: string[] = [];
  // Handles the window's requests in order and answers its ping, as the host port does.
  const host = (message: { type: "view.acknowledge"; cursor: number } | { type: "ping" }) =>
    setTimeout(() => {
      if (message.type === "view.acknowledge") handled.push(`acknowledge ${message.cursor}`);
      else
        windowRelay.observe({
          version: PROTOCOL_VERSION,
          id: WINDOW_LEAVE_ID,
          kind: "response",
          type: "pong",
          payload: {},
        });
    }, 5);
  const windowRelay = windowLeave(() => {
    host({ type: "view.acknowledge", cursor: 6 });
    host({ type: "ping" });
    return true;
  });
  const { app, timers } = leaving(
    () => windowRelay.leave(),
    vi.fn(async () => {
      handled.push("stop host");
    }),
  );
  app.quit();
  await vi.waitFor(() => expect(app.exited).toBe(true));
  expect(handled).toEqual(["acknowledge 6", "stop host"]);
  expect(timers.map(({ ms }) => ms)).toEqual([LEAVE_WAIT_MS]);
  expect(timers[0]?.cancel).toHaveBeenCalledOnce();
});

it("stops the host without waiting when the window has nothing to acknowledge", async () => {
  const signal = vi.fn(() => false);
  const { app, stop, timers } = leaving(() => windowLeave(signal).leave());
  app.quit();
  await vi.waitFor(() => expect(app.exited).toBe(true));
  expect(signal).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
  expect(timers[0]?.cancel).toHaveBeenCalledOnce();
});

it("bounds the wait for a window that never answers", async () => {
  const { app, stop, timers } = leaving(() => new Promise<void>(() => {}));
  app.quit();
  await vi.waitFor(() => expect(timers).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(stop).not.toHaveBeenCalled();
  timers[0]?.fire();
  await vi.waitFor(() => expect(app.exited).toBe(true));
  expect(stop).toHaveBeenCalledOnce();
});

it("still stops the host and exits normally when the leave throws synchronously", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const error = new Error("relay gone");
    const { app, stop, timers, onError } = leaving(() => {
      throw error;
    });
    app.quit();
    await vi.waitFor(() => expect(app.exited).toBe(true));
    expect(stop).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("Window did not acknowledge before quit", error);
    expect(timers[0]?.cancel).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
  }
});

it("reports shutdown failure instead of exiting successfully", async () => {
  const error = new Error("Host did not stop");
  const { app, onError, dispose } = fixture(
    true,
    vi.fn(async () => {
      throw error;
    }),
  );
  app.quit();
  await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(error));
  expect(app.exited).toBe(false);
  expect(dispose).not.toHaveBeenCalled();
});

it("hides on close while real sweeps keep rising, then Quit stops and releases the stored lease", async () => {
  vi.useFakeTimers();
  const clock = { now: () => new Date(Date.now()) };
  const directory = mkdtempSync(join(tmpdir(), "spi-lifecycle-"));
  const path = join(directory, "runs.sqlite");
  openRunStore(path).close();
  const db = new DatabaseSync(path);
  const read = vi.fn(async () => ({
    data: { gh: { ok: true, detail: "fixture" }, glab: { ok: true, detail: "fixture" } },
    reads: [],
  }));
  const sweep = new SweepService({
    db,
    appData: directory,
    fleet: "test",
    ctx: createContext({ clock }),
    exec: {
      runJSON: async () => {
        throw new Error("No external commands in this fixture");
      },
      runText: async () => {
        throw new Error("No external commands in this fixture");
      },
    },
    factsSchema,
    doctor: () => ({ state: "clear", problems: [] }),
    intervalMs: 300,
    ttlMs: 3000,
    timers: {
      after(ms, callback) {
        const timer = setTimeout(callback, ms);
        return () => clearTimeout(timer);
      },
    },
    onError: (error) => {
      throw error;
    },
    createSweeper: (options) =>
      new Sweeper({ ...options, areas: [{ name: "auth", read }], cacheSchema, emptyCache }),
  });
  try {
    const { app, window, lifecycle, stop } = fixture(
      true,
      vi.fn(() => stopHostAndReleaseLeases(() => sweep.stop(), path)),
    );
    await sweep.start();
    expect(read).toHaveBeenCalledOnce();
    expect(sweep.latest()?.cursor).toBe(1);
    const close = { preventDefault: vi.fn() };
    window.emit("close", close);
    expect(close.preventDefault).toHaveBeenCalledOnce();
    expect(window.hide).toHaveBeenCalledOnce();
    app.emit("window-all-closed");
    await vi.advanceTimersByTimeAsync(600);
    expect(read).toHaveBeenCalledTimes(3);
    expect(sweep.latest()?.cursor).toBe(3);
    expect(stop).not.toHaveBeenCalled();
    expect(app.exited).toBe(false);
    expect(db.prepare("SELECT owner FROM leases").get()?.owner).toBe(sweep.owner);
    await lifecycle?.quit();
    expect(app.exited).toBe(true);
    expect(db.prepare("SELECT owner, expires_at, fence FROM leases").get()).toEqual({
      owner: null,
      expires_at: 0,
      fence: 1,
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    await sweep.stop();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("releases a terminated Windows host's persisted lease only after its exit", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spi-quit-leases-"));
  const path = join(directory, "runs.sqlite");
  openRunStore(path).close();
  const db = new DatabaseSync(path);
  try {
    db.exec("INSERT INTO leases VALUES ('test', 'terminated-host', 7, 9999999999999)");
    let exit!: () => void;
    const stopped = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          expect(db.prepare("SELECT owner FROM leases").get()?.owner).toBe("terminated-host");
          exit = resolve;
        }),
    );
    const quitting = stopHostAndReleaseLeases(stopped, path);
    expect(stopped).toHaveBeenCalledOnce();
    expect(db.prepare("SELECT owner FROM leases").get()?.owner).toBe("terminated-host");
    exit();
    await quitting;
    expect(db.prepare("SELECT owner, expires_at, fence FROM leases").get()).toEqual({
      owner: null,
      expires_at: 0,
      fence: 7,
    });
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("does not release leases if the host fails to stop", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spi-quit-failure-"));
  const path = join(directory, "runs.sqlite");
  openRunStore(path).close();
  const db = new DatabaseSync(path);
  try {
    db.exec("INSERT INTO leases VALUES ('test', 'live-host', 2, 9999999999999)");
    await expect(
      stopHostAndReleaseLeases(async () => {
        throw new Error("Still running");
      }, path),
    ).rejects.toThrow("Still running");
    expect(db.prepare("SELECT owner FROM leases").get()?.owner).toBe("live-host");
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function fakeTimers() {
  const pending: { ms: number; callback: () => void; cancelled: boolean }[] = [];
  return {
    pending,
    schedule: vi.fn((ms: number, callback: () => void) => {
      const timer = { ms, callback, cancelled: false };
      pending.push(timer);
      return () => {
        timer.cancelled = true;
      };
    }),
    fire(ms: number) {
      const timer = pending.find((entry) => entry.ms === ms && !entry.cancelled);
      expect(timer, `no live ${ms} ms timer`).toBeDefined();
      timer?.callback();
    },
  };
}

function stubbornHost() {
  let exit!: () => void;
  const exited = new Promise<void>((resolve) => {
    exit = resolve;
  });
  return {
    exit,
    stop: vi.fn(() => exited),
    kill: vi.fn(() => exit()),
  };
}

function leaseStore(owner: string) {
  const directory = mkdtempSync(join(tmpdir(), "spi-bounded-quit-"));
  const path = join(directory, "runs.sqlite");
  openRunStore(path).close();
  const db = new DatabaseSync(path);
  db.exec(`INSERT INTO leases VALUES ('test', '${owner}', 4, 9999999999999)`);
  return {
    path,
    owner: () => db.prepare("SELECT owner FROM leases").get()?.owner,
    close() {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

it("bounds the stop at 2 s of grace and 1 s after a hard kill", () => {
  expect(HOST_STOP_GRACE_MS).toBe(2000);
  expect(HOST_KILL_WAIT_MS).toBe(1000);
});

it("does not hard-kill a host that stops within its grace", async () => {
  const timers = fakeTimers();
  const host = stubbornHost();
  const stopping = stopWithin(host.stop, host.kill, { schedule: timers.schedule });
  host.exit();
  await stopping;
  expect(host.kill).not.toHaveBeenCalled();
  expect(timers.pending).toEqual([expect.objectContaining({ ms: 2000, cancelled: true })]);
});

it("hard-kills a host that ignores SIGTERM, then Quit releases leases and completes", async () => {
  const timers = fakeTimers();
  const host = stubbornHost();
  host.kill.mockImplementation(() => {
    expect(store.owner()).toBe("stubborn-host");
    setImmediate(host.exit);
  });
  const store = leaseStore("stubborn-host");
  const log = vi.fn();
  try {
    const { app, lifecycle, dispose } = fixture(
      true,
      vi.fn(() =>
        stopHostAndReleaseLeases(
          () => stopWithin(host.stop, host.kill, { graceMs: 50, schedule: timers.schedule, log }),
          store.path,
        ),
      ),
    );
    const quitting = lifecycle?.quit();
    await vi.waitFor(() => expect(host.stop).toHaveBeenCalledOnce());
    expect(host.kill).not.toHaveBeenCalled();
    timers.fire(50);
    await quitting;
    expect(host.kill).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith("Host did not stop within 50 ms; killing it");
    expect(store.owner()).toBeNull();
    expect(dispose).toHaveBeenCalledOnce();
    expect(app.exited).toBe(true);
  } finally {
    store.close();
  }
});

it("keeps leases when the hard kill fails", async () => {
  const timers = fakeTimers();
  const host = stubbornHost();
  host.kill.mockImplementation(() => {
    throw new Error("EPERM");
  });
  const store = leaseStore("unkillable-host");
  try {
    const stopping = stopHostAndReleaseLeases(
      () => stopWithin(host.stop, host.kill, { schedule: timers.schedule, log: vi.fn() }),
      store.path,
    );
    await vi.waitFor(() => expect(timers.schedule).toHaveBeenCalledOnce());
    timers.fire(HOST_STOP_GRACE_MS);
    await expect(stopping).rejects.toThrow("EPERM");
    expect(store.owner()).toBe("unkillable-host");
  } finally {
    store.close();
  }
});

it("keeps leases when the host has not exited by the end of the kill wait", async () => {
  const timers = fakeTimers();
  const host = stubbornHost();
  host.kill.mockImplementation(() => {});
  const store = leaseStore("zombie-host");
  try {
    const stopping = stopHostAndReleaseLeases(
      () => stopWithin(host.stop, host.kill, { schedule: timers.schedule, log: vi.fn() }),
      store.path,
    );
    await vi.waitFor(() => expect(timers.schedule).toHaveBeenCalledOnce());
    timers.fire(HOST_STOP_GRACE_MS);
    await vi.waitFor(() => expect(timers.schedule).toHaveBeenCalledTimes(2));
    expect(host.kill).toHaveBeenCalledOnce();
    timers.fire(HOST_KILL_WAIT_MS);
    await expect(stopping).rejects.toThrow("Host did not exit within 1000 ms of a hard kill");
    expect(store.owner()).toBe("zombie-host");
  } finally {
    store.close();
  }
});

function virtualClock() {
  let now = 0;
  let order = 0;
  const timers: { at: number; order: number; callback: () => void; cancelled: boolean }[] = [];
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return {
    now: () => now,
    schedule: (ms: number, callback: () => void) => {
      const timer = { at: now + ms, order: order++, callback, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    async advanceTo(target: number) {
      for (;;) {
        await settle();
        const next = timers
          .filter((timer) => !timer.cancelled && timer.at <= target)
          .sort((a, b) => a.at - b.at || a.order - b.order)[0];
        if (!next) break;
        next.cancelled = true;
        now = next.at;
        next.callback();
      }
      now = target;
      await settle();
    },
    live: () => timers.filter((timer) => !timer.cancelled).length,
  };
}

function timed(clock: ReturnType<typeof virtualClock>, stopping: Promise<void>) {
  const result: { at?: number; error?: unknown } = {};
  stopping.then(
    () => {
      result.at = clock.now();
    },
    (error) => {
      result.at = clock.now();
      result.error = error;
    },
  );
  return result;
}

it.each([
  ["win32", 2025, null],
  ["darwin", 3000, "zombie-host"],
] as const)(
  "on %s, ends quit's wait when Electron reports a hard-killed host 25 s after its pid has gone",
  async (platform, endsAt, keptOwner) => {
    const clock = virtualClock();
    const host = stubbornHost();
    let goneAt = Number.POSITIVE_INFINITY;
    host.kill.mockImplementation(() => {
      goneAt = clock.now() + 20;
      clock.schedule(25_000, host.exit);
    });
    const gone = hostGone(42, platform, () => {
      if (clock.now() >= goneAt) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    const store = leaseStore("zombie-host");
    try {
      const stopping = stopHostAndReleaseLeases(
        () =>
          stopWithin(host.stop, host.kill, {
            ...(gone ? { gone } : {}),
            schedule: clock.schedule,
            log: vi.fn(),
          }),
        store.path,
      );
      const result = timed(clock, stopping);
      await clock.advanceTo(HOST_STOP_GRACE_MS + HOST_KILL_WAIT_MS);
      expect(host.kill).toHaveBeenCalledOnce();
      expect(result.at).toBe(endsAt);
      if (keptOwner)
        expect(result.error).toEqual(new Error("Host did not exit within 1000 ms of a hard kill"));
      else expect(result.error).toBeUndefined();
      expect(store.owner()).toBe(keptOwner);
      expect(clock.live()).toBe(1);
    } finally {
      store.close();
    }
  },
);

it("on Windows, does not hard-kill a host whose pid goes within the grace but whose exit is reported after it", async () => {
  const clock = virtualClock();
  const host = stubbornHost();
  clock.schedule(2600, host.exit);
  const gone = () => clock.now() >= 500;
  const result = timed(
    clock,
    stopWithin(host.stop, host.kill, { gone, schedule: clock.schedule, log: vi.fn() }),
  );
  await clock.advanceTo(HOST_STOP_GRACE_MS + HOST_KILL_WAIT_MS);
  expect(host.kill).not.toHaveBeenCalled();
  expect(result).toEqual({ at: 500 });
});

it.each([
  ["already gone", 0, 0, false, undefined],
  ["gone within the grace", 300, 300, false, undefined],
  ["never gone", Number.POSITIVE_INFINITY, 3000, true, "Could not stop host"],
])(
  "on Windows, a graceful stop that fails leaves the host's exit to its pid: %s",
  async (_name, goneAt, endsAt, killed, rejection) => {
    const clock = virtualClock();
    const host = stubbornHost();
    host.stop.mockImplementation(() => Promise.reject(new Error("Could not stop host")));
    host.kill.mockImplementation(() => {});
    const gone = () => clock.now() >= goneAt;
    const result = timed(
      clock,
      stopWithin(host.stop, host.kill, { gone, schedule: clock.schedule, log: vi.fn() }),
    );
    await clock.advanceTo(HOST_STOP_GRACE_MS + HOST_KILL_WAIT_MS);
    expect(result.at).toBe(endsAt);
    expect((result.error as Error | undefined)?.message).toBe(rejection);
    expect(host.kill).toHaveBeenCalledTimes(killed ? 1 : 0);
  },
);

it.each([
  ["inside the grace", "occupied", 500, 0, 0],
  ["inside the kill wait", "EPERM", HOST_STOP_GRACE_MS + 300, 1, HOST_KILL_WAIT_MS - 300],
] as const)(
  "on Windows, a graceful stop that fails still ends at Electron's report of the host's exit %s, while its pid reads %s",
  async (_case, read, reportedAt, kills, carried) => {
    const clock = virtualClock();
    const host = stubbornHost();
    host.stop.mockImplementation(() => Promise.reject(new Error("Could not stop host")));
    host.kill.mockImplementation(() => {});
    const gone = hostGone(45, "win32", () => {
      if (read === "EPERM") throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    const reported = new Promise<void>((resolve) => clock.schedule(reportedAt, resolve));
    const carry = { ms: -1 };
    const result = timed(
      clock,
      stopWithin(host.stop, host.kill, {
        ...(gone ? { gone } : {}),
        reported,
        carry,
        now: clock.now,
        schedule: clock.schedule,
        log: vi.fn(),
      }),
    );
    await clock.advanceTo(HOST_STOP_GRACE_MS + HOST_KILL_WAIT_MS);
    expect(result).toEqual({ at: reportedAt });
    expect(host.kill).toHaveBeenCalledTimes(kills);
    expect(carry.ms).toBe(carried);
  },
);

it("propagates a failed graceful stop at once where the pid is not read", async () => {
  const host = stubbornHost();
  host.stop.mockImplementation(() => Promise.reject(new Error("Could not stop host")));
  await expect(stopWithin(host.stop, host.kill, { log: vi.fn() })).rejects.toThrow(
    "Could not stop host",
  );
  expect(host.kill).not.toHaveBeenCalled();
});

it("on Windows, reads the pid once more when the kill wait ends between two polls", async () => {
  const clock = virtualClock();
  const { host, gone } = goneAfterKill(clock, HOST_KILL_WAIT_MS - 10);
  const carry = { ms: -1 };
  const result = timed(
    clock,
    stopWithin(host.stop, host.kill, {
      gone,
      carry,
      now: clock.now,
      schedule: clock.schedule,
      log: vi.fn(),
    }),
  );
  await clock.advanceTo(HOST_STOP_GRACE_MS + HOST_KILL_WAIT_MS);
  expect(host.kill).toHaveBeenCalledOnce();
  expect(result).toEqual({ at: HOST_STOP_GRACE_MS + HOST_KILL_WAIT_MS });
  expect(carry.ms).toBe(0);
});

it.each([
  ["win32", "gone", undefined],
  ["win32", "occupied", undefined],
  ["win32", "EPERM", undefined],
  ["darwin", "gone", "kill ESRCH"],
] as const)(
  "on %s, a hard kill's ESRCH counts as the host's exit only where the pid is read, whatever the next read finds: %s",
  async (platform, next, rejection) => {
    const clock = virtualClock();
    const host = stubbornHost();
    const fails = (code: string) => {
      throw Object.assign(new Error(`kill ${code}`), { code });
    };
    host.kill.mockImplementation(() => fails("ESRCH"));
    const gone = hostGone(43, platform, () => {
      if (clock.now() < HOST_STOP_GRACE_MS || next === "occupied") return;
      fails(next === "gone" ? "ESRCH" : next);
    });
    const carry = { ms: -1 };
    const result = timed(
      clock,
      stopWithin(host.stop, host.kill, {
        ...(gone ? { gone } : {}),
        carry,
        now: clock.now,
        schedule: clock.schedule,
        log: vi.fn(),
      }),
    );
    await clock.advanceTo(HOST_STOP_GRACE_MS + HOST_KILL_WAIT_MS);
    expect(host.kill).toHaveBeenCalledOnce();
    expect(result.at).toBe(HOST_STOP_GRACE_MS);
    expect((result.error as Error | undefined)?.message).toBe(rejection);
    expect(carry.ms).toBe(rejection ? 0 : HOST_KILL_WAIT_MS);
  },
);

it("does not kill a synthetic reused pid after the rejected stop's hard kill reports ESRCH", async () => {
  const clock = virtualClock();
  const host = stubbornHost();
  host.stop.mockRejectedValue(new Error("Could not stop host"));
  host.kill.mockImplementation(() => {
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  });
  const gone = vi.fn(() => false);
  const result = timed(
    clock,
    stopWithin(host.stop, host.kill, { gone, schedule: clock.schedule, log: vi.fn() }),
  );
  await clock.advanceTo(HOST_STOP_GRACE_MS);
  expect(host.kill).toHaveBeenCalledOnce();
  expect(result).toEqual({ at: HOST_STOP_GRACE_MS });
  expect(gone).toHaveBeenCalled();
});

it("reads a Windows host's pid as gone only on ESRCH", () => {
  const read = (error?: string) =>
    hostGone(7, "win32", () => {
      if (error) throw Object.assign(new Error(error), { code: error });
    })?.();
  expect(read("ESRCH")).toBe(true);
  expect(read("EPERM")).toBe(false);
  expect(read()).toBe(false);
  expect(hostGone(7, "darwin", vi.fn())).toBeUndefined();
  expect(hostGone(undefined, "win32", vi.fn())).toBeUndefined();
});

it.each(["query-session-end", "session-end"])(
  "quits on Windows %s without the hidden-window close handler blocking it",
  async (event) => {
    let finish!: () => void;
    const { app, window, stop } = fixture(
      true,
      vi.fn(() => new Promise<void>((resolve) => (finish = resolve))),
    );
    window.emit(event, { reasons: ["logoff"], preventDefault: vi.fn() });
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    const close = { preventDefault: vi.fn() };
    window.emit("close", close);
    expect(close.preventDefault).not.toHaveBeenCalled();
    expect(window.hide).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(app.exited).toBe(true));
  },
);

it("lets macOS logout close the hidden window once before-quit has started quitting", async () => {
  const { app, window, stop } = fixture();
  const quit = { preventDefault: vi.fn() };
  app.emit("before-quit", quit);
  expect(quit.preventDefault).toHaveBeenCalledOnce();
  const close = { preventDefault: vi.fn() };
  window.emit("close", close);
  expect(close.preventDefault).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(app.exited).toBe(true));
  expect(stop).toHaveBeenCalledOnce();
});

// The shape node:sqlite threw on the Surface when the killed host still mapped the store's -shm.
function shmMappedOn(sql: string, failures: number) {
  const prepare = DatabaseSync.prototype.prepare;
  let left = failures;
  return vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
    this: DatabaseSync,
    statement,
  ) {
    if (statement === sql && left-- > 0)
      throw Object.assign(new Error("disk I/O error"), {
        code: "ERR_SQLITE_ERROR",
        errcode: SQLITE_IOERR_TRUNCATE,
        errstr: "disk I/O error",
      });
    return prepare.call(this, statement);
  });
}

function syntheticDelay(platform: NodeJS.Platform = "win32") {
  let clock = 0;
  const delay = vi.fn(async (ms: number) => {
    clock += ms;
  });
  return { platform, now: () => clock, delay };
}

const LEASES_TABLE = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'leases'";

it("releases leases after the host's exit, once its -shm mapping has gone", async () => {
  const store = leaseStore("killed-host");
  const mapped = shmMappedOn(LEASES_TABLE, 2);
  const wait = syntheticDelay();
  try {
    let exit!: () => void;
    const quitting = stopHostAndReleaseLeases(
      () => new Promise<void>((resolve) => (exit = resolve)),
      store.path,
      vi.fn(),
      wait,
    );
    await Promise.resolve();
    expect(mapped).not.toHaveBeenCalledWith(LEASES_TABLE);
    exit();
    await quitting;
    expect(wait.delay.mock.calls).toEqual([[LEASE_RELEASE_RETRY_MS], [LEASE_RELEASE_RETRY_MS]]);
    expect(store.owner()).toBeNull();
  } finally {
    mapped.mockRestore();
    store.close();
  }
});

it("keeps leases and fails quit once the -shm mapping outlives the wait", async () => {
  const store = leaseStore("lingering-host");
  const mapped = shmMappedOn(LEASES_TABLE, Number.POSITIVE_INFINITY);
  const wait = syntheticDelay();
  try {
    await expect(
      stopHostAndReleaseLeases(async () => {}, store.path, vi.fn(), wait),
    ).rejects.toMatchObject({ errcode: SQLITE_IOERR_TRUNCATE });
    expect(wait.now()).toBe(LEASE_RELEASE_WAIT_MS);
    expect(store.owner()).toBe("lingering-host");
  } finally {
    mapped.mockRestore();
    store.close();
  }
});

it("spends one wait when a failed quit's cleanup stops the host again", async () => {
  const store = leaseStore("late-mapping-host");
  const attempts = LEASE_RELEASE_WAIT_MS / LEASE_RELEASE_RETRY_MS + 1;
  // The mapping clears 50 ms after the wait ends.
  const mapped = shmMappedOn(LEASES_TABLE, attempts + 2);
  const wait = { ...syntheticDelay(), window: { claimed: false } };
  const log = vi.fn();
  try {
    await expect(
      stopHostAndReleaseLeases(async () => {}, store.path, log, wait),
    ).rejects.toMatchObject({ errcode: SQLITE_IOERR_TRUNCATE });
    const stop = vi.fn(async () => {});
    await stopHostAndReleaseLeases(stop, store.path, log, wait);
    expect(stop).toHaveBeenCalledOnce();
    expect(mapped.mock.calls.filter(([sql]) => sql === LEASES_TABLE)).toHaveLength(attempts);
    expect(wait.now()).toBe(LEASE_RELEASE_WAIT_MS);
    expect(store.owner()).toBe("late-mapping-host");
    expect(log).toHaveBeenCalledWith("Leases kept: quit's release already had its one wait");
  } finally {
    mapped.mockRestore();
    store.close();
  }
});

it("rethrows the last 1546 when the retry's timer wakes after the wait has ended", async () => {
  const store = leaseStore("late-timer-host");
  // The mapping has cleared by the time the late timer fires.
  const mapped = shmMappedOn(LEASES_TABLE, LEASE_RELEASE_WAIT_MS / LEASE_RELEASE_RETRY_MS);
  let clock = 0;
  const delay = vi.fn(async (ms: number) => {
    clock += ms;
    if (clock >= LEASE_RELEASE_WAIT_MS) clock += 50;
  });
  try {
    await expect(
      stopHostAndReleaseLeases(async () => {}, store.path, vi.fn(), {
        platform: "win32",
        now: () => clock,
        delay,
      }),
    ).rejects.toMatchObject({ errcode: SQLITE_IOERR_TRUNCATE });
    expect(clock).toBe(LEASE_RELEASE_WAIT_MS + 50);
    expect(store.owner()).toBe("late-timer-host");
  } finally {
    mapped.mockRestore();
    store.close();
  }
});

it("propagates 1546 at once on macOS, where SQLite returns it for any failed truncate", async () => {
  const store = leaseStore("mac-host");
  const mapped = shmMappedOn(LEASES_TABLE, 1);
  const wait = syntheticDelay("darwin");
  try {
    await expect(
      stopHostAndReleaseLeases(async () => {}, store.path, vi.fn(), wait),
    ).rejects.toMatchObject({ errcode: SQLITE_IOERR_TRUNCATE });
    expect(wait.delay).not.toHaveBeenCalled();
    expect(store.owner()).toBe("mac-host");
  } finally {
    mapped.mockRestore();
    store.close();
  }
});

it.each([
  ["win32", 2, LEASE_RELEASE_BUSY_STEP_MS],
  ["darwin", 0, LEASE_RELEASE_BUSY_TIMEOUT_MS],
] as const)(
  "sets the release's busy timeout on %s: 100 ms an attempt on Windows, 5000 ms on macOS",
  async (platform, mappedFor, busyMs) => {
    const store = leaseStore("busy-host");
    const mapped = shmMappedOn(LEASES_TABLE, mappedFor);
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    const wait = syntheticDelay(platform);
    try {
      await stopHostAndReleaseLeases(async () => {}, store.path, vi.fn(), wait);
      const pragmas = exec.mock.calls.flatMap(([sql]) => sql.match(/busy_timeout = \d+/u) ?? []);
      expect(pragmas.at(-1)).toBe(`busy_timeout = ${busyMs}`);
      expect(store.owner()).toBeNull();
    } finally {
      exec.mockRestore();
      mapped.mockRestore();
      store.close();
    }
  },
);

/**
 * A real-time watchdog on a release's end, loose for CI's scheduler: on the Surface a release ended
 * up to 52 ms past its deadline idle, 171 ms on a busy host and 409 ms with every core busy. The
 * virtual-clock tests below pin the deadline itself.
 */
const RELEASE_WATCHDOG_MS = 1000;

/** With `gated`, the lock's `ms` count from `start()` rather than from taking the lock. */
function lockFor(path: string, ms: number, gated = false) {
  const gate = new Int32Array(new SharedArrayBuffer(12));
  if (!gated) gate[0] = 1;
  const worker = new Worker(
    `const { DatabaseSync } = require("node:sqlite");
    const { parentPort, workerData } = require("node:worker_threads");
    const db = new DatabaseSync(workerData.path);
    db.exec("BEGIN IMMEDIATE");
    parentPort.postMessage("locked");
    Atomics.wait(workerData.gate, 0, 0);
    Atomics.wait(workerData.gate, 1, 0, workerData.ms);
    db.exec("ROLLBACK");
    Atomics.store(workerData.gate, 2, 1);
    Atomics.notify(workerData.gate, 2);
    db.close();`,
    { eval: true, workerData: { path, ms, gate } },
  );
  return {
    locked: once(worker, "message"),
    done: once(worker, "exit"),
    start() {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    },
    /** Ends the lock before its `ms`, once a test has what it measured. */
    free() {
      Atomics.store(gate, 1, 1);
      Atomics.notify(gate, 1);
    },
    /** Blocks this thread until the writer has let go; the bound only stops a dead writer hanging it. */
    waitUntilFree: () => Atomics.wait(gate, 2, 0, 20_000) !== "timed-out",
  };
}

it.each(["win32", "darwin"] as const)(
  "waits out a 250 ms competing lock on %s and releases the leases",
  async (platform) => {
    const store = leaseStore("briefly-locked-host");
    const lock = lockFor(store.path, 250);
    try {
      await lock.locked;
      await stopHostAndReleaseLeases(async () => {}, store.path, vi.fn(), { platform });
      expect(store.owner()).toBeNull();
    } finally {
      await lock.done;
      store.close();
    }
  },
);

it("keeps leases when a competing writer unlocks just after the release's wait on Windows", async () => {
  const store = leaseStore("just-late-host");
  const lock = lockFor(store.path, LEASE_RELEASE_WAIT_MS + 40, true);
  // The writer's 1040 ms start when the release reads its start, the clock's first read after the stop.
  let stopped = false;
  const now = () => {
    const at = performance.now();
    if (stopped) lock.start();
    return at;
  };
  try {
    await lock.locked;
    await expect(
      stopHostAndReleaseLeases(
        async () => {
          stopped = true;
        },
        store.path,
        vi.fn(),
        { platform: "win32", now },
      ),
    ).rejects.toThrow();
    expect(store.owner()).toBe("just-late-host");
  } finally {
    await lock.done;
    store.close();
  }
});

it("rolls back when the release takes a competing writer's lock after its wait has ended", async () => {
  const store = leaseStore("overshot-host");
  const lock = lockFor(store.path, 60_000);
  let waited = false;
  const now = () => performance.now() + (waited ? 2 * LEASE_RELEASE_WAIT_MS : 0);
  const exec = DatabaseSync.prototype.exec;
  const run = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
    this: DatabaseSync,
    sql,
  ) {
    if (sql === "BEGIN IMMEDIATE" && !waited) {
      // SQLite's busy wait can overshoot its timeout under load. Here its real wait ends on the
      // held lock, the release's own wait passes, and only then does the writer let go.
      expect(() => exec.call(this, sql)).toThrow("database is locked");
      waited = true;
      lock.free();
      expect(lock.waitUntilFree()).toBe(true);
    }
    return exec.call(this, sql);
  });
  try {
    await lock.locked;
    await expect(
      stopHostAndReleaseLeases(async () => {}, store.path, vi.fn(), { platform: "win32", now }),
    ).rejects.toThrow(`after its ${LEASE_RELEASE_WAIT_MS} ms wait`);
    expect(run).toHaveBeenCalledWith("ROLLBACK");
    expect(store.owner()).toBe("overshot-host");
  } finally {
    run.mockRestore();
    lock.free();
    await lock.done;
    store.close();
  }
});

it("ends the release at its deadline while a real writer holds the store past it on Windows", async () => {
  const store = leaseStore("carried-locked-host");
  // A long wait, so the busy timeout's overshoot stands clear of the scheduler's.
  const waitMs = 3000;
  const carry = { ms: 500 };
  const lock = lockFor(store.path, waitMs + carry.ms + RELEASE_WATCHDOG_MS + 500, true);
  // The writer's countdown starts when the release reads its start, the clock's first read after the stop.
  let stopped = false;
  let started = 0;
  const now = () => {
    const at = performance.now();
    if (stopped && !started) {
      started = at;
      lock.start();
    }
    return at;
  };
  try {
    await lock.locked;
    await expect(
      stopHostAndReleaseLeases(
        async () => {
          stopped = true;
        },
        store.path,
        vi.fn(),
        { platform: "win32", carry, waitMs, now },
      ),
    ).rejects.toMatchObject({ errcode: SQLITE_BUSY });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(waitMs + carry.ms);
    expect(elapsed).toBeLessThan(waitMs + carry.ms + RELEASE_WATCHDOG_MS);
    expect(store.owner()).toBe("carried-locked-host");
  } finally {
    lock.free();
    await lock.done;
    store.close();
  }
}, 10000);

it("keeps leases once a competing lock outlasts the release's wait on Windows, and its cleanup keeps them too", async () => {
  const store = leaseStore("locked-host");
  const competitor = new DatabaseSync(store.path);
  competitor.exec("BEGIN IMMEDIATE");
  const window = { claimed: false };
  const log = vi.fn();
  let stopped = false;
  let started = 0;
  const now = () => {
    const at = performance.now();
    if (stopped && !started) started = at;
    return at;
  };
  try {
    await expect(
      stopHostAndReleaseLeases(
        async () => {
          stopped = true;
        },
        store.path,
        log,
        { platform: "win32", window, now },
      ),
    ).rejects.toMatchObject({ errcode: 5 });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(LEASE_RELEASE_WAIT_MS);
    expect(elapsed).toBeLessThan(LEASE_RELEASE_WAIT_MS + RELEASE_WATCHDOG_MS);
    competitor.exec("ROLLBACK");
    const cleanup = performance.now();
    await stopHostAndReleaseLeases(async () => {}, store.path, log, { platform: "win32", window });
    expect(performance.now() - cleanup).toBeLessThan(100);
    expect(log).toHaveBeenCalledWith("Leases kept: quit's release already had its one wait");
    expect(store.owner()).toBe("locked-host");
  } finally {
    competitor.close();
    store.close();
  }
});

// The shape node:sqlite threw on the Surface when a killed host's lock outlasted the release's busy timeout.
function busyUntil(now: () => number, freeAt: number) {
  const prepare = DatabaseSync.prototype.prepare;
  return vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
    this: DatabaseSync,
    statement,
  ) {
    if (statement === LEASES_TABLE && now() < freeAt)
      throw Object.assign(new Error("database is locked"), {
        code: "ERR_SQLITE_ERROR",
        errcode: SQLITE_BUSY,
        errstr: "database is locked",
      });
    return prepare.call(this, statement);
  });
}

function virtualDelay(clock: ReturnType<typeof virtualClock>) {
  return (ms: number) => new Promise<void>((resolve) => clock.schedule(ms, resolve));
}

function goneAfterKill(clock: ReturnType<typeof virtualClock>, afterMs: number) {
  const host = stubbornHost();
  let goneAt = Number.POSITIVE_INFINITY;
  host.kill.mockImplementation(() => {
    goneAt = clock.now() + afterMs;
  });
  return { host, gone: () => clock.now() >= goneAt };
}

it.each([
  [1500, 3800, null],
  [Number.POSITIVE_INFINITY, 4000, "carried-host"],
] as const)(
  "on Windows, adds the 700 ms of kill wait a host gone 300 ms after its kill left to the release: a store free %s ms in ends at %s",
  async (freeAfterMs, endsAt, keptOwner) => {
    const clock = virtualClock();
    const { host, gone } = goneAfterKill(clock, 300);
    const carry = { ms: 0 };
    const goneAt = HOST_STOP_GRACE_MS + 300;
    const store = leaseStore("carried-host");
    const busy = busyUntil(clock.now, goneAt + freeAfterMs);
    try {
      const result = timed(
        clock,
        stopHostAndReleaseLeases(
          () =>
            stopWithin(host.stop, host.kill, {
              gone,
              carry,
              schedule: clock.schedule,
              now: clock.now,
              log: vi.fn(),
            }),
          store.path,
          vi.fn(),
          { platform: "win32", carry, now: clock.now, delay: virtualDelay(clock) },
        ),
      );
      await clock.advanceTo(10_000);
      expect(carry.ms).toBe(700);
      expect(result.at).toBe(endsAt);
      if (keptOwner) expect(result.error).toMatchObject({ errcode: SQLITE_BUSY });
      else expect(result.error).toBeUndefined();
      expect(store.owner()).toBe(keptOwner);
    } finally {
      busy.mockRestore();
      store.close();
    }
  },
);

it.each([
  ["whose pid goes inside its grace", 500, { at: 500 }],
  [
    "that outlives its kill wait",
    Number.POSITIVE_INFINITY,
    {
      at: HOST_STOP_GRACE_MS + HOST_KILL_WAIT_MS,
      error: new Error("Host did not exit within 1000 ms of a hard kill"),
    },
  ],
] as const)("carries nothing from a host %s", async (_case, goneAt, settled) => {
  const clock = virtualClock();
  const host = stubbornHost();
  host.kill.mockImplementation(() => {});
  const carry = { ms: 999 };
  const result = timed(
    clock,
    stopWithin(host.stop, host.kill, {
      gone: () => clock.now() >= goneAt,
      carry,
      schedule: clock.schedule,
      now: clock.now,
      log: vi.fn(),
    }),
  );
  await clock.advanceTo(HOST_STOP_GRACE_MS + HOST_KILL_WAIT_MS);
  expect(result).toEqual(settled);
  expect(carry.ms).toBe(0);
});

it("retries SQLite's busy on Windows until the wait ends, then rethrows the last one", async () => {
  const freed = leaseStore("briefly-busy-host");
  const wait = syntheticDelay();
  let busy = busyUntil(wait.now, 2 * LEASE_RELEASE_RETRY_MS);
  try {
    await stopHostAndReleaseLeases(async () => {}, freed.path, vi.fn(), wait);
    expect(wait.delay.mock.calls).toEqual([[LEASE_RELEASE_RETRY_MS], [LEASE_RELEASE_RETRY_MS]]);
    expect(freed.owner()).toBeNull();
  } finally {
    busy.mockRestore();
    freed.close();
  }
  const kept = leaseStore("busy-host");
  const held = syntheticDelay();
  busy = busyUntil(held.now, Number.POSITIVE_INFINITY);
  const exec = vi.spyOn(DatabaseSync.prototype, "exec");
  try {
    await expect(
      stopHostAndReleaseLeases(async () => {}, kept.path, vi.fn(), held),
    ).rejects.toMatchObject({ errcode: SQLITE_BUSY });
    expect(held.now()).toBe(LEASE_RELEASE_WAIT_MS);
    // 100 ms an attempt, and none inside the wait's last 100 ms, where Windows' sleeps overshoot.
    const pragmas = exec.mock.calls.flatMap(([sql]) => sql.match(/busy_timeout = \d+/u) ?? []);
    expect(pragmas).toEqual(
      [...Array(33).fill(100), 75, 50, 25, 0, 0, 0, 0, 0].map((ms) => `busy_timeout = ${ms}`),
    );
    expect(kept.owner()).toBe("busy-host");
  } finally {
    exec.mockRestore();
    busy.mockRestore();
    kept.close();
  }
});

it("on macOS, neither retries busy nor carries the kill wait, and keeps its 5000 ms busy timeout", async () => {
  const store = leaseStore("mac-busy-host");
  const wait = syntheticDelay("darwin");
  const busy = busyUntil(wait.now, Number.POSITIVE_INFINITY);
  const exec = vi.spyOn(DatabaseSync.prototype, "exec");
  try {
    await expect(
      stopHostAndReleaseLeases(async () => {}, store.path, vi.fn(), {
        ...wait,
        carry: { ms: 700 },
        budgetMs: QUIT_BUDGET_MS,
      }),
    ).rejects.toMatchObject({ errcode: SQLITE_BUSY });
    expect(wait.delay).not.toHaveBeenCalled();
    const pragmas = exec.mock.calls.flatMap(([sql]) => sql.match(/busy_timeout = \d+/u) ?? []);
    expect(pragmas).toEqual([`busy_timeout = ${LEASE_RELEASE_BUSY_TIMEOUT_MS}`]);
    expect(store.owner()).toBe("mac-busy-host");
  } finally {
    exec.mockRestore();
    busy.mockRestore();
    store.close();
  }
});

it.each([
  ["takes nothing", 0, 4000],
  ["takes 5000 ms", 5000, QUIT_BUDGET_MS + LEASE_RELEASE_WAIT_MS],
  ["spends the leftover", Number.POSITIVE_INFINITY, QUIT_BUDGET_MS + LEASE_RELEASE_WAIT_MS],
] as const)(
  "ends the Windows release by the tree's start plus its budget and wait when the reap %s",
  async (_case, reapMs, endsAt) => {
    const clock = virtualClock();
    const { host, gone } = goneAfterKill(clock, 300);
    const carry = { ms: 0 };
    const reap = vi.fn(
      (_targets: readonly ProcessIdentity[], waitMs: number) =>
        new Promise<ProcessIdentity[]>((resolve) =>
          clock.schedule(Math.min(reapMs, waitMs), () => resolve([])),
        ),
    );
    const store = leaseStore("capped-host");
    const busy = busyUntil(clock.now, Number.POSITIVE_INFINITY);
    try {
      const result = timed(
        clock,
        stopHostAndReleaseLeases(
          () =>
            stopHostTree(
              48,
              () =>
                stopWithin(host.stop, host.kill, {
                  gone,
                  carry,
                  schedule: clock.schedule,
                  now: clock.now,
                  log: vi.fn(),
                }),
              {
                capture: async () => [{ pid: 508, started: "started-508", ppid: 48, gh: false }],
                reap,
                log: vi.fn(),
                now: clock.now,
              },
            ),
          store.path,
          vi.fn(),
          {
            platform: "win32",
            carry,
            budgetMs: QUIT_BUDGET_MS,
            now: clock.now,
            delay: virtualDelay(clock),
          },
        ),
      );
      await clock.advanceTo(20_000);
      expect(carry.ms).toBe(700);
      expect(reap).toHaveBeenCalledWith(
        expect.anything(),
        QUIT_BUDGET_MS - HOST_STOP_GRACE_MS - 300,
        expect.any(Function),
      );
      expect(result.at).toBe(endsAt);
      expect(result.error).toMatchObject({ errcode: SQLITE_BUSY });
      expect(store.owner()).toBe("capped-host");
    } finally {
      busy.mockRestore();
      store.close();
    }
  },
);

it("quits cleanly when the run store has no leases table", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spi-quit-no-leases-"));
  const path = join(directory, "runs.sqlite");
  new DatabaseSync(path).close();
  const log = vi.fn();
  try {
    await stopHostAndReleaseLeases(async () => {}, path, log);
    expect(log).toHaveBeenCalledWith("Run store has no leases table; nothing to release");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function hostTree(...runtimes: number[]) {
  const live = new Map(runtimes.map((pid) => [pid, `started-${pid}`]));
  const kill = vi.fn((pid: number) => {
    live.delete(pid);
  });
  const capture = vi.fn(async (_pid: number) =>
    runtimes.map((pid) => ({ pid, started: `started-${pid}`, ppid: 0, gh: false })),
  );
  const log = vi.fn();
  return {
    live,
    kill,
    capture,
    log,
    options: {
      capture,
      reap: (targets: readonly ProcessIdentity[], waitMs: number) =>
        reapProcesses(targets, {
          platform: "darwin",
          kill: (pid) => kill(pid),
          alive: (pid) => live.has(pid),
          identify: async (pids) =>
            new Map(pids.flatMap((pid) => (live.has(pid) ? [[pid, live.get(pid) ?? ""]] : []))),
          waitMs,
        }),
      log,
    },
  };
}

it("captures the runtime before SIGTERM and kills it when it outlives the host", async () => {
  const timers = fakeTimers();
  const host = stubbornHost();
  const tree = hostTree(501);
  const store = leaseStore("graceful-host");
  try {
    const quitting = stopHostAndReleaseLeases(
      () =>
        stopHostTree(
          41,
          () => stopWithin(host.stop, host.kill, { schedule: timers.schedule }),
          tree.options,
        ),
      store.path,
    );
    await vi.waitFor(() => expect(host.stop).toHaveBeenCalledOnce());
    expect(tree.capture).toHaveBeenCalledWith(41);
    expect(tree.capture.mock.invocationCallOrder[0]).toBeLessThan(
      host.stop.mock.invocationCallOrder[0] ?? 0,
    );
    host.exit();
    await quitting;
    expect(host.kill).not.toHaveBeenCalled();
    expect(tree.kill).toHaveBeenCalledWith(501);
    expect(tree.live.size).toBe(0);
    expect(tree.log).not.toHaveBeenCalled();
    expect(store.owner()).toBeNull();
  } finally {
    store.close();
  }
});

it("kills the runtime when Electron reaps the host before the JS fallback, and Quit completes", async () => {
  const timers = fakeTimers();
  const host = stubbornHost();
  const tree = hostTree(502, 503);
  const { app, lifecycle } = fixture(
    true,
    vi.fn(() =>
      stopHostTree(
        42,
        () => stopWithin(host.stop, host.kill, { schedule: timers.schedule }),
        tree.options,
      ),
    ),
  );
  const quitting = lifecycle?.quit();
  await vi.waitFor(() => expect(host.stop).toHaveBeenCalledOnce());
  host.exit();
  await quitting;
  expect(timers.pending).toEqual([expect.objectContaining({ ms: 2000, cancelled: true })]);
  expect(host.kill).not.toHaveBeenCalled();
  expect(tree.kill.mock.calls).toEqual([[502], [503]]);
  expect(tree.live.size).toBe(0);
  expect(app.exited).toBe(true);
});

it("kills the runtime after a hard kill too", async () => {
  const timers = fakeTimers();
  const host = stubbornHost();
  const tree = hostTree(504);
  const stopping = stopHostTree(
    43,
    () => stopWithin(host.stop, host.kill, { schedule: timers.schedule, log: vi.fn() }),
    tree.options,
  );
  await vi.waitFor(() => expect(timers.schedule).toHaveBeenCalledOnce());
  timers.fire(HOST_STOP_GRACE_MS);
  await stopping;
  expect(host.kill).toHaveBeenCalledOnce();
  expect(tree.kill).toHaveBeenCalledWith(504);
  expect(tree.live.size).toBe(0);
});

it("quits normally when the runtime has already exited with the host", async () => {
  const host = stubbornHost();
  const tree = hostTree(505);
  const stopping = stopHostTree(
    44,
    async () => {
      await Promise.resolve();
      tree.live.delete(505);
      host.exit();
    },
    tree.options,
  );
  await stopping;
  expect(tree.kill).not.toHaveBeenCalled();
  expect(tree.log).not.toHaveBeenCalled();
});

it("releases leases and logs when a runtime survives quit, since it never held the store", async () => {
  const tree = hostTree(506);
  const store = leaseStore("exited-host");
  try {
    await stopHostAndReleaseLeases(
      () =>
        stopHostTree(45, async () => {}, {
          ...tree.options,
          reap: async (pids) => [...pids],
        }),
      store.path,
    );
    expect(tree.log).toHaveBeenCalledWith("Host descendants survived quit: 506");
    expect(store.owner()).toBeNull();
  } finally {
    store.close();
  }
});

it("still stops the host when its descendants cannot be captured", async () => {
  const stop = vi.fn(async () => {});
  const log = vi.fn();
  const reap = vi.fn(async () => []);
  await stopHostTree(46, stop, {
    capture: async () => {
      throw new Error("pgrep missing");
    },
    reap,
    log,
  });
  expect(stop).toHaveBeenCalledOnce();
  expect(reap).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith("Host descendants not captured: pgrep missing");
});

it("reaps the runtime but keeps leases when the host's hard kill fails", async () => {
  const tree = hostTree(507);
  const store = leaseStore("stuck-host");
  try {
    await expect(
      stopHostAndReleaseLeases(
        () =>
          stopHostTree(
            47,
            async () => {
              throw new Error("kill EPERM");
            },
            tree.options,
          ),
        store.path,
      ),
    ).rejects.toThrow("kill EPERM");
    expect(tree.kill).toHaveBeenCalledWith(507);
    expect(store.owner()).toBe("stuck-host");
  } finally {
    store.close();
  }
});

function budgetedTree(elapsedMs: number) {
  let clock = 0;
  const reap = vi.fn(async (_targets: readonly ProcessIdentity[], waitMs: number) => {
    clock += waitMs;
    return [];
  });
  const log = vi.fn();
  const stopping = stopHostTree(
    48,
    async () => {
      clock = elapsedMs;
    },
    {
      capture: async () => [{ pid: 508, started: "started-508", ppid: 48, gh: false }],
      reap,
      log,
      now: () => clock,
    },
  );
  return { reap, log, stopping, clock: () => clock };
}

it("bounds quit by the capture, the host's grace and kill wait, and the reap's own wait", () => {
  expect(QUIT_BUDGET_MS).toBe(7500);
  expect(QUIT_BUDGET_MS).toBe(
    DESCENDANT_CAPTURE_MS + HOST_STOP_GRACE_MS + HOST_KILL_WAIT_MS + DESCENDANT_REAP_MS,
  );
  expect(DESCENDANT_REAP_MS).toBe(DESCENDANT_IDENTIFY_MS + DESCENDANT_KILL_MS);
});

it("states quit's worst case as its window, tree and lease release: 9 s on Windows, 8 s on macOS", () => {
  expect(quitWorstCaseMs("win32")).toBe(9000);
  expect(quitWorstCaseMs("win32")).toBe(LEAVE_WAIT_MS + QUIT_BUDGET_MS + LEASE_RELEASE_WAIT_MS);
  expect(quitWorstCaseMs("darwin")).toBe(8000);
  expect(quitWorstCaseMs("darwin")).toBe(LEAVE_WAIT_MS + QUIT_BUDGET_MS);
});

it.each([1200, 7350])("keeps quit within 7.5 s when %i ms are already spent", async (elapsedMs) => {
  const tree = budgetedTree(elapsedMs);
  await tree.stopping;
  expect(tree.reap).toHaveBeenCalledWith(
    expect.anything(),
    QUIT_BUDGET_MS - elapsedMs,
    expect.any(Function),
  );
  expect(tree.clock()).toBeLessThanOrEqual(QUIT_BUDGET_MS);
});

it.each([QUIT_BUDGET_MS, QUIT_BUDGET_MS + 100])(
  "skips the reap and logs once %i ms have spent the quit budget, and Quit still completes",
  async (elapsedMs) => {
    const tree = budgetedTree(elapsedMs);
    await expect(tree.stopping).resolves.toBeUndefined();
    expect(tree.reap).not.toHaveBeenCalled();
    expect(tree.clock()).toBe(elapsedMs);
    expect(tree.log).toHaveBeenCalledWith(
      "Host descendants not reaped: the 7500 ms quit budget is spent (508)",
    );
  },
);

it("verifies and taskkills both descendants when the host exits late after its hard kill", async () => {
  let clock = 0;
  const live = new Map([
    [601, "134000000000000001"],
    [602, "134000000000000002"],
  ]);
  const taskkills: number[] = [];
  const exec = vi.fn(async (file: string, args: readonly string[], timeout: number) => {
    if (file.endsWith("taskkill.exe")) {
      clock += 220;
      taskkills.push(Number(args[1]));
      live.delete(Number(args[1]));
      return { status: 0, stdout: "", stderr: "" };
    }
    // One identity query costs 620 ms; a shorter timeout kills it first.
    if (timeout < 620) {
      clock += timeout;
      throw Object.assign(new Error("Command failed"), { signal: "SIGTERM" });
    }
    clock += 620;
    const stdout = [...live]
      .filter(([pid]) => (args.at(-1) ?? "").includes(`ProcessId=${pid}`))
      .map(([pid, started]) => `${pid}:${started}`)
      .join(",");
    return { status: 0, stdout, stderr: "" };
  });
  const sleep = async (ms: number) => {
    clock += ms;
  };
  const hardKill = vi.fn();
  const log = vi.fn();
  await stopHostTree(
    49,
    async () => {
      clock += HOST_STOP_GRACE_MS;
      hardKill();
      clock += 950;
    },
    {
      capture: async () => {
        clock = 2950;
        return [...live].map(([pid, started]) => ({ pid, started, ppid: 49, gh: false }));
      },
      reap: (targets, waitMs) =>
        reapProcesses(targets, {
          platform: "win32",
          exec,
          now: () => clock,
          sleep,
          alive: (pid) => live.has(pid),
          identify: identifyProcesses({ platform: "win32", exec, now: () => clock, sleep }),
          waitMs,
        }),
      log,
      now: () => clock,
    },
  );
  expect(hardKill).toHaveBeenCalledOnce();
  expect(taskkills).toEqual([601, 602]);
  expect(live.size).toBe(0);
  expect(log).not.toHaveBeenCalled();
  expect(clock).toBeLessThanOrEqual(QUIT_BUDGET_MS);
});
