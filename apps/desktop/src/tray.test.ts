// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import {
  AREAS,
  type Message,
  MessageSchema,
  PROTOCOL_VERSION,
  parseMessage,
  todayMembers,
  ViewSnapshotSchema,
} from "@spi-code/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  bitmap: vi.fn((buffer: Buffer) => buffer),
  menu: vi.fn((items) => items),
  trays: [] as (EventEmitter & {
    setImage: ReturnType<typeof vi.fn>;
    setToolTip: ReturnType<typeof vi.fn>;
    setContextMenu: ReturnType<typeof vi.fn>;
    setTitle: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    isDestroyed: ReturnType<typeof vi.fn>;
  })[],
}));
vi.mock("@spi-code/contracts", async (original) => {
  const contracts = await original<typeof import("@spi-code/contracts")>();
  return { ...contracts, parseMessage: vi.fn(contracts.parseMessage) };
});
vi.mock("electron", () => ({
  Notification: class extends EventEmitter {
    static isSupported = () => true;
    show = vi.fn();
    close = vi.fn();
  },
  nativeImage: { createFromBitmap: electron.bitmap },
  nativeTheme: { shouldUseDarkColors: false },
  Menu: { buildFromTemplate: electron.menu },
  Tray: class extends EventEmitter {
    setImage = vi.fn();
    setToolTip = vi.fn();
    setContextMenu = vi.fn();
    setTitle = vi.fn();
    destroy = vi.fn();
    isDestroyed = vi.fn(() => false);
    constructor() {
      super();
      electron.trays.push(this);
    }
  },
}));

import { readGenerated } from "../../../scripts/watch-generated.mjs";
import { createInterruptNotifications } from "./interrupts.js";
import { windowLeave } from "./leave.js";
import { createOutageNotifications } from "./outage.js";
import { ACTIVE_COUNT_WAIT_MS, createSweepTray, dockBadge, trayChannel } from "./tray.js";
import { wakeSweep } from "./wake.js";

const sweepSchedule = {
  sweepMs: 300_000,
  gitlabMs: 1_800_000,
  securityMs: 1_800_000,
  releasesMs: 3_600_000,
};

beforeEach(() => {
  vi.clearAllMocks();
  electron.trays.length = 0;
});
afterEach(() => vi.useRealTimers());

type Item = { label?: string; type?: string; enabled?: boolean; click?: () => void };
const menu = (): Item[] => electron.menu.mock.calls.at(-1)?.[0] ?? [];
const item = (label: string) => menu().find((entry) => entry.label === label);
/** A local wall-clock time, so the tooltip reads the same HH:MM in every zone. */
const at = (hours: number, minutes: number) => new Date(2026, 10, 9, hours, minutes).toISOString();

it("provides a status line, Sweep now, View sweep, Open and Quit, no Pause, and opens from a tray click", () => {
  const open = vi.fn();
  const quit = vi.fn();
  const viewSweep = vi.fn();
  const tray = createSweepTray(open, quit, { viewSweep });
  expect(menu().map(({ label, type }) => label ?? type)).toEqual([
    "First sweep running",
    "Sweep now",
    "View sweep",
    "separator",
    "Open",
    "Quit",
  ]);
  expect(menu()[0]?.enabled).toBe(false);
  item("Open")?.click?.();
  item("Quit")?.click?.();
  item("View sweep")?.click?.();
  expect(viewSweep).toHaveBeenCalledOnce();
  electron.trays[0]?.emit("click");
  expect(open).toHaveBeenCalledTimes(2);
  expect(quit).toHaveBeenCalledOnce();
  expect(tray.present()).toBe(true);
  tray.dispose();
  expect(electron.trays[0]?.destroy).toHaveBeenCalledOnce();
});

function snapshot(
  states: ("fresh" | "stale" | "incomplete" | "deferred" | "failed" | "unread")[],
  {
    interrupts = 0,
    members = 0,
    sweptAt = at(8, 2),
  }: { interrupts?: number; members?: number; sweptAt?: string } = {},
): Message {
  return briefed(read(states, sweptAt), interrupts, members);
}

function read(
  states: ("fresh" | "stale" | "incomplete" | "deferred" | "failed" | "unread")[],
  sweptAt: string,
): Message {
  const fixture = ViewSnapshotSchema.parse(JSON.parse(readGenerated("snapshot-59d6895.json")));
  return {
    version: PROTOCOL_VERSION,
    id: "snapshot",
    kind: "event",
    type: "view.snapshot",
    payload: {
      ...fixture,
      sweptAt,
      areas: AREAS.map((area, index) => {
        const state = states[index % states.length] ?? "unread";
        return {
          area,
          envelope:
            state === "unread"
              ? { source: area, state }
              : {
                  source: area,
                  state,
                  observedAt: sweptAt,
                  completeness:
                    state === "incomplete"
                      ? { kind: "cut", reason: "fixture", read: 1, total: 2 }
                      : { kind: "complete" },
                },
        };
      }),
    },
  };
}

