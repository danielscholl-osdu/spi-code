// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { ContextMenu } from "@base-ui/react/context-menu";
import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { parseRoute, type Route, replaceRoute } from "../../app/navigation.js";
import { shiftShortcutLabel } from "../../app/shortcuts.js";
import { watchStore } from "../../store/watch.js";
import { requestState } from "../../threads/request-ownership.js";
import { scopeLabel } from "../../threads/scopes.js";
import { type ThreadSummary, threadStore } from "../../threads/store.js";
import { useNow } from "../evidence/useNow.js";
import { Icon } from "../icons/Icon.js";
import { DeleteThreadDialog } from "./DeleteThreadDialog.js";
import { openMenuFromKeyboard } from "./menu-key.js";
import { showsFolded, type ThreadGroup, threadSub } from "./thread-groups.js";
import { SidebarGroup, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "./ui-sidebar.js";

export function age(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 7 ? `${days}d` : `${Math.floor(days / 7)}w`;
}

export function nextThread(threads: readonly ThreadSummary[], settledId: string): string | null {
  return (
    threads.find(
      (thread) =>
        thread.id !== settledId && thread.status !== "Settled" && thread.status !== "Can't be read",
    )?.id ?? null
  );
}

export function routeAfterSettle(
  threads: readonly ThreadSummary[],
  settledId: string,
): Route | null {
  const current = parseRoute(window.location.hash);
  if (current?.kind !== "thread" || current.id !== settledId) return null;
  const next = nextThread(threads, settledId);
  return next ? { kind: "thread", id: next } : { kind: "today" };
}

export function useSidebarThreads(): ThreadSummary[] {
  const threads = useStore(threadStore, (state) => state.threads) ?? [];
  return [...threads].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function EndMark({ thread, now }: { thread: ThreadSummary; now: number }) {
  if (thread.status === "Can't be read") return null;
  if (thread.status === "Working")
    return (
      <span className="sidebar-thread-end" data-end="working" title="Working">
        <Icon name="loader" size={13} stroke={2.25} />
      </span>
    );
  if (thread.status === "Waiting on you")
    return (
      <span className="sidebar-thread-end" data-end="waiting" title="Waiting">
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24">
          <path d="M6 2h12M6 22h12M7 2v4l5 6-5 6v4M17 2v4l-5 6 5 6v4" />
        </svg>
      </span>
    );
  if (thread.status === "Settled" || thread.lastOutcome === undefined)
    return (
      <span className="sidebar-thread-end" data-end="age">
        {age(thread.updatedAt, now)}
      </span>
    );
  if (thread.lastOutcome === "completed")
    return (
      <span className="sidebar-thread-end" data-end="done" title="Done">
        <Icon name="check" size={14} stroke={2} />
      </span>
    );
  if (thread.lastOutcome === "stopped" || thread.lastOutcome === "cancelled")
    return (
      <span className="sidebar-thread-end" data-end="stopped" title="Stopped">
        <Icon name="square" size={14} stroke={2} filled />
      </span>
    );
  return (
    <span className="sidebar-thread-end" data-end="failed" title="Failed">
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24">
        <path d="M6 6l12 12M18 6 6 18" />
      </svg>
    </span>
  );
}

export function ThreadRow({
  thread,
  current,
  nested,
  sub,
  onNavigate,
  onFocusChange,
}: {
  thread: ThreadSummary;
  current: string | null;
  nested?: boolean;
  /** The sub-line; without it, the thread's scope. */
  sub?: string;
  onNavigate(route: Route): void;
  /** Told when keyboard focus enters the row and when it leaves for anything but the row's own controls or menu. */
  onFocusChange?(id: string, focused: boolean): void;
}) {
  const now = useNow(60_000);
  const [deleting, setDeleting] = useState(false);
  const snapshot = useStore(watchStore, (state) => state.snapshot);
  const request = thread.thread.request;
  const state = useStore(threadStore, ({ threads }) =>
    requestState(threads, thread, snapshot?.body),
  );
  const settle = () =>
    threadStore.getState().settle(thread, (threads) => {
      const next = routeAfterSettle(threads, thread.id);
      if (next) onNavigate(next);
    });
  const remove = () =>
    threadStore.getState().remove(thread, (threads) => {
      const next = routeAfterSettle(threads, thread.id);
      if (next) replaceRoute(next);
    });
  const unreadable = thread.status === "Can't be read";
  const open = () => {
    if (!unreadable) onNavigate({ kind: "thread", id: thread.id });
  };
  const canSettle = thread.status === "Open";
  const content = (
    <>
      <span className="sidebar-thread-text">
        <span className="sidebar-row-label">
          {unreadable ? "Can't be read" : (thread.thread.title ?? "Untitled thread")}
        </span>
        {!unreadable && (
          <span className="sidebar-thread-sub">{sub ?? scopeLabel(thread.thread.scope)}</span>
        )}
      </span>
      <EndMark thread={thread} now={now} />
    </>
  );
  return (
    <SidebarMenuItem
      className="thread-item"
      data-nested={nested || undefined}
      data-state={thread.status}
      data-unread={thread.unread && !unreadable ? "" : undefined}
      title={unreadable ? thread.id : undefined}
      onFocus={() => onFocusChange?.(thread.id, true)}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        if (next instanceof Element && next.closest("[data-thread-menu]")) return;
        onFocusChange?.(thread.id, false);
      }}
    >
      {unreadable ? (
        <ContextMenu.Root>
          <ContextMenu.Trigger
            render={
              <SidebarMenuButton
                className="sidebar-thread"
                data-status={thread.status}
                aria-disabled
                onKeyDown={openMenuFromKeyboard}
              />
            }
          >
            {content}
          </ContextMenu.Trigger>
          <ContextMenu.Portal>
            <ContextMenu.Positioner>
              <ContextMenu.Popup className="pin-menu" data-thread-menu={thread.id}>
                <ContextMenu.Item
                  className="pin-menu-item"
                  data-danger
                  onClick={() => setDeleting(true)}
                >
                  Delete
                </ContextMenu.Item>
              </ContextMenu.Popup>
            </ContextMenu.Positioner>
          </ContextMenu.Portal>
        </ContextMenu.Root>
      ) : (
        <ContextMenu.Root>
          <ContextMenu.Trigger
            render={
              <SidebarMenuButton
                className="sidebar-thread"
                isActive={thread.id === current}
                aria-current={thread.id === current ? "page" : undefined}
                data-thread-row={thread.id}
                data-status={thread.status}
                onClick={open}
                onKeyDown={openMenuFromKeyboard}
              />
            }
          >
            {content}
          </ContextMenu.Trigger>
          <ContextMenu.Portal>
            <ContextMenu.Positioner>
              <ContextMenu.Popup className="pin-menu" data-thread-menu={thread.id}>
                <ContextMenu.Item className="pin-menu-item" onClick={open}>
                  Open
                </ContextMenu.Item>
                {(canSettle || thread.status === "Settled") && (
                  <>
                    <ContextMenu.Separator className="sidebar-menu-separator" />
                    {thread.status === "Settled" ? (
                      <>
                        <ContextMenu.Item
                          className="pin-menu-item"
                          onClick={() => threadStore.getState().unsettle(thread.id)}
                        >
                          Reopen
                        </ContextMenu.Item>
                        <ContextMenu.Item
                          className="pin-menu-item"
                          data-danger
                          onClick={() => setDeleting(true)}
                        >
                          Delete
                        </ContextMenu.Item>
                      </>
                    ) : (
                      <ContextMenu.Item className="pin-menu-item" onClick={settle}>
                        Settle
                      </ContextMenu.Item>
                    )}
                  </>
                )}
              </ContextMenu.Popup>
            </ContextMenu.Positioner>
          </ContextMenu.Portal>
        </ContextMenu.Root>
      )}
      {request && !unreadable && (
        <a
          className="sidebar-thread-request"
          data-state={state}
          href={request.url}
          title={request.url}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void window.spi?.openExternal(request.url);
          }}
        >
          {request.forge === "github" ? "PR" : "MR"} {request.forge === "github" ? "#" : "!"}
          {request.requestNumber}
          {state && ` · ${state}`}
          <span aria-hidden="true">↗</span>
        </a>
      )}
      {!unreadable && (canSettle || thread.status === "Settled") && (
        <button
          type="button"
          className="sidebar-thread-settle"
          data-settled={thread.status === "Settled" || undefined}
          aria-label={thread.status === "Settled" ? "Reopen" : "Settle"}
          title={`${thread.status === "Settled" ? "Reopen" : "Settle"} ${shiftShortcutLabel("s")}`}
          onClick={() =>
            thread.status === "Settled" ? threadStore.getState().unsettle(thread.id) : settle()
          }
        >
          <Icon name={thread.status === "Settled" ? "refresh" : "check"} size={14} stroke={2} />
        </button>
      )}
      {(thread.status === "Settled" || unreadable) && (
        <DeleteThreadDialog
          thread={thread}
          open={deleting}
          onOpenChange={setDeleting}
          onDelete={remove}
        />
      )}
    </SidebarMenuItem>
  );
}

