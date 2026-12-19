// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Fragment } from "react";
import type { Rollout } from "../../threads/rollout.js";
import type { ThreadSummary } from "../../threads/store.js";
import { useNow } from "../evidence/useNow.js";
import { Icon } from "../icons/Icon.js";
import { EndMark } from "./ThreadRows.js";
import { SidebarMenuButton, SidebarMenuItem } from "./ui-sidebar.js";

/** A rollout not yet done, under Today: how far it has got, and its thread a click away. */
export function RolloutRow({
  rollout,
  thread,
  current,
  onOpen,
}: {
  rollout: Rollout;
  thread: ThreadSummary | undefined;
  current: boolean;
  onOpen(): void;
}) {
  const now = useNow(60_000);
  const busy = thread?.status === "Working" || thread?.status === "Waiting on you";
  return (
    <SidebarMenuItem
      className="sidebar-rollout"
      data-fixed="rollout"
      data-unread={thread?.unread ? "" : undefined}
    >
      <SidebarMenuButton
        className="sidebar-thread"
        data-sidebar-row="rollout"
        data-rollout={rollout.sha}
        isActive={current}
        aria-current={current ? "page" : undefined}
        title={`${rollout.title} · ${rollout.progress}`}
        onClick={onOpen}
      >
        <Icon name="layers" className="sidebar-icon" />
        <span className="sidebar-thread-text">
          <span className="sidebar-row-label">{rollout.title}</span>
          <span className="sidebar-thread-sub">
            {rollout.progress.split(" · ").map((part, at, parts) => (
              <Fragment key={part}>
                <span className="sidebar-rollout-part">{part}</span>
                {at < parts.length - 1 && " · "}
              </Fragment>
            ))}
          </span>
        </span>
        {busy && thread && <EndMark thread={thread} now={now} />}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