it("updates the dot and wording from validated host sweep evidence, including failure precedence", () => {
  const tray = createSweepTray(vi.fn(), vi.fn());
  const native = electron.trays[0];
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - First sweep running");
  tray.observe(snapshot(["fresh"]));
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - All fresh · swept 08:02");
  const fresh = electron.bitmap.mock.calls.at(-1)?.[0];
  tray.observe(snapshot(["stale", "incomplete"]));
  expect(native?.setToolTip).toHaveBeenLastCalledWith(
    "SPI Code - Areas cut or stale · swept 08:02",
  );
  expect(electron.bitmap.mock.calls.at(-1)?.[0]).not.toEqual(fresh);
  tray.observe(snapshot(["fresh"]));
  tray.observe(snapshot(["fresh", "deferred"]));
  expect(native?.setToolTip).toHaveBeenLastCalledWith(
    "SPI Code - Areas cut or stale · swept 08:02",
  );
  tray.observe(snapshot(["stale", "failed"]));
  tray.observe({
    version: PROTOCOL_VERSION,
    id: "budget",
    kind: "event",
    type: "sweep.status",
    payload: {
      remaining: 0,
      resetAt: null,
      deferredAreas: [{ area: "security", reason: "budget" }],
      nextSweepAt: null,
      schedule: sweepSchedule,
      lastSweep: null,
    },
  });
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - Read failed · swept 08:02");
  tray.disconnected();
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - Host reconnecting");
  tray.observe({
    version: PROTOCOL_VERSION,
    id: "host",
    kind: "response",
    type: "error",
    payload: { code: "host_unavailable", message: "Restart SPI Code to reconnect." },
  });
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - Host stopped");
});

function progress(
  outcome: "running" | "committed" | "failed",
  { first = true, settled = 9 }: { first?: boolean; settled?: number } = {},
): Message {
  const at = "2026-11-09T08:00:00Z";
  const sources = Array.from({ length: 12 }, (_, index) =>
    index < settled
      ? { source: `source-${index}`, state: "read" as const, startedAt: at, endedAt: at }
      : index === settled
        ? { source: `source-${index}`, state: "reading" as const, startedAt: at }
        : { source: `source-${index}`, state: "waiting" as const },
  );
  const common = { sweep: "sweep-1", startedAt: at, first, usualMs: null, sources };
  return {
    version: PROTOCOL_VERSION,
    id: `progress-${outcome}`,
    kind: "event",
    type: "sweep.progress",
    payload:
      outcome === "failed"
        ? {
            ...common,
            outcome,
            code: "save",
            failure: "The snapshot could not be saved.",
            nextAttemptAt: "2026-11-09T08:10:00Z",
          }
        : { ...common, outcome, nextAttemptAt: null },
  } as Message;
}

/**
 * The fixture's brief with `interrupts` distinct interruptions, one of them carried twice under an
 * alias, and `members` distinct Today members, the first of them on a second line too.
 */
function briefed(message: Message, interrupts: number, members: number): Message {
  if (message.type !== "view.snapshot") throw new Error("expected a snapshot");
  const { briefing } = message.payload;
  const [line] = briefing.lines ?? [];
  const [member] = line?.members ?? [];
  if (!line || !member) throw new Error("fixture has no Today member");
  const held = Array.from({ length: members }, (_, index) => ({
    ...member,
    id: `member-${index}`,
  }));
  const counted = line.status
    ? {
        ...line,
        status: line.status.map((pair) => ({ ...pair, n: held.length })),
        forks: held.map(({ fork }) => fork),
      }
    : line;
  const lines = held.length
    ? [
        { ...counted, members: held },
        { ...counted, id: `${line.id}:again`, members: held.slice(0, 1) },
      ]
    : [];
  let left = interrupts;
  const focus = briefing.focus.map((item) =>
    item.attention === "interrupt" && left-- > 0
      ? item
      : { ...item, attention: "surface" as const },
  );
  const first = focus.find(({ attention }) => attention === "interrupt");
  const rest = briefing.rest.map((item) =>
    first ? { ...item, attention: "interrupt" as const, ids: [...item.ids, first.id] } : item,
  );
  return {
    ...message,
    payload: {
      ...message.payload,
      briefing: { ...briefing, focus, rest, lines },
      provenance: message.payload.provenance.filter(
        ({ path }) => !path.startsWith("/briefing/lines/"),
      ),
    },
  } as Message;
}

