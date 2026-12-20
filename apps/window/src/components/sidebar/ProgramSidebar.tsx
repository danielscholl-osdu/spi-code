// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT
//
// Copyright (c) 2026 T3 Tools Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import { ContextMenu } from "@base-ui/react/context-menu";
import {
  type DragEvent,
  Fragment,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useStore } from "zustand";
import { navigate } from "../../app/navigation.js";
import {
  isReachable,
  lastTodayRoute,
  type Route,
  routeLabel,
  useRegistry,
} from "../../app/routes.js";
import { ariaShortcut, isMacPlatform, shortcutLabel } from "../../app/shortcuts.js";
import { READINESS_DOT_LABEL, readinessDot } from "../../settings/readiness.js";
import { observePinFeedback, useJustPinned } from "../../store/pin-feedback.js";
import { movePin, movePinBeside, pin, unpin, usePins } from "../../store/pins.js";
import { selectStrip } from "../../store/strip.js";
import type { createWatchStore } from "../../store/watch.js";
import {
  openRollout,
  pinRollout,
  unpinRollout,
  useRollout,
  useRolloutPinned,
} from "../../threads/rollout.js";
import { canStartIn, PROGRAM } from "../../threads/scopes.js";
import { askIn, newThread } from "../../threads/start.js";
import { NEW_THREAD, type ThreadSummary, threadStore } from "../../threads/store.js";
import { useNow } from "../evidence/useNow.js";
import { Icon, type IconName } from "../icons/Icon.js";
import { Octicon } from "../icons/Octicon.js";
import { PinNotice } from "../pin/PinNotice.js";
import {
  codeLink,
  PROGRAM_REPOSITORIES,
  programRepository,
  repositoryName,
  serviceRepository,
} from "../repository/homes.js";
import { UpdateBand } from "../update/UpdateBand.js";
import { useFolds } from "./collapse.js";
import { openMenuFromKeyboard } from "./menu-key.js";
import { RolloutRow } from "./RolloutRow.js";
import { ServiceMark, type ServiceMarkView, serviceMark } from "./service-mark.js";
import { type ServiceRowKind, serviceEntries } from "./service-rows.js";
import {
  STATUS_DOT_LABEL,
  type StatusDot,
  type StatusMark,
  type StatusRow,
  statusRows,
  syncDeadline,
  todayRow,
} from "./status-marks.js";
import { GroupThreads, OtherThreads, SettledFooter, useSidebarThreads } from "./ThreadRows.js";
import { OTHER_THREADS, threadGroup } from "./thread-groups.js";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "./ui-sidebar.js";
import "../pin/pin-menu.css";
import "./sidebar.css";

/** The route whose sidebar row stays lit. */
function rowFor(route: Route): string {
  return route.kind === "service" ? `service/${route.id}` : route.kind;
}

type Row = {
  /** `today`, `upstream` or `service/<id>`. */
  key: string;
  label: string;
  icon: IconName;
  beforeSweep?: boolean;
  mark?: ServiceMarkView | undefined;
  status?: StatusRow | undefined;
  /** The row is a group: whether its threads are folded, and whether it holds any. */
  fold?: { folded: boolean; holds: boolean; set(folded: boolean): void } | undefined;
  open(): void;
};

type MenuEntry =
  | {
      label: string;
      run(): void;
      disabled?: boolean;
      /** It starts a thread, and draws Copilot's mark. */
      starts?: true;
      /** It moves focus itself, so closing the menu leaves focus where it put it. */
      handsFocus?: true;
      /** It opens a page outside the app. */
      external?: true;
    }
  | "separator";

const MARK_ICONS: Readonly<Record<Exclude<StatusMark["kind"], "count">, IconName>> = {
  alert: "alert",
  check: "check",
  wrench: "wrench",
  refresh: "refresh",
  clock: "clock",
};

function Mark({ row: { mark, sentence } }: { row: StatusRow }) {
  if (!mark) return null;
  return (
    <span
      className="sidebar-mark"
      data-mark={mark.kind}
      data-tone={mark.tone}
      role="img"
      aria-label={sentence}
      title={sentence}
    >
      {mark.kind === "count" ? (
        `${mark.count}${mark.atLeast ? "+" : ""}`
      ) : (
        <Icon name={MARK_ICONS[mark.kind]} size={15} stroke={2} />
      )}
    </span>
  );
}