/** A group's threads under its row; folded, only those that need the operator or are kept. */
export function GroupThreads({
  group,
  threads,
  folded,
  kept,
  current,
  onNavigate,
  onFocusChange,
}: {
  group: ThreadGroup;
  threads: readonly ThreadSummary[];
  folded: boolean;
  /** The thread open in the centre and the one keyboard focus is on. */
  kept: ReadonlySet<string>;
  current: string | null;
  onNavigate(route: Route): void;
  onFocusChange(id: string, focused: boolean): void;
}) {
  return threads
    .filter((thread) => !folded || showsFolded(thread, kept))
    .map((thread) => (
      <ThreadRow
        key={thread.id}
        thread={thread}
        nested
        sub={threadSub(thread, group)}
        current={current}
        onNavigate={onNavigate}
        onFocusChange={onFocusChange}
      />
    ));
}

/** Threads whose scope is not known, and any whose group has no row; shown only while it holds one. */
export function OtherThreads({
  threads,
  route,
  onNavigate,
  onFocusChange,
}: {
  threads: readonly ThreadSummary[];
  route: Route;
  onNavigate(route: Route): void;
  onFocusChange(id: string, focused: boolean): void;
}) {
  const current = route.kind === "thread" ? route.id : null;
  if (threads.length === 0) return null;
  return (
    <SidebarGroup data-group="threads">
      <p className="section-header">Other threads</p>
      <SidebarMenu aria-label="Other threads">
        {threads.map((thread) => (
          <ThreadRow
            key={thread.id}
            thread={thread}
            sub={threadSub(thread, "other")}
            current={current}
            onNavigate={onNavigate}
            onFocusChange={onFocusChange}
          />
        ))}
      </SidebarMenu>
    </SidebarGroup>
  );
}

export function SettledFooter({
  threads,
  route,
  onNavigate,
}: {
  threads: readonly ThreadSummary[];
  route: Route;
  onNavigate(route: Route): void;
}) {
  const [open, setOpen] = useState(false);
  const current = route.kind === "thread" ? route.id : null;
  const settled = threads.filter((thread) => thread.status === "Settled");
  useEffect(() => {
    if (settled.length === 0) setOpen(false);
  }, [settled.length]);
  return (
    <div className="sidebar-settled" data-open={open || undefined}>
      <div className="sidebar-settled-row">
        <button
          type="button"
          className="sidebar-settled-toggle"
          aria-expanded={open}
          disabled={settled.length === 0}
          onClick={() => setOpen((value) => !value)}
        >
          Settled <span className="sidebar-thread-count">{settled.length}</span>
          <Icon name="chevR" size={13} stroke={2} className="sidebar-settled-chevron" />
        </button>
      </div>
      {open && (
        <SidebarMenu aria-label="Settled threads" className="sidebar-settled-list">
          {settled.map((thread) => (
            <ThreadRow key={thread.id} thread={thread} current={current} onNavigate={onNavigate} />
          ))}
        </SidebarMenu>
      )}
    </div>
  );
}