it("counts the sweep's progress while the first sweep runs and paints failed when it stops outright", () => {
  const tray = createSweepTray(vi.fn(), vi.fn());
  const native = electron.trays[0];
  tray.observe(progress("running"));
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - First sweep running · 9 of 12");
  const running = electron.bitmap.mock.calls.at(-1)?.[0];
  tray.observe(progress("failed"));
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - First sweep stopped");
  expect(electron.bitmap.mock.calls.at(-1)?.[0]).not.toEqual(running);
  tray.observe(progress("running", { settled: 2 }));
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - First sweep running · 2 of 12");
  tray.observe(snapshot(["fresh"]));
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - Today is ready");
  tray.observe(status(false));
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - Today is ready");
  tray.observe(progress("running", { first: false }));
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - Sweeping 9 of 12 · last 08:02");
  tray.observe(progress("failed", { first: false }));
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - All fresh · swept 08:02");
  tray.observe(snapshot(["fresh"]));
  expect(native?.setToolTip).toHaveBeenLastCalledWith("SPI Code - All fresh · swept 08:02");
});

it("notifies 'Today is ready' once, when hidden, with the 16 Nov Status count", () => {
  const notify = vi.fn();
  let hidden = true;
  const tray = createSweepTray(vi.fn(), vi.fn(), { hidden: () => hidden, notify });
  tray.observe(progress("running"));
  tray.observe(progress("committed", { settled: 12 }));
  expect(notify).not.toHaveBeenCalled();
  tray.observe(nov16());
  expect(notify).toHaveBeenCalledExactlyOnceWith("Today is ready", "24 need you.");
  tray.disconnected();
  tray.observe(progress("running"));
  tray.observe(nov16());
  tray.observe(progress("running", { first: false }));
  tray.observe(nov16());
  expect(notify).toHaveBeenCalledOnce();

  hidden = false;
  const shown = vi.fn();
  const visible = createSweepTray(vi.fn(), vi.fn(), { hidden: () => hidden, notify: shown });
  visible.observe(progress("running"));
  visible.observe(nov16());
  hidden = true;
  visible.observe(nov16());
  expect(shown).not.toHaveBeenCalled();
  expect(electron.trays[1]?.setToolTip).toHaveBeenCalledWith("SPI Code - Today is ready");
});

it.each([
  { members: 1, body: "1 needs you." },
  { members: 0, body: undefined },
  { members: undefined, body: undefined },
])("hands over with $members Today members and body $body", ({ members, body }) => {
  const notify = vi.fn();
  const tray = createSweepTray(vi.fn(), vi.fn(), { hidden: () => true, notify });
  const brief = snapshot(["fresh"], { interrupts: 2, members: members ?? 0 });
  if (brief.type !== "view.snapshot") throw new Error("expected a snapshot");
  if (members === undefined) delete brief.payload.briefing.lines;
  tray.observe(progress("running"));
  tray.observe(brief);
  expect(notify).toHaveBeenCalledExactlyOnceWith("Today is ready", body);
});

it("stays quiet over a kept snapshot", () => {
  const kept = vi.fn();
  const replay = createSweepTray(vi.fn(), vi.fn(), { hidden: () => true, notify: kept });
  replay.observe(snapshot(["fresh"]));
  replay.observe(progress("running", { first: false }));
  replay.observe(snapshot(["fresh"]));
  expect(kept).not.toHaveBeenCalled();
});

function status(deferred: boolean): Message {
  return {
    version: PROTOCOL_VERSION,
    id: "budget",
    kind: "event",
    type: "sweep.status",
    payload: {
      remaining: deferred ? 0 : 40,
      resetAt: null,
      deferredAreas: deferred ? [{ area: "security", reason: "budget" }] : [],
      nextSweepAt: null,
      schedule: sweepSchedule,
      lastSweep: null,
    },
  } as Message;
}

it("keeps the first sweep's stopped and ready text when budget status arrives", () => {
  const bitmap = () => electron.bitmap.mock.calls.at(-1)?.[0];
  const stopped = createSweepTray(vi.fn(), vi.fn());
  stopped.observe(progress("running"));
  const unread = bitmap();
  stopped.observe(progress("failed"));
  const failed = bitmap();
  stopped.observe(status(false));
  expect(electron.trays[0]?.setToolTip).toHaveBeenLastCalledWith("SPI Code - First sweep stopped");
  expect(bitmap()).toEqual(failed);
  expect(bitmap()).not.toEqual(unread);

  const ready = createSweepTray(vi.fn(), vi.fn());
  ready.observe(progress("running"));
  ready.observe(snapshot(["stale", "failed"]));
  expect(electron.trays[1]?.setToolTip).toHaveBeenLastCalledWith("SPI Code - Today is ready");
  expect(bitmap()).toEqual(failed);
  ready.observe(status(true));
  expect(electron.trays[1]?.setToolTip).toHaveBeenLastCalledWith("SPI Code - Today is ready");
  expect(bitmap()).toEqual(failed);
  ready.observe(snapshot(["fresh"]));
  ready.observe(status(true));
  expect(electron.trays[1]?.setToolTip).toHaveBeenLastCalledWith(
    "SPI Code - Areas cut or stale · swept 08:02",
  );
});

class Port extends EventEmitter {
  postMessage = vi.fn();
  start = vi.fn();
  close = vi.fn();
}

