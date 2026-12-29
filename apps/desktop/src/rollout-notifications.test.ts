// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  supported: true,
  notifications: [] as (EventEmitter & {
    options: { title: string; body: string };
    show: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  })[],
}));
vi.mock("electron", () => ({
  Notification: class extends EventEmitter {
    static isSupported = () => native.supported;
    show = vi.fn();
    close = vi.fn(() => this.emit("close"));
    constructor(public options: { title: string; body: string }) {
      super();
      native.notifications.push(this);
    }
  },
}));

import { createRolloutNotifications } from "./rollout-notifications.js";

const notice = {
  type: "rollout-notice",
  id: "phase-1:stop:search",
  threadId: "thread-1",
  title: "Needs you · Rollout 3fa9c21",
  body: "search failed CI on main after its merge. Paused: nothing more is sent.",
};
let viewed: string | undefined;
const open = vi.fn();
let notifications: ReturnType<typeof createRolloutNotifications>;
beforeEach(() => {
  native.notifications.length = 0;
  native.supported = true;
  viewed = undefined;
  open.mockClear();
  notifications = createRolloutNotifications({ inView: (id) => id === viewed, open });
});
afterEach(() => notifications.dispose());

it("shows one banner for a notice and opens its thread on a click", () => {
  notifications.receive(notice);
  notifications.receive(notice);
  expect(native.notifications.map(({ options }) => options)).toEqual([
    { title: notice.title, body: notice.body },
  ]);
  expect(native.notifications[0]?.show).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  native.notifications[0]?.emit("click");
  expect(open).toHaveBeenCalledExactlyOnceWith({ to: "thread", id: "thread-1" });
});

it("opens the Rollout page from a notice with no thread", () => {
  viewed = "thread-1";
  const { threadId: _, ...page } = notice;
  notifications.receive(page);
  native.notifications[0]?.emit("click");
  expect(open).toHaveBeenCalledExactlyOnceWith({ to: "rollout" });
});

it("shows nothing while the thread is in view, and another thread's notice still shows", () => {
  viewed = "thread-1";
  notifications.receive(notice);
  expect(native.notifications).toHaveLength(0);
  notifications.receive({ ...notice, id: "phase-2:done", threadId: "thread-2" });
  expect(native.notifications).toHaveLength(1);
});

it("ignores what is not a notice and a computer without notifications", () => {
  for (const value of [
    "rollout-paused-for-quit",
    { type: "rollout-sending", active: true },
    { ...notice, threadId: "../today" },
    { ...notice, title: "" },
    { ...notice, url: "https://example.com" },
    undefined,
  ])
    notifications.receive(value);
  native.supported = false;
  notifications.receive(notice);
  expect(native.notifications).toHaveLength(0);
});

it("keeps a banner's text on one bounded line and closes it with the app", () => {
  notifications.receive({ ...notice, body: `search\n${"long ".repeat(100)}` });
  const banner = native.notifications[0];
  expect(banner?.options.body).not.toContain("\n");
  expect(banner?.options.body.length).toBeLessThanOrEqual(200);
  notifications.dispose();
  expect(banner?.close).toHaveBeenCalledOnce();
});

it("shows a notice the page has no place for even with the page in front", () => {
  const always = createRolloutNotifications({ inView: () => true, open });
  const { threadId: _, ...page } = notice;
  always.receive(page);
  expect(native.notifications).toHaveLength(0);
  always.receive({ ...page, always: true });
  expect(native.notifications).toHaveLength(1);
  always.dispose();
});