/** A dot for a list that is out of sight, in the most urgent tone it holds. */
export function StatusDotMark({ dot, className }: { dot: StatusDot; className: string }) {
  return (
    <span className={className} data-tone={dot} role="img" aria-label={STATUS_DOT_LABEL[dot]} />
  );
}

/** Icon, label and the mark drawn on the icon; nothing on the row hides, moves or swaps. */
function RowContent({ row, kind }: { row: Row; kind?: ServiceRowKind }) {
  const dashed = kind !== undefined && kind !== "pinned";
  return (
    <>
      <Icon
        name={row.icon}
        className={dashed ? "sidebar-icon sidebar-icon-dashed" : "sidebar-icon"}
      />
      <span className="sidebar-row-label">{row.label}</span>
      {dashed && <span className="visually-hidden">, not pinned</span>}
      <ServiceMark mark={row.mark} />
      {row.status && <Mark row={row.status} />}
    </>
  );
}

/** → unfolds a group, ← folds it, and Enter opens its page as a click on it would. */
function groupKeys(event: KeyboardEvent<HTMLElement>, row: Row): boolean {
  const { fold } = row;
  if (!fold || event.altKey || event.shiftKey || event.metaKey || event.ctrlKey) return false;
  if (event.key !== "ArrowRight" && event.key !== "ArrowLeft" && event.key !== "Enter")
    return false;
  event.preventDefault();
  fold.set(event.key === "ArrowLeft");
  if (event.key === "Enter") row.open();
  return true;
}

function rowButtonProps(row: Row, ariaCurrent: "page" | undefined) {
  const { fold } = row;
  return {
    isActive: ariaCurrent !== undefined,
    "aria-expanded": fold?.holds ? !fold.folded : undefined,
    "data-sidebar-row": row.key,
    "data-before-sweep": row.beforeSweep ? "" : undefined,
    "data-status": row.status?.status,
    "data-classification": row.status?.classification,
    title: row.status?.sentence,
    "aria-description": row.status?.mark ? undefined : row.status?.sentence,
    "aria-current": ariaCurrent,
    onClick: () => {
      fold?.set(ariaCurrent ? !fold.folded : false);
      row.open();
    },
  };
}

/** A row's right-click menu, which Shift+F10 and the context-menu key also open. */
function RowMenu({
  row,
  menu,
  pinMenu,
  trigger,
  children,
}: {
  row: Row;
  menu: readonly MenuEntry[];
  /** The service a pinned or unpinned row's menu is for. */
  pinMenu?: string;
  trigger: ReactElement;
  children: ReactNode;
}) {
  const handed = useRef(false);
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger render={trigger}>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Positioner>
          <ContextMenu.Popup
            className="pin-menu"
            data-sidebar-menu={row.key}
            data-pin-menu={pinMenu}
            finalFocus={() => {
              const back = !handed.current;
              handed.current = false;
              return back;
            }}
          >
            {menu.map((entry, index) =>
              entry === "separator" ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: a menu's separators stay in place
                <ContextMenu.Separator key={index} className="sidebar-menu-separator" />
              ) : (
                <ContextMenu.Item
                  key={entry.label}
                  className="pin-menu-item"
                  disabled={entry.disabled}
                  onClick={() => {
                    handed.current = entry.handsFocus === true;
                    entry.run();
                  }}
                >
                  {entry.starts && <Octicon name="copilot" size={14} />}
                  {entry.label}
                  {entry.external && (
                    <Icon name="external" size={13} className="sidebar-menu-external" />
                  )}
                </ContextMenu.Item>
              ),
            )}
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

/** Today or Upstream: no grip and no pin, and a menu of New thread and Open. */
function FixedItem({
  row,
  ariaCurrent,
  menu,
  buttonRef,
}: {
  row: Row;
  ariaCurrent: "page" | undefined;
  menu: readonly MenuEntry[];
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <SidebarMenuItem data-fixed={row.key}>
      <RowMenu
        row={row}
        menu={menu}
        trigger={
          <SidebarMenuButton
            ref={buttonRef}
            {...rowButtonProps(row, ariaCurrent)}
            onKeyDown={(event) => openMenuFromKeyboard(event) || groupKeys(event, row)}
          />
        }
      >
        <RowContent row={row} />
      </RowMenu>
    </SidebarMenuItem>
  );
}