function countRelay() {
  const channels: { port1: Port; port2: Port }[] = [];
  const relay = trayChannel(() => {
    const channel = { port1: new Port(), port2: new Port() };
    channels.push(channel);
    return channel;
  }, []);
  const connect = () => {
    const offset = channels.length;
    relay.connect();
    const host = channels[offset + 1]?.port1;
    const window = channels[offset]?.port2;
    if (!host || !window) throw new Error("missing relay ports");
    return {
      pendingId: () => host.postMessage.mock.lastCall?.[0].id as string,
      request: (data: unknown) => window.emit("message", { data, ports: [] }),
      reply: (data: unknown) => host.emit("message", { data, ports: [] }),
      host,
      window,
    };
  };
  return { relay, connect };
}

const countReply = (id: string, count: unknown = 0) => ({
  version: PROTOCOL_VERSION,
  id,
  kind: "response",
  type: "threads.active-count.result",
  payload: { count },
});

it("reads only correlated counts and keeps main's random request ids off the window relay", async () => {
  const { relay, connect } = countRelay();
  await expect(relay.activeTurnCount()).resolves.toBeUndefined();
  const port = connect();
  const first = relay.activeTurnCount();
  const firstId = port.pendingId();
  const second = relay.activeTurnCount();
  const secondId = port.pendingId();
  expect(firstId).toMatch(/[0-9a-f]{8}-[0-9a-f-]{27}$/u);
  expect(secondId).not.toBe(firstId);
  port.request({
    version: PROTOCOL_VERSION,
    id: firstId,
    kind: "request",
    type: "ping",
    payload: {},
  });
  expect(port.host.postMessage).toHaveBeenCalledTimes(2);
  port.reply(countReply(secondId, 3));
  port.reply(countReply(firstId));
  await expect(first).resolves.toBe(0);
  await expect(second).resolves.toBe(3);
  expect(port.window.postMessage).not.toHaveBeenCalled();
});

it.each([
  ["fractional", countReply("", 0.5)],
  ["negative", countReply("", -1)],
  ["non-number", countReply("", "0")],
  ["unreadable", { type: "threads.active-count.result" }],
  [
    "error",
    {
      version: PROTOCOL_VERSION,
      kind: "response",
      type: "error",
      payload: { code: "offline", message: "Host offline" },
    },
  ],
])("treats a %s host count reply as unknown", async (_label, response) => {
  const { relay, connect } = countRelay();
  const port = connect();
  const pending = relay.activeTurnCount();
  port.reply({ ...response, id: port.pendingId() });
  await expect(pending).resolves.toBeUndefined();
});

it("ignores a reply to a window-chosen id and bounds the wait for late replies", async () => {
  vi.useFakeTimers();
  const { relay, connect } = countRelay();
  const port = connect();
  const pending = relay.activeTurnCount();
  const id = port.pendingId();
  const wrong = countReply("window-chose-this");
  port.reply(wrong);
  expect(port.window.postMessage).toHaveBeenCalledExactlyOnceWith(wrong, []);
  await vi.advanceTimersByTimeAsync(ACTIVE_COUNT_WAIT_MS);
  port.reply(countReply(id));
  await expect(pending).resolves.toBeUndefined();
});

it("discards counts from the previous host connection even if a reply was already queued", async () => {
  const { relay, connect } = countRelay();
  const previous = connect();
  const queued = relay.activeTurnCount();
  previous.reply(countReply(previous.pendingId()));
  const current = connect();
  await expect(queued).resolves.toBeUndefined();
  const pending = relay.activeTurnCount();
  const id = current.pendingId();
  previous.reply(countReply(id, 9));
  current.reply(countReply(id, 1));
  await expect(pending).resolves.toBe(1);

  const disconnected = relay.activeTurnCount();
  relay.dispose();
  current.reply(countReply(current.pendingId()));
  await expect(disconnected).resolves.toBeUndefined();
  expect(relay.connected()).toBe(false);
});

it("observes host messages while forwarding both directions and closes old relays on reconnect", () => {
  const channels: { port1: Port; port2: Port }[] = [];
  const makeChannel = () => {
    const channel = { port1: new Port(), port2: new Port() };
    channels.push(channel);
    return channel;
  };
  const observe = vi.fn();
  const bridge = trayChannel(makeChannel, [observe]);
  const transferred = bridge.connect();
  expect(transferred.port1).toBe(channels[0]?.port1);
  expect(transferred.port2).toBe(channels[1]?.port2);
  const message = snapshot(["fresh"]);
  channels[1]?.port1.emit("message", { data: message, ports: [] });
  expect(observe).toHaveBeenCalledWith(message);
  expect(channels[0]?.port2.postMessage).toHaveBeenCalledWith(message, []);
  const request = { malformed: true };
  channels[0]?.port2.emit("message", { data: request, ports: [] });
  expect(channels[1]?.port1.postMessage).toHaveBeenCalledWith(request, []);
  bridge.connect();
  expect(channels[0]?.port2.close).toHaveBeenCalledOnce();
  expect(channels[1]?.port1.close).toHaveBeenCalledOnce();
  bridge.dispose();
  expect(channels[2]?.port2.close).toHaveBeenCalledOnce();
  expect(channels[3]?.port1.close).toHaveBeenCalledOnce();
});

