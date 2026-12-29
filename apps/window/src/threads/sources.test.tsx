// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ThreadWireEvent } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { Shell } from "../app/Shell.js";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, installSpi } from "../test-utils/harness.js";
import { clockTime } from "../time.js";
import { threadStore } from "./store.js";
import { surfaceStore } from "./surface-store.js";

const threads = threadStore.getState();
const surfaces = surfaceStore.getState();
let cleanup: () => Promise<void>;
afterEach(async () => {
  await cleanup();
  threadStore.setState(threads, true);
  surfaceStore.setState(surfaces, true);
});

/** The foot of an answer whose turn only asked for rollout_status, and the Sources tab's reads. */
async function answered(result: object) {
  const at = Date.now();
  const event = (sequence: number, rest: object) =>
    ({ threadId: "t1", sequence, at, ...rest }) as ThreadWireEvent;
  const step = { turnId: "u1", callId: "c1" };
  const events = [
    event(1, { type: "thread.created", thread: { scope: "legal" } }),
    event(2, { type: "message.sent", messageId: "m1", message: { prompt: "How far?" } }),
    event(3, { type: "turn.started", turnId: "u1", messageId: "m1" }),
    event(4, {
      ...step,
      type: "tool.started",
      name: "rollout_status",
      kind: "tool",
      arguments: {},
    }),
    event(5, {
      ...step,
      type: "tool.finished",
      outcome: "completed",
      result: JSON.stringify(result),
    }),
    event(6, { type: "assistant.delta", turnId: "u1", text: "Three are done." }),
    event(7, { type: "turn.finished", turnId: "u1", outcome: "completed" }),
  ];
  const body = fixtureLoader(readFixture)("snapshot-1106.json");
  watchStore.setState({ snapshot: { cursor: body.cursor, body }, setup: null });
  const summary = { status: "Open", sequence: 7, updatedAt: at, activeAt: at } as const;
  threadStore.setState({
    threads: [
      {
        id: "t1",
        thread: { scope: "legal", title: "Rollout" },
        ...summary,
        settledAt: null,
        unread: false,
      },
    ],
    events: { t1: events },
  });
  window.location.hash = "#thread/t1";
  const harness = installSpi();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
    harness.restore();
  };
  await act(async () => root.render(<Shell />));
  const line = container.querySelector<HTMLButtonElement>(".thread-sources");
  await act(async () => line?.click());
  return { line, reads: () => container.querySelector<HTMLElement>(".source-reads") };
}

it("dates an answer from the Rollout page alone by that page's read, and opens the page", async () => {
  const readAt = new Date(Date.now() - 3 * 60_000).toISOString();
  const shown = { read: "partly read", readAt, notRead: ["file"], commit: "aaaaaaa" };
  const { line, reads } = await answered(shown);
  expect(line?.textContent?.replace(/\s/gu, " ")).toBe(
    "From the Rollout page 3 min ago · not read: file",
  );
  expect(line?.dataset.stale).toBe("true");
  expect([...(reads()?.querySelectorAll("small") ?? [])].map((word) => word.textContent)).toEqual([
    `GitHub read ${clockTime(readAt, { now: Date.now(), hint: false })}`,
    "Not read: file",
  ]);
  await act(async () => reads()?.querySelector("button")?.click());
  expect(window.location.hash).toBe("#rollout");
});

it("says the Rollout page was not read, and lists no read of it", async () => {
  const { line, reads } = await answered({ read: "not read", reason: "Nothing to show." });
  expect(line?.textContent).toBe("Not read: the Rollout page");
  expect(reads()).toBeNull();
});