const MOVE_KEYS = "Alt+Shift+ArrowUp Alt+Shift+ArrowDown";
const moveKeysSaid = () =>
  isMacPlatform() ? "⌥⇧↑ and ⌥⇧↓ move it." : "Alt+Shift+Up and Alt+Shift+Down move it.";

function ServiceItem({
  id,
  kind,
  row,
  ariaCurrent,
  menu,
  prev,
  next,
  dragging,
  buttonRef,
  onDrag,
  onMove,
}: {
  id: string;
  kind: ServiceRowKind;
  row: Row;
  ariaCurrent: "page" | undefined;
  menu: readonly MenuEntry[];
  prev: string | undefined;
  next: string | undefined;
  dragging: string | null;
  buttonRef: Ref<HTMLButtonElement>;
  onDrag(pin: string | null): void;
  onMove(target: string): void;
}) {
  const justPinned = useJustPinned();
  const [over, setOver] = useState<"before" | "after" | null>(null);
  const pinned = kind === "pinned";
  return (
    <SidebarMenuItem
      className={pinned ? "pin-item" : "service-item"}
      data-pin={pinned ? id : undefined}
      data-service={id}
      data-row-kind={kind}
      data-just-pinned={(pinned && justPinned === id) || undefined}
      data-drop={over ?? undefined}
      draggable={pinned || undefined}
      {...(pinned
        ? {
            onDragStart: (event: DragEvent<HTMLLIElement>) => {
              if (event.dataTransfer) {
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", id);
              }
              onDrag(id);
            },
            onDragEnd: () => onDrag(null),
            onDragOver: (event: DragEvent<HTMLLIElement>) => {
              if (!dragging || dragging === id) return;
              event.preventDefault();
              const box = event.currentTarget.getBoundingClientRect();
              setOver(event.clientY < box.top + box.height / 2 ? "before" : "after");
            },
            onDragLeave: () => setOver(null),
            onDrop: (event: DragEvent<HTMLLIElement>) => {
              event.preventDefault();
              if (dragging && over) movePinBeside(dragging, id, over);
              setOver(null);
              onDrag(null);
            },
          }
        : {})}
    >
      <RowMenu
        row={row}
        menu={menu}
        pinMenu={id}
        trigger={
          <SidebarMenuButton
            ref={buttonRef}
            {...rowButtonProps(row, ariaCurrent)}
            {...(pinned
              ? { "aria-description": moveKeysSaid(), "aria-keyshortcuts": MOVE_KEYS }
              : {})}
            onKeyDown={(event) => {
              if (openMenuFromKeyboard(event) || groupKeys(event, row) || !pinned) return;
              if (!event.altKey || !event.shiftKey || event.metaKey || event.ctrlKey) return;
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
              event.preventDefault();
              const target = event.key === "ArrowUp" ? prev : next;
              if (target) onMove(target);
            }}
          />
        }
      >
        {pinned && (
          <span className="pin-grip" aria-hidden>
            <Icon name="grip" size={12} stroke={2.5} />
          </span>
        )}
        <RowContent row={row} kind={kind} />
      </RowMenu>
    </SidebarMenuItem>
  );
}

/** A Program thread started on Upstream, whose back link returns there. */
function startOnUpstream() {
  const upstream: Route = { kind: "upstream" };
  threadStore
    .getState()
    .startDraft(PROGRAM, null, { label: routeLabel(upstream), route: upstream });
  navigate({ kind: "thread", id: NEW_THREAD });
}

/** The host's last good list, with threads this window knows sooner laid over it by id. */
function useListedThreads(): readonly ThreadSummary[] {
  const threads = useStore(threadStore, (state) => state.threads);
  const listed = useStore(threadStore, (state) => state.listed);
  const deleted = useStore(threadStore, (state) => state.deleted);
  const last = useRef<readonly ThreadSummary[]>([]);
  if (listed) last.current = listed;
  return useMemo(() => {
    if (listed) return threads ?? listed;
    const known = threads ?? [];
    const kept = last.current.filter(
      ({ id }) => !deleted[id] && !known.some((thread) => thread.id === id),
    );
    return kept.length ? [...known, ...kept] : known;
  }, [threads, listed, deleted]);
}

/**
 * The sidebar (PS-08): Find or ask; Today and Upstream, which are never pins; a thin rule; one list
 * of services, the pinned ones in the operator's order and then those a thread holds; and a footer
 * gear that opens Settings, with a dot only when Readiness needs the operator.
 */