it("forwards each host message before observing it, even when the observer throws", () => {
  const channels: { port1: Port; port2: Port }[] = [];
  const observe = vi.fn(() => {
    throw new Error("observer broke");
  });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  trayChannel(() => {
    const channel = { port1: new Port(), port2: new Port() };
    channels.push(channel);
    return channel;
  }, [observe]).connect();
  const first = snapshot(["fresh"]);
  const second = snapshot(["failed"]);
  expect(() => {
    channels[1]?.port1.emit("message", { data: first, ports: [] });
    channels[1]?.port1.emit("message", { data: second, ports: [] });
  }).not.toThrow();
  const forwarded = channels[0]?.port2.postMessage;
  expect(forwarded?.mock.calls).toEqual([
    [first, []],
    [second, []],
  ]);
  expect(forwarded?.mock.invocationCallOrder[0]).toBeLessThan(
    observe.mock.invocationCallOrder[0] ?? 0,
  );
  expect(logged).toHaveBeenCalledTimes(2);
  logged.mockRestore();
});

it("validates each host message once, refuses a bad one for every observer and outlives a throwing one", () => {
  const channels: { port1: Port; port2: Port }[] = [];
  const broken = vi.fn(() => {
    throw new Error("observer broke");
  });
  const observe = vi.fn();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  trayChannel(() => {
    const channel = { port1: new Port(), port2: new Port() };
    channels.push(channel);
    return channel;
  }, [broken, observe, observe]).connect();
  const good = snapshot(["fresh"]);
  const bad = { ...good, payload: { ...good.payload, cursor: -1 } };
  vi.mocked(parseMessage).mockClear();
  for (const data of [bad, good]) channels[1]?.port1.emit("message", { data, ports: [] });
  expect(parseMessage).toHaveBeenCalledTimes(2);
  expect(channels[0]?.port2.postMessage.mock.calls).toEqual([
    [bad, []],
    [good, []],
  ]);
  expect(warned).toHaveBeenCalledExactlyOnceWith(
    "Rejected invalid host message for the sweep-state dot",
  );
  expect(broken).toHaveBeenCalledOnce();
  expect(observe.mock.calls).toEqual([[good], [good]]);
  expect(logged).toHaveBeenCalledOnce();
  logged.mockRestore();
  warned.mockRestore();
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

it("lets every desktop observer read one shared message without changing it", () => {
  vi.useFakeTimers();
  const window = { focused: () => false, open: vi.fn() };
  const tray = createSweepTray(vi.fn(), vi.fn());
  const outage = createOutageNotifications({ ...window, power: new EventEmitter() });
  const observers = [
    windowLeave(() => true),
    wakeSweep(new EventEmitter(), () => true),
    tray,
    createInterruptNotifications(window),
    outage,
  ];
  const messages = [
    progress("running", { first: true, settled: 2 }),
    snapshot(["fresh"], { interrupts: 2, members: 3 }),
    status(true),
    setup("signed-out"),
    signedOut("github"),
    setup("ready"),
  ].map((message) => deepFreeze(MessageSchema.parse(message)));
  for (const message of messages)
    for (const { observe } of observers) expect(() => observe(message)).not.toThrow();
  tray.dispose();
  outage.dispose();
});

/** A later sweep that finished with one source failed for want of a sign-in. */
function signedOut(source: string, outcome: "committed" | "running" = "committed"): Message {
  const message = progress(outcome, { first: false, settled: 12 });
  if (message.type !== "sweep.progress") throw new Error("expected progress");
  const sources = message.payload.sources.map((entry, index) =>
    index === 0
      ? {
          source,
          state: "failed" as const,
          code: "signin" as const,
          reason: "The tool is not signed in.",
          startedAt: at(8, 0),
          endedAt: at(8, 0),
        }
      : entry,
  );
  return { ...message, payload: { ...message.payload, sources } } as Message;
}

function setup(
  gh: "ready" | "signed-out" | "missing",
  glab: "ready" | "signed-out" = "ready",
): Message {
  const ready = gh === "ready";
  return {
    version: PROTOCOL_VERSION,
    id: "setup",
    kind: "event",
    type: "setup.state",
    payload: {
      tools: [
        { tool: "git", state: "ready", action: null },
        {
          tool: "gh",
          state: gh,
          action: ready ? null : gh === "missing" ? "install" : "signin",
        },
        { tool: "glab", state: glab, action: glab === "ready" ? null : "signin" },
      ],
      watchReady: ready,
      disabledReason: ready ? null : "GitHub CLI is not ready.",
    },
  } as Message;
}

function scheduled(nextSweepAt: string | null): Message {
  const message = status(false);
  if (message.type !== "sweep.status") throw new Error("expected status");
  return { ...message, payload: { ...message.payload, nextSweepAt } } as Message;
}

it("reads each designed tooltip after the first sweep, keeping the committed dot while sweeping", () => {
  const tray = createSweepTray(vi.fn(), vi.fn());
  const native = electron.trays[0];
  const tip = () => native?.setToolTip.mock.calls.at(-1)?.[0];
  const dot = () => electron.bitmap.mock.calls.at(-1)?.[0];
  tray.observe(snapshot(["fresh"]));
  expect(tip()).toBe("SPI Code - All fresh · swept 08:02");
  const fresh = dot();
  tray.observe(progress("running", { first: false, settled: 4 }));
  expect(tip()).toBe("SPI Code - Sweeping 4 of 12 · last 08:02");
  expect(dot()).toEqual(fresh);
  tray.observe(snapshot(["fresh"], { members: 2, sweptAt: at(8, 7) }));
  tray.observe(progress("committed", { first: false, settled: 12 }));
  expect(tip()).toBe("SPI Code - 2 need you · swept 08:07");
  tray.observe(snapshot(["fresh"], { members: 1, sweptAt: at(8, 7) }));
  expect(tip()).toBe("SPI Code - 1 needs you · swept 08:07");

  tray.observe(signedOut("upstream"));
  expect(tip()).toBe("SPI Code - Can't read: glab signed out");
  expect(dot()).not.toEqual(fresh);
  tray.observe(progress("failed", { first: false }));
  expect(tip()).toBe("SPI Code - Can't read: glab signed out");
  tray.observe(progress("committed", { first: false, settled: 12 }));
  expect(tip()).toBe("SPI Code - 1 needs you · swept 08:07");
  // auth checks both tools, so its sign-in failure names no tool until setup says which.
  tray.observe(signedOut("auth"));
  expect(tip()).toBe("SPI Code - 1 needs you · swept 08:07");

  tray.observe(setup("signed-out"));
  expect(tip()).toBe("SPI Code - Can't read: gh signed out");
  tray.observe(setup("missing"));
  expect(tip()).toBe("SPI Code - Watch is off");
  tray.observe(setup("ready"));
  tray.observe(snapshot(["fresh"]));
  expect(tip()).toBe("SPI Code - All fresh · swept 08:02");
});

it.each([
  ["gh signed out", "signed-out", "Can't read: gh signed out"],
  ["Watch off", "missing", "Watch is off"],
] as const)(
  "keeps saying %s when a reload or a host restart sends the last snapshot again",
  (_label, gh, text) => {
    const badge = vi.fn();
    const tray = createSweepTray(vi.fn(), vi.fn(), { badge });
    const tip = () => electron.trays[0]?.setToolTip.mock.calls.at(-1)?.[0];
    const dot = () => electron.bitmap.mock.calls.at(-1)?.[0];
    const swept = snapshot(["fresh"], { members: 2 });
    const replay = () => {
      tray.observe(swept);
      tray.observe(scheduled(null));
    };
    tray.observe(setup("ready"));
    replay();
    expect(badge).toHaveBeenLastCalledWith("2");

    tray.observe(setup(gh));
    const halted = dot();
    // A connection starts with the setup state, then the window's subscription brings the snapshot.
    tray.observe(setup(gh));
    replay();
    expect(tip()).toBe(`SPI Code - ${text}`);
    expect(dot()).toEqual(halted);
    expect(menu()[0]?.label).toBe(text);
    expect(item("Sweep now")?.enabled).toBe(false);
    expect(badge).toHaveBeenLastCalledWith("");

    tray.disconnected();
    expect(tip()).toBe("SPI Code - Host reconnecting");
    replay();
    expect(tip()).toBe(`SPI Code - ${text}`);

    tray.observe(setup("ready"));
    expect(tip()).toBe("SPI Code - 2 need you · swept 08:02");
    expect(item("Sweep now")?.enabled).toBe(true);
    expect(badge).toHaveBeenLastCalledWith("2");
  },
);

it("shows the next sweep in the menu's status line only while it is ahead, and Sweeping while one runs", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date(2026, 10, 9, 8, 4));
  const tray = createSweepTray(vi.fn(), vi.fn());
  tray.observe(snapshot(["fresh"]));
  tray.observe(scheduled(at(8, 7)));
  expect(menu()[0]).toMatchObject({ label: "Swept 08:02 · next 08:07", enabled: false });
  expect(item("Sweep now")?.enabled).toBe(true);
  const built = electron.menu.mock.calls.length;
  tray.observe(scheduled(at(8, 7)));
  expect(electron.menu.mock.calls.length).toBe(built);
  vi.advanceTimersByTime(3 * 60_000 + 1);
  expect(menu()[0]?.label).toBe("Swept 08:02");
  tray.observe(scheduled(at(8, 1)));
  expect(menu()[0]?.label).toBe("Swept 08:02");

  tray.observe(scheduled(null));
  tray.observe(progress("running", { first: false, settled: 4 }));
  expect(menu()[0]?.label).toBe("Sweeping · 4 of 12");
  expect(item("Sweep now")?.enabled).toBe(false);
  expect(item("View sweep")?.enabled).not.toBe(false);
  tray.observe(progress("committed", { first: false, settled: 12 }));
  expect(item("Sweep now")?.enabled).toBe(true);
  tray.observe(setup("missing"));
  expect(menu()[0]?.label).toBe("Watch is off");
  expect(item("Sweep now")?.enabled).toBe(false);
  tray.observe(setup("ready"));
  expect(item("Sweep now")?.enabled).toBe(true);
  tray.disconnected();
  expect(menu()[0]?.label).toBe("Host reconnecting");
  expect(item("Sweep now")?.enabled).toBe(false);
  tray.dispose();
});

