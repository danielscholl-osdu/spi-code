// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { ContextMenu } from "@base-ui/react/context-menu";
import { Fragment, type Ref, useRef } from "react";
import type { Rollout } from "../../threads/rollout.js";
import type { ThreadSummary } from "../../threads/store.js";
import { useNow } from "../evidence/useNow.js";
import { Icon } from "../icons/Icon.js";
import { openMenuFromKeyboard } from "./menu-key.js";
import { PHASE_TONES } from "./status-marks.js";
import { EndMark } from "./ThreadRows.js";
import { SidebarMenuButton, SidebarMenuItem } from "./ui-sidebar.js";

/** A rollout not yet done, under Today: how far it has got, and its thread a click away. */
export function RolloutRow({
  rollout,
  thread,
  current,
  pinned,
  buttonRef,
  onOpen,
  onPinChange,
}: {
  rollout: Rollout;
  thread: ThreadSummary | undefined;
  current: boolean;
  pinned: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  onOpen(): void;
  onPinChange(pinned: boolean): void;
}) {
  const now = useNow(60_000);
  const busy = thread?.status === "Working" || thread?.status === "Waiting on you";
  const handed = useRef(false);
  return (
    <SidebarMenuItem
      className="sidebar-rollout"
      data-fixed="rollout"
      data-row-kind={pinned ? "pinned" : "unpinned"}
      data-unread={thread?.unread ? "" : undefined}
    >
      <ContextMenu.Root>
        <ContextMenu.Trigger
          render={
            <SidebarMenuButton
              ref={buttonRef}
              className="sidebar-thread"
              data-sidebar-row="rollout"
              data-rollout={rollout.sha}
              isActive={current}
              aria-current={current ? "page" : undefined}
              title={`${rollout.title} · ${rollout.progress}`}
              onClick={onOpen}
              onKeyDown={openMenuFromKeyboard}
            />
          }
        >
          <Icon
            name="layers"
            className={pinned ? "sidebar-icon" : "sidebar-icon sidebar-icon-dashed"}
          />
          <span className="sidebar-thread-text">
            <span className="sidebar-row-label">{rollout.title}</span>
            {!pinned && <span className="visually-hidden">, not pinned</span>}
            <span
              className="sidebar-thread-sub"
              data-tone={rollout.phase && PHASE_TONES[rollout.phase]}
            >
              {rollout.phase && <span className="sidebar-rollout-dot" aria-hidden />}
              {rollout.progress.split(" · ").map((part, at, parts) => (
                <Fragment key={part}>
                  <span className="sidebar-rollout-part">{part}</span>
                  {at < parts.length - 1 && " · "}
                </Fragment>
              ))}
            </span>
          </span>
          {busy && thread && <EndMark thread={thread} now={now} />}
        </ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Positioner>
            <ContextMenu.Popup
              className="pin-menu"
              data-sidebar-menu="rollout"
              data-pin-menu={rollout.sha}
              finalFocus={() => {
                const back = !handed.current;
                handed.current = false;
                return back;
              }}
            >
              <ContextMenu.Item
                className="pin-menu-item"
                onClick={() => {
                  handed.current = false;
                  onOpen();
                }}
              >
                Open
              </ContextMenu.Item>
              <ContextMenu.Separator className="sidebar-menu-separator" />
              <ContextMenu.Item
                className="pin-menu-item"
                onClick={() => {
                  handed.current = true;
                  onPinChange(!pinned);
                }}
              >
                {pinned ? "Unpin" : "Pin"}
              </ContextMenu.Item>
            </ContextMenu.Popup>
          </ContextMenu.Positioner>
        </ContextMenu.Portal>
      </ContextMenu.Root>
    </SidebarMenuItem>
  );
}