export function ProgramSidebar({
  store,
  route,
  onNavigate,
  onFind,
  onSettings,
  sweep,
}: {
  store: ReturnType<typeof createWatchStore>;
  route: Route;
  onNavigate(route: Route): void;
  onFind?(): void;
  /** Opens Settings on Readiness; without it the sidebar has no footer. */
  onSettings?(): void;
  sweep?: ReactNode;
}) {
  const body = useStore(store, (state) => state.snapshot?.body);
  const dot = readinessDot(useStore(store, (state) => state.setup));
  const tree = body?.tree;
  const strip = body ? selectStrip(body) : undefined;
  const now = useNow(30_000, syncDeadline(strip?.nextSync, Date.now()));
  const status = statusRows(body, now);
  const today = todayRow(body);
  const { isMobile, setOpenMobile, visible } = useSidebar();
  const shown = useRef(visible);
  useLayoutEffect(() => {
    shown.current = visible;
  });
  useLayoutEffect(() => observePinFeedback(() => shown.current), []);
  const active = rowFor(route);
  const registry = useRegistry();
  const [dragging, setDragging] = useState<string | null>(null);
  const [moved, setMoved] = useState("");
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const todayButton = useRef<HTMLButtonElement>(null);
  /** The service row to focus after a pin change, else the next row in the order before it, else Today. */
  const [focusAfter, setFocusAfter] = useState<{ id: string; order: readonly string[] } | null>(
    null,
  );
  useEffect(() => {
    if (!focusAfter) return;
    setFocusAfter(null);
    const { id, order } = focusAfter;
    const target = [id, ...order.slice(order.indexOf(id) + 1)]
      .map((key) => rowRefs.current.get(key))
      .find(Boolean);
    (target ?? todayButton.current)?.focus();
  }, [focusAfter]);
  // A row React moves loses focus with it; it gets it back, and nothing else is given focus.
  const focused = useRef<Element | null>(null);
  focused.current = typeof document === "undefined" ? null : document.activeElement;
  useLayoutEffect(() => {
    const before = focused.current;
    if (!(before instanceof HTMLElement) || !before.isConnected) return;
    if (!before.closest("#app-sidebar") || document.activeElement === before) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    before.focus();
  });
  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };
  const go = (target: Route) => () => {
    onNavigate(target);
    closeMobile();
  };
  const start = (begin: () => void) => () => {
    begin();
    closeMobile();
  };
  const ariaCurrent = (row: Row) => (active === row.key ? "page" : undefined);
  const threadsOn = isReachable({ kind: "thread", id: NEW_THREAD }, registry);
  const found = useRollout(body);
  const rolloutPinned = useRolloutPinned(found?.rollout.sha);
  const rolloutActive =
    found?.thread?.status === "Open" ||
    found?.thread?.status === "Working" ||
    found?.thread?.status === "Waiting on you";
  const rollout =
    threadsOn && found && !found.rollout.done && (rolloutPinned || rolloutActive) ? found : null;
  const allThreadRows = useSidebarThreads();
  const threadRows = allThreadRows.filter(
    ({ thread }) => !rollout || thread.rollout !== rollout.rollout.sha,
  );
  const grouped = new Map<string, ThreadSummary[]>();
  for (const thread of threadRows) {
    const group = threadGroup(thread);
    if (group) grouped.set(group, [...(grouped.get(group) ?? []), thread]);
  }
  const { folded, setFolded } = useFolds();
  const foldOf = (key: string): Row["fold"] => ({
    folded: folded(key),
    holds: grouped.has(key),
    set: (value) => setFolded(key, value),
  });
  const current = route.kind === "thread" ? route.id : null;
  const [focusedThread, setFocusedThread] = useState<string | null>(null);
  const kept = new Set([current, focusedThread].filter((id): id is string => id !== null));
  const onThreadFocus = (id: string, focus: boolean) =>
    setFocusedThread((was) => (focus ? id : was === id ? null : was));
  const nest = (key: string) => (
    <GroupThreads
      group={key}
      threads={grouped.get(key) ?? []}
      folded={folded(key)}
      kept={kept}
      current={current}
      onNavigate={(target) => go(target)()}
      onFocusChange={onThreadFocus}
    />
  );
  const upstream: Route = { kind: "upstream" };
  const upstreamRow: Row | undefined = isReachable(upstream, registry)
    ? {
        key: "upstream",
        label: routeLabel(upstream),
        icon: "upstream",
        beforeSweep: !body,
        status: status["place:upstream"],
        fold: foldOf("upstream"),
        open: go(upstream),
      }
    : undefined;
  const todayItem: Row | undefined = isReachable({ kind: "today" }, registry)
    ? {
        key: "today",
        label: "Today",
        icon: "sun",
        status: today,
        fold: foldOf("today"),
        open: () => go(lastTodayRoute())(),
      }
    : undefined;
  const fixedMenu = (row: Row, newLabel: string, begin: () => void): MenuEntry[] => [
    ...(threadsOn
      ? [{ label: newLabel, run: start(begin), handsFocus: true as const, starts: true as const }]
      : []),
    { label: "Open", run: row.open },
  ];
  const link = (label: string, url: string | undefined): MenuEntry[] =>
    url ? [{ label, run: () => void window.spi?.openExternal(url), external: true }] : [];
  const links = (entries: MenuEntry[]): MenuEntry[] =>
    entries.length > 0 ? ["separator", ...entries] : [];
  const programLinks = links(
    PROGRAM_REPOSITORIES.flatMap((name) => {
      const targets = programRepository(body, name);
      return targets ? link(`Open ${repositoryName(targets)} on GitHub`, codeLink(targets)) : [];
    }),
  );

  const pins = usePins();
  const listed = useListedThreads();
  const servicesOn = isReachable({ kind: "service", id: "" }, registry);
  const entries = servicesOn
    ? serviceEntries({
        pins,
        threads: listed,
        tree,
        open: route.kind === "service" ? route.id : undefined,
      })
    : [];
  const order = entries.map(({ id }) => id);
  const pinnedIds = entries.filter(({ kind }) => kind === "pinned").map(({ id }) => id);
  const services = entries.map(({ id, kind }) => {
    const row: Row = {
      key: `service/${id}`,
      label: id,
      icon: "box",
      mark: serviceMark(body, id),
      fold: foldOf(`service/${id}`),
      open: go({ kind: "service", id }),
    };
    const pinned = kind === "pinned";
    const targets = serviceRepository(body, id);
    const menu: MenuEntry[] = [
      ...(threadsOn
        ? [
            {
              label: `New thread in ${row.label}`,
              run: start(() => askIn(id)),
              disabled: !canStartIn(id, tree),
              handsFocus: true as const,
              starts: true as const,
            },
          ]
        : []),
      { label: `Open ${row.label}`, run: row.open },
      "separator",
      {
        label: pinned ? "Unpin" : "Pin",
        handsFocus: true,
        run: () => {
          if (pinned) unpin(id);
          else pin(id);
          setFocusAfter({ id, order });
        },
      },
      ...links([
        ...link("Open on GitHub", targets && codeLink(targets)),
        ...link("Open upstream on GitLab", targets?.upstream?.url),
      ]),
    ];
    const at = pinnedIds.indexOf(id);
    return { id, kind, row, menu, prev: pinnedIds[at - 1], next: pinnedIds[at + 1] };
  });
  const rowKeys = new Set<string>(services.map(({ row }) => row.key));
  if (todayItem) rowKeys.add(todayItem.key);
  if (upstreamRow) rowKeys.add(upstreamRow.key);
  const others = threadRows.filter((thread) => {
    const group = threadGroup(thread);
    return group !== null && (group === OTHER_THREADS || !rowKeys.has(group));
  });

  return (
    <Sidebar id="app-sidebar" aria-label="Sidebar" className="app-sidebar">
      <div className="sidebar-top">
        <span className="sidebar-app-name">SPI Code</span>
        <span className="toggle-room" aria-hidden />
      </div>
      <SidebarHeader>
        <div className="find-or-ask-row">
          <button
            type="button"
            className="find-or-ask"
            aria-haspopup="dialog"
            aria-keyshortcuts={ariaShortcut("k")}
            onClick={() => {
              closeMobile();
              onFind?.();
            }}
          >
            <Icon name="search" size={15} />
            <span className="find-or-ask-label">Find or ask</span>
            <kbd>{shortcutLabel("k")}</kbd>
          </button>
          {threadsOn && (
            <button
              type="button"
              className="sidebar-compose"
              aria-label="New thread"
              aria-haspopup="dialog"
              aria-keyshortcuts={ariaShortcut("n")}
              title={`New thread ${shortcutLabel("n")}`}
              onClick={() => {
                closeMobile();
                newThread();
              }}
            >
              <Octicon name="copilot" size={15} />
            </button>
          )}
        </div>
      </SidebarHeader>
      <SidebarContent>
        <SidebarMenu aria-label="Program" data-group="fixed">
          {todayItem && (
            <>
              <FixedItem
                row={todayItem}
                ariaCurrent={ariaCurrent(todayItem)}
                buttonRef={todayButton}
                menu={[
                  ...fixedMenu(todayItem, "New All services thread", () => askIn(PROGRAM)),
                  ...programLinks,
                ]}
              />
              {nest(todayItem.key)}
            </>
          )}
          {rollout && (
            <RolloutRow
              rollout={rollout.rollout}
              thread={rollout.thread}
              current={route.kind === "thread" && route.id === rollout.thread?.id}
              pinned={rolloutPinned}
              buttonRef={(button) => {
                if (button) rowRefs.current.set("rollout", button);
                else rowRefs.current.delete("rollout");
              }}
              onOpen={() => openRollout(rollout.rollout.sha, closeMobile)}
              onPinChange={(pinned) => {
                if (pinned) pinRollout(rollout.rollout.sha);
                else unpinRollout(rollout.rollout.sha);
                setFocusAfter({
                  id: "rollout",
                  order: ["rollout", ...entries.map(({ id }) => id)],
                });
              }}
            />
          )}
          {upstreamRow && (
            <>
              <FixedItem
                row={upstreamRow}
                ariaCurrent={ariaCurrent(upstreamRow)}
                menu={fixedMenu(upstreamRow, "New thread on Upstream", startOnUpstream)}
              />
              {nest(upstreamRow.key)}
            </>
          )}
        </SidebarMenu>
        <hr className="sidebar-rule" />
        {services.length > 0 && (
          <SidebarGroup data-group="services">
            <SidebarMenu aria-label="Services">
              {services.map(({ id, kind, row, menu, prev, next }) => (
                <Fragment key={id}>
                  <ServiceItem
                    id={id}
                    kind={kind}
                    row={row}
                    ariaCurrent={ariaCurrent(row)}
                    menu={menu}
                    prev={prev}
                    next={next}
                    dragging={dragging}
                    buttonRef={(button) => {
                      if (button) rowRefs.current.set(id, button);
                      else rowRefs.current.delete(id);
                    }}
                    onDrag={setDragging}
                    onMove={(target) => {
                      movePin(id, target);
                      setFocusAfter({ id, order });
                      const to = pinnedIds.indexOf(target);
                      setMoved(`${row.label} moved to ${to + 1} of ${pinnedIds.length}.`);
                    }}
                  />
                  {nest(row.key)}
                </Fragment>
              ))}
            </SidebarMenu>
          </SidebarGroup>
        )}
        <p className="visually-hidden" role="status" data-sidebar-moved>
          {moved}
        </p>
        {threadsOn && (
          <OtherThreads
            threads={others}
            route={route}
            onNavigate={(target) => go(target)()}
            onFocusChange={onThreadFocus}
          />
        )}
      </SidebarContent>
      {threadsOn && (
        <SettledFooter
          threads={allThreadRows}
          route={route}
          onNavigate={(target) => go(target)()}
        />
      )}
      <PinNotice placement="sidebar" />
      <UpdateBand />
      {onSettings && (
        <SidebarFooter>
          <button
            type="button"
            className="sidebar-settings"
            data-sidebar-row="settings"
            aria-label="Settings"
            aria-haspopup="dialog"
            aria-keyshortcuts={ariaShortcut(",")}
            title={`Settings ${shortcutLabel(",")}${dot ? ` · ${READINESS_DOT_LABEL[dot]}` : ""}`}
            onClick={() => {
              closeMobile();
              onSettings();
            }}
          >
            <Icon name="gear" />
            {dot && (
              <span
                className="sidebar-readiness-dot"
                data-readiness={dot}
                role="img"
                aria-label={READINESS_DOT_LABEL[dot]}
              />
            )}
          </button>
          {sweep}
        </SidebarFooter>
      )}
    </Sidebar>
  );
}