it("badges the dock with the Today count, 9+ past nine, and clears it when the count goes", () => {
  expect([0, 1, 9, 10, 42].map(dockBadge)).toEqual(["", "1", "9", "9+", "9+"]);
  const badge = vi.fn();
  const tray = createSweepTray(vi.fn(), vi.fn(), { badge });
  tray.observe(snapshot(["fresh"], { interrupts: 2 }));
  expect(badge).not.toHaveBeenCalled();
  tray.observe(snapshot(["fresh"], { members: 2 }));
  tray.observe(snapshot(["fresh"], { members: 2 }));
  tray.observe(snapshot(["fresh"], { members: 9 }));
  tray.observe(snapshot(["fresh"], { members: 12 }));
  expect(electron.trays[0]?.setToolTip).toHaveBeenLastCalledWith(
    "SPI Code - 12 need you · swept 08:02",
  );
  tray.disconnected();
  expect(badge.mock.calls).toEqual([["2"], ["9"], ["9+"], [""]]);
  expect(electron.trays[0]?.setTitle).not.toHaveBeenCalled();
});

it("tips the 6 Nov snapshot with 16 to do after its release and 13 unread rollout reviews, and badges a smaller count", () => {
  const badge = vi.fn();
  const tray = createSweepTray(vi.fn(), vi.fn(), { badge });
  const fresh = read(["fresh"], at(8, 2));
  if (fresh.type !== "view.snapshot") throw new Error("expected a snapshot");
  const path = new URL("../../../fixtures/watch/snapshot-1106.json", import.meta.url);
  const body = ViewSnapshotSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  expect(todayMembers(body.briefing)).toHaveLength(29);
  tray.observe({
    ...fresh,
    payload: { ...body, areas: fresh.payload.areas, sweptAt: fresh.payload.sweptAt },
  });
  expect(electron.trays[0]?.setToolTip).toHaveBeenLastCalledWith(
    "SPI Code - 16 need you · swept 08:02",
  );
  expect(badge).toHaveBeenLastCalledWith("9+");

  const rollout = body.briefing.lines?.find(({ rollout }) => rollout);
  if (!rollout) throw new Error("6 Nov has template sync PRs");
  const members = rollout.members.slice(0, 3);
  body.provenance = [];
  body.briefing.lines = [
    {
      ...rollout,
      subject: "3 forks",
      status: rollout.status?.map((pair) => ({ ...pair, n: members.length })),
      forks: members.map(({ fork }) => fork),
      members,
    },
  ];
  tray.observe({
    ...fresh,
    payload: { ...body, areas: fresh.payload.areas, sweptAt: fresh.payload.sweptAt },
  });
  expect(badge).toHaveBeenLastCalledWith("3");
});

