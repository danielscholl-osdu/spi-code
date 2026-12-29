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
  id: "3fa9c21:stop:search",
  title: "Needs you · Rollout 3fa9c21",
  body: "search failed CI on main after its merge. Paused: nothing more is sent.",
};
let viewed = false;
const open = vi.fn();
let notifications: ReturnType<typeof createRolloutNotifications>;
beforeEach(() => {
  native.notifications.length = 0;
  native.supported = true;
  viewed = false;
  open.mockClear();
  notifications = createRolloutNotifications({ inView: () => viewed, open });
});
afterEach(() => notifications.dispose());

it("shows one banner for a notice and opens the Rollout page on a click", () => {
  notifications.receive(notice);
  notifications.receive(notice);
  expect(native.notifications.map(({ options }) => options)).toEqual([
    { title: notice.title, body: notice.body },
  ]);
  expect(native.notifications[0]?.show).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  native.notifications[0]?.emit("click");
  expect(open).toHaveBeenCalledExactlyOnceWith({ to: "rollout" });
});

it("shows nothing while the page is in view, but for a notice the page has no place for", () => {
  viewed = true;
  notifications.receive(notice);
  expect(native.notifications).toHaveLength(0);
  notifications.receive({ ...notice, always: true });
  expect(native.notifications).toHaveLength(1);
});

it("ignores what is not a notice and a computer without notifications", () => {
  for (const value of [
    "rollout-paused-for-quit",
    { type: "rollout-sending", active: true },
    { ...notice, threadId: "thread-1" },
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
