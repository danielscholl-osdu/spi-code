// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Message, PROTOCOL_VERSION, parseMessage } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StoreApi } from "zustand/vanilla";
import briefing from "../../../../fixtures/rib-59d6895/oracle/briefing.json?raw";
import releases from "../../../../fixtures/rib-59d6895/oracle/releases.json?raw";
import { midSweep, sweepEvent, sweepStatus } from "../components/sweep/test-helper.js";
import { changesStore } from "../panels/thread/changes-store.js";
import { publicationStore } from "../panels/thread/publication-store.js";
import { testSnapshot } from "../store/test-snapshot.js";
import { watchStore } from "../store/watch.js";
import { installSpi } from "../test-utils/harness.js";
import { threadStore } from "../threads/store.js";
import { hostMessages } from "./host-messages.js";
import { useHostConnection } from "./useHostConnection.js";

vi.mock("@spi-code/contracts", async (original) => {
  const contracts = await original<typeof import("@spi-code/contracts")>();
  return { ...contracts, parseMessage: vi.fn(contracts.parseMessage) };
});

type Receiver = StoreApi<{ receive(message: Message): void }>;
const stores = [threadStore, changesStore, publicationStore, watchStore] as unknown as Receiver[];
const quiet = () => {};
const controls = {
  openReadiness: quiet,
  openAbout: quiet,
  setSettingsOpen: quiet,
  setFindOpen: quiet,
};
function Probe() {
  return <p>{useHostConnection(controls).error}</p>;
}

let cleanup: () => Promise<void>;
let deliver: (message: unknown) => Promise<void>;
let shown: () => string | null;
beforeEach(async () => {
  const listeners = new Set<(message: unknown) => void>();
  const harness = installSpi({
    onMessage: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const before = stores.map((store) => [store, store.getState()] as const);
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<Probe />));
  deliver = (message) =>
    act(async () => {
      for (const listener of listeners) listener(message);
    });
  shown = () => container.textContent;
  cleanup = async () => {
    await act(async () => root.unmount());
    for (const [store, state] of before) store.setState(state, true);
    harness.restore();
  };
});
afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
});

/** Replaces each store's receive with a spy that still runs it, or with `instead`. */
function watchReceives(instead?: (message: Message) => void) {
  return stores.map((store) => {
    const receive = vi.fn(instead ?? store.getState().receive);
    store.setState({ receive });
    return receive;
  });
}

const body = (cursor: number) => testSnapshot(briefing, releases, { cursor });
const raw = (type: string, payload: unknown) => ({
  version: PROTOCOL_VERSION,
  id: "host",
  kind: "event",
  type,
  payload,
});

it("validates a host message once and hands every store and view the same one", async () => {
  const receives = watchReceives();
  const view = vi.fn();
  const unsubscribe = hostMessages.subscribe(view);
  vi.mocked(parseMessage).mockClear();
  await deliver(raw("view.snapshot", body(7001)));
  unsubscribe();
  expect(parseMessage).toHaveBeenCalledOnce();
  const [first] = receives[0]?.mock.calls[0] ?? [];
  expect(first).toMatchObject({ type: "view.snapshot", payload: { cursor: 7001 } });
  for (const receive of [...receives, view]) {
    expect(receive).toHaveBeenCalledOnce();
    expect(receive.mock.calls[0]?.[0]).toBe(first);
  }
  expect(watchStore.getState().snapshot?.cursor).toBe(7001);
});

it.each([
  ["Briefing", () => raw("view.snapshot", { ...body(7101), briefing: {} })],
  [
    "read",
    () => {
      const good = body(7101);
      return raw("view.snapshot", {
        ...good,
        reads: [{ ...good.reads[0], observedAt: "not-a-date" }],
      });
    },
  ],
  [
    "station",
    () =>
      raw("view.snapshot", {
        ...body(7101),
        stations: [{ service: "legal", stations: [{ id: "upstream", state: "green", text: "" }] }],
      }),
  ],
  ["snapshot at a stale cursor", () => raw("view.snapshot", { ...body(1), briefing: {} })],
  ["cursor", () => raw("view.snapshot", { cursor: -1 })],
  ["sweep status", () => raw("sweep.status", {})],
  ["sweep outcome", () => raw("sweep.progress", { ...midSweep(), outcome: "done" })],
  ["envelope", () => ({ invalid: true })],
])(
  "refuses a malformed %s for every store, says so, and takes the next message",
  async (_, bad) => {
    await deliver(raw("view.snapshot", body(7100)));
    const receives = watchReceives();
    const view = vi.fn();
    const unsubscribe = hostMessages.subscribe(view);
    const states = stores.map((store) => store.getState());
    await deliver(bad());
    unsubscribe();
    expect(shown()).toBe("Invalid host message");
    for (const receive of [...receives, view]) expect(receive).not.toHaveBeenCalled();
    for (const [index, store] of stores.entries()) expect(store.getState()).toBe(states[index]);
    await deliver(raw("view.snapshot", body(7102)));
    expect(watchStore.getState().snapshot?.cursor).toBe(7102);
  },
);

it("carries a message past a store or view that throws, and still shows the watch store's own error", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const receives = watchReceives(() => {
    throw new Error("store broke");
  });
  const broken = vi.fn(() => {
    throw new Error("view broke");
  });
  const view = vi.fn();
  const unsubscribe = [hostMessages.subscribe(broken), hostMessages.subscribe(view)];
  await deliver(raw("host.hello", { pid: 1 }));
  for (const stop of unsubscribe) stop();
  for (const receive of [...receives, broken, view]) expect(receive).toHaveBeenCalledOnce();
  expect(logged).toHaveBeenCalledTimes(4);
  expect(shown()).toBe("store broke");
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

it("lets every store take one shared message without changing it", () => {
  const summary = {
    id: "t1",
    thread: { scope: "partition" },
    status: "Open",
    sequence: 1,
    updatedAt: 1,
    activeAt: 1,
    settledAt: null,
    unread: false,
  };
  changesStore.getState().refresh("t1");
  publicationStore.getState().update("t1");
  const event = { threadId: "t1", sequence: 1, at: 1 };
  const messages = [
    sweepEvent("host.hello", { pid: 9001 }),
    sweepEvent("sweep.status", sweepStatus()),
    sweepEvent("sweep.progress", midSweep()),
    sweepEvent("setup.state", { tools: [], watchReady: true, disabledReason: null }),
    sweepEvent("view.snapshot", body(7200)),
    sweepEvent("threads.result", { threads: [summary] }, "list", "response"),
    sweepEvent("models.result", { models: [{ id: "m", name: "M" }] }, "models", "response"),
    sweepEvent("thread.events", {
      threadId: "t1",
      events: [{ ...event, type: "thread.created", thread: { scope: "partition" } }],
    }),
  ].map(deepFreeze);
  for (const message of messages)
    for (const store of stores)
      expect(() => store.getState().receive(message), message.type).not.toThrow();
  expect(threadStore.getState().events.t1).toHaveLength(1);
});

it("posts a Rollout press to the host, and drops one the contract refuses", () => {
  const raise = (detail: unknown) =>
    window.dispatchEvent(new CustomEvent("spi-code:rollout-command", { detail }));
  const press = { type: "send", target: "a".repeat(40), repo: "Azure/osdu-spi-legal" };
  raise(press);
  raise({ ...press, type: "fly" });
  expect(vi.mocked(window.spi.postMessage).mock.calls).toEqual([
    [expect.objectContaining({ kind: "request", type: "rollout.command", payload: press })],
  ]);
});