/** The old 16 Nov brief: 18 members prove a 24 Status count, over a fresh 6 Nov read. */
function nov16(): Message {
  const text = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const recorded = JSON.parse(text("../../../fixtures/watch/snapshot-1106.json"));
  const fixture = JSON.parse(text("../../window/src/components/place/members-1116.json"));
  const fresh = read(["fresh"], at(8, 2));
  if (fresh.type !== "view.snapshot") throw new Error("expected a snapshot");
  const body = ViewSnapshotSchema.parse({
    ...recorded,
    provenance: [],
    stations: fixture.stations,
    briefing: {
      ...recorded.briefing,
      lines: fixture.lines,
      places: fixture.places,
      focus: fixture.items,
      rest: [],
      repositories: { ...recorded.briefing.repositories, rows: fixture.repositories },
    },
  });
  return {
    ...fresh,
    payload: { ...body, sweptAt: fresh.payload.sweptAt, areas: fresh.payload.areas },
  };
}

it("badges and tips the 16 Nov brief with its Status count, never its Interrupts", () => {
  const badge = vi.fn();
  const tray = createSweepTray(vi.fn(), vi.fn(), { badge });
  const tip = () => electron.trays[0]?.setToolTip.mock.calls.at(-1)?.[0];
  const dot = () => electron.bitmap.mock.calls.at(-1)?.[0];
  const brief = nov16();
  if (brief.type !== "view.snapshot") throw new Error("expected a snapshot");
  expect(todayMembers(brief.payload.briefing)).toHaveLength(18);
  tray.observe(brief);
  expect(badge.mock.calls).toEqual([[dockBadge(24)]]);
  expect(tip()).toBe("SPI Code - 24 need you · swept 08:02");
  const fresh = dot();
  delete brief.payload.briefing.lines;
  tray.observe(brief);
  expect(badge.mock.calls.at(-1)).toEqual([""]);
  expect(tip()).toBe("SPI Code - Today not read · swept 08:02");
  expect(dot()).not.toEqual(fresh);
});

