// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { RolloutNoticeSchema } from "@spi-code/contracts";
import { Notification } from "electron";
import { notificationText } from "./interrupts.js";
import type { WindowDestination } from "./window-navigation.js";

/** One banner per notice the host sends. The host's unread line is the record; a banner is never retried. */
export function createRolloutNotifications({
  inView,
  open,
}: {
  inView(threadId: string): boolean;
  open(destination: WindowDestination): void;
}) {
  const banners = new Set<Notification>();
  const shown = new Set<string>();
  return {
    receive(value: unknown) {
      const parsed = RolloutNoticeSchema.safeParse(value);
      if (!parsed.success) return;
      const { id, threadId, title, body } = parsed.data;
      if (shown.has(id) || inView(threadId) || !Notification.isSupported()) return;
      shown.add(id);
      const notification = new Notification({
        title: notificationText(title, 60),
        body: notificationText(body, 200),
      });
      banners.add(notification);
      notification.on("click", () => {
        banners.delete(notification);
        open({ to: "thread", id: threadId });
      });
      notification.on("close", () => banners.delete(notification));
      notification.on("failed", () => {
        banners.delete(notification);
        console.warn("A rollout notification could not be displayed");
      });
      notification.show();
    },
    dispose() {
      for (const notification of banners) notification.close();
      banners.clear();
    },
  };
}
