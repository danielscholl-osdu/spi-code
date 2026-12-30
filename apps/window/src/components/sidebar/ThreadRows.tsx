// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { ContextMenu } from "@base-ui/react/context-menu";
import { changeCounts, runningJobs } from "@spi-code/contracts";
import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { parseRoute, type Route, replaceRoute } from "../../app/navigation.js";
import { shiftShortcutLabel } from "../../app/shortcuts.js";
import { changesStore } from "../../panels/thread/changes-store.js";
import { watchStore } from "../../store/watch.js";
import { jobsStore } from "../../threads/jobs-store.js";
import { requestReads } from "../../threads/request-line.js";
import { type ThreadSummary, threadStore } from "../../threads/store.js";
import { failedChecks, sweptRequest } from "../../threads/usePlaceFacts.js";
import { useNow } from "../evidence/useNow.js";
import { age } from "../evidence/words.js";
import { Icon } from "../icons/Icon.js";
import { DeleteThreadDialog } from "./DeleteThreadDialog.js";
import { openMenuFromKeyboard } from "./menu-key.js";
import { showsFolded, type ThreadGroup, threadEnd, threadSub } from "./thread-groups.js";
import { SidebarGroup, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "./ui-sidebar.js";

function nextThread(threads: readonly ThreadSummary[], settledId: string): string | null {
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
  const end = threadEnd(thread);
  if (!end) return null;
  if (end === "waiting")
    return (
      <span className="sidebar-thread-end" data-end="waiting" title="Needs approval">
        !
      </span>
    );
  if (end === "failed")
    return (
      <span className="sidebar-thread-end" data-end="failed" title="Failed">
        <Icon name="x" size={14} stroke={2} />
      </span>
    );
  if (end === "working")
    return (
      <span className="sidebar-thread-end" data-end="working" title="Working">
        <Icon name="loader" size={13} stroke={2.25} />
      </span>
    );
  if (end === "unread")
    return (
      <span className="sidebar-thread-end" data-end="unread" title="Unread answer">
        <span className="sidebar-thread-dot" />
      </span>
    );
  return (
    <span className="sidebar-thread-end" data-end="age">
      {age(thread.updatedAt, now)}
    </span>
  );
}

export function ThreadRow({
  thread,
  current,
  nested,
  group,
  onNavigate,
  onFocusChange,
}: {
  thread: ThreadSummary;
  current: string | null;
  nested?: boolean;
  /** The group it is in; without one it is a settled thread, which shows only its title. */
  group?: ThreadGroup;
  onNavigate(route: Route): void;
  /** Told when keyboard focus enters the row and when it leaves for anything but the row's own controls or menu. */
  onFocusChange?(id: string, focused: boolean): void;
}) {
  const now = useNow(60_000);
  const [deleting, setDeleting] = useState(false);
  const snapshot = useStore(watchStore, (state) => state.snapshot);
  const files = useStore(changesStore, ({ changes }) => changeCounts(changes[thread.id])?.files);
  const jobs = useStore(jobsStore, ({ lists }) => lists[thread.id]);
  const read = useStore(requestReads, ({ reads }) => reads[thread.id]);
  const { scope, request } = thread.thread;
  const sub =
    group &&
    threadSub(thread, group, {
      files,
      request: sweptRequest(snapshot?.body, scope, request),
      failed: failedChecks(snapshot?.body, scope, request, read),
      jobs: runningJobs(jobs),
    });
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
        {!unreadable && sub && (
          <span
            className="sidebar-thread-sub"
            data-status={thread.status}
            data-tone={sub.tone}
            title={sub.title}
          >
            {sub.words}
            {sub.failed && (
              <>
                {" · "}
                <span data-tone="error">{sub.failed}</span>
              </>
            )}
          </span>
        )}
      </span>
      {group && <EndMark thread={thread} now={now} />}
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
      {!unreadable && (canSettle || thread.status === "Settled") && (
        <button
          type="button"
          className="sidebar-thread-settle"
          data-settled={thread.status === "Settled" || undefined}
          aria-label={`${thread.status === "Settled" ? "Reopen" : "Settle"} ${thread.thread.title ?? "Untitled thread"}`}
          title={thread.status === "Settled" ? "Reopen" : `Settle ${shiftShortcutLabel("s")}`}
          onClick={() =>
            thread.status === "Settled" ? threadStore.getState().unsettle(thread.id) : settle()
          }
        >
          <Icon name={thread.status === "Settled" ? "undo" : "tick"} size={15} />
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
        group={group}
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
            group="other"
            current={current}
            onNavigate={onNavigate}
            onFocusChange={onFocusChange}
          />
        ))}
      </SidebarMenu>
    </SidebarGroup>
  );
}

const UNDO_MS = 8000;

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
  const undo = useStore(threadStore, (state) => state.undo);
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => threadStore.getState().dismissUndo(), UNDO_MS);
    return () => clearTimeout(timer);
  }, [undo]);
  useEffect(() => {
    if (settled.length === 0) setOpen(false);
  }, [settled.length]);
  return (
    <div className="sidebar-settled" data-open={open || undefined}>
      {undo && (
        <p className="sidebar-undo" role="status" title={undo.title}>
          Thread settled
          <button
            type="button"
            onClick={() => threadStore.getState().unsettle(undo.id, { restore: true })}
          >
            Undo
          </button>
        </p>
      )}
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