it("sends Sweep now from the tray through the real relay to the host's sweep.request route", async () => {
  const { MessageChannel } = await import("node:worker_threads");
  const { attachHostPort, WatchRoutes } = await import("@spi-code/host");
  type NodePort = InstanceType<typeof MessageChannel>["port1"];
  const adapt = (port: NodePort) => {
    const adapted = {
      on(_event: "message", listener: (event: { data: unknown; ports: never[] }) => void) {
        port.on("message", (data: unknown) => listener({ data, ports: [] }));
        return adapted;
      },
      postMessage: (data: unknown) => port.postMessage(data),
      start: () => port.start(),
      close: () => port.close(),
    };
    return adapted;
  };
  const opened: NodePort[] = [];
  const relay = trayChannel(() => {
    const channel = new MessageChannel();
    opened.push(channel.port1, channel.port2);
    return { port1: adapt(channel.port1), port2: adapt(channel.port2) };
  }, [(message) => tray.observe(message)]);
  const tray = createSweepTray(vi.fn(), vi.fn(), { request: (message) => relay.request(message) });
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  item("Sweep now")?.click?.();
  expect(warned).toHaveBeenCalledExactlyOnceWith("Sweep now could not reach the host");
  warned.mockRestore();
  try {
    const requested = new Promise<unknown>((resolve) => {
      const watch = new WatchRoutes({
        db: () => {
          throw new Error("Sweep now must not open the store");
        },
        fleet: "fleet",
        ctx: {} as ConstructorParameters<typeof WatchRoutes>[0]["ctx"],
        appData: "",
        exec: {
          runJSON: async () => {
            throw new Error("Sweep now must not read");
          },
          runText: async () => {
            throw new Error("Sweep now must not read");
          },
        },
        onError: (error) => {
          throw error;
        },
        requestSweep: async (request) => {
          resolve(request);
          return true;
        },
      });
      const { port2 } = relay.connect();
      attachHostPort(port2, process.pid, watch.routes);
    });
    item("Sweep now")?.click?.();
    await expect(requested).resolves.toEqual({ now: true });
  } finally {
    relay.dispose();
    for (const port of opened) port.close();
    tray.dispose();
  }
});

it("names glab, never gh, when only glab is signed out", () => {
  const tray = createSweepTray(vi.fn(), vi.fn());
  const tip = () => electron.trays[0]?.setToolTip.mock.calls.at(-1)?.[0];
  tray.observe(setup("ready", "signed-out"));
  tray.observe(snapshot(["fresh"]));
  tray.observe(signedOut("auth"));
  expect(tip()).toBe("SPI Code - Can't read: glab signed out");
  tray.observe(signedOut("radar"));
  expect(tip()).toBe("SPI Code - Can't read: glab signed out");
  tray.observe(setup("ready", "ready"));
  expect(tip()).toBe("SPI Code - Can't read: glab signed out");
  tray.observe(signedOut("auth"));
  expect(tip()).toBe("SPI Code - All fresh · swept 08:02");
  expect(electron.trays[0]?.setToolTip.mock.calls.flat()).not.toContain(
    "SPI Code - Can't read: gh signed out",
  );
});

it("keeps the committed signed-out red while a routine sweep runs", () => {
  const tray = createSweepTray(vi.fn(), vi.fn());
  const tip = () => electron.trays[0]?.setToolTip.mock.calls.at(-1)?.[0];
  const dot = () => electron.bitmap.mock.calls.at(-1)?.[0];
  tray.observe(snapshot(["fresh"]));
  const fresh = dot();
  tray.observe(signedOut("upstream"));
  expect(tip()).toBe("SPI Code - Can't read: glab signed out");
  const red = dot();
  expect(red).not.toEqual(fresh);
  tray.observe(progress("running", { first: false, settled: 4 }));
  expect(tip()).toBe("SPI Code - Sweeping 4 of 12 · last 08:02");
  expect(dot()).toEqual(red);
  tray.observe(progress("committed", { first: false, settled: 12 }));
  expect(tip()).toBe("SPI Code - All fresh · swept 08:02");
  expect(dot()).toEqual(fresh);
});
