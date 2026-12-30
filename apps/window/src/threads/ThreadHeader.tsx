// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Menu } from "@base-ui/react/menu";
import { useEffect, useRef, useState } from "react";
import { navigate, type Route, routeHash } from "../app/navigation.js";
import {
  altShortcutLabel,
  ariaAltShortcut,
  matchesAltShortcut,
  shiftShortcutLabel,
} from "../app/shortcuts.js";
import { Icon } from "../components/icons/Icon.js";

/** "storage / Fix the arithmetic finding ▾": the scope's page, then the thread's own menu. */
export function ThreadTitle({
  crumb,
  route,
  title,
  menu,
}: {
  crumb: string;
  route: Route;
  title: string;
  /** Absent for a draft, which has nothing to rename or settle. */
  menu?:
    | {
        settled: boolean;
        /** Why the thread can't be settled or reopened now. */
        locked?: string | undefined;
        onRename(title: string): void;
        onSettle(): void;
      }
    | undefined;
}) {
  const [renaming, setRenaming] = useState(false);
  const cancelled = useRef(false);
  return (
    <>
      <a
        className="thread-crumb"
        href={routeHash(route)}
        onClick={(event) => {
          event.preventDefault();
          navigate(route);
        }}
      >
        {crumb}
      </a>
      <span className="thread-crumb-slash" aria-hidden="true">
        /
      </span>
      {renaming && menu ? (
        <input
          className="thread-rename"
          aria-label="Thread title"
          defaultValue={title}
          maxLength={200}
          // biome-ignore lint/a11y/noAutofocus: Rename was just chosen.
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key !== "Enter" && event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            cancelled.current = event.key === "Escape";
            event.currentTarget.blur();
          }}
          onBlur={(event) => {
            const next = event.currentTarget.value.trim();
            if (!cancelled.current && next && next !== title) menu.onRename(next);
            cancelled.current = false;
            setRenaming(false);
          }}
        />
      ) : (
        <h1 data-place className="thread-title">
          {menu ? (
            <Menu.Root>
              <Menu.Trigger
                className="thread-title-button"
                aria-label={`Thread actions for ${title}`}
                title={title}
              >
                <span>{title}</span>
                <Icon name="chevD" size={13} />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner align="start" sideOffset={4} className="thread-title-positioner">
                  <Menu.Popup className="thread-title-menu">
                    <Menu.Item onClick={() => setRenaming(true)}>Rename</Menu.Item>
                    <Menu.Item
                      disabled={menu.locked !== undefined}
                      title={menu.locked}
                      onClick={menu.onSettle}
                    >
                      {menu.settled ? "Reopen" : "Settle"}
                      <span>{shiftShortcutLabel("s")}</span>
                    </Menu.Item>
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          ) : (
            title
          )}
        </h1>
      )}
    </>
  );
}

/** The two header buttons, the card's and the side panel's, with their shortcuts. */
export function ThreadButtons({
  cardOpen,
  dot,
  runs,
  sideOpen,
  sideOpens,
  onCard,
  onSide,
}: {
  cardOpen: boolean;
  dot: boolean;
  /** What runs in the thread while its card is closed: "spi test legal running". */
  runs?: string | undefined;
  sideOpen: boolean;
  /** What the side panel opens to: "open tabs", "agents", "changes" or "sources". */
  sideOpens: string;
  onCard(): void;
  onSide(): void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      const go = matchesAltShortcut(event, "i")
        ? onCard
        : matchesAltShortcut(event, "b")
          ? onSide
          : undefined;
      if (!go) return;
      event.preventDefault();
      go();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCard, onSide]);
  const side = `Side panel: ${sideOpens}`;
  const card = `${cardOpen ? "Hide" : "Show"} thread card${runs && !cardOpen ? ` · ${runs}` : ""}`;
  return (
    <>
      <button
        type="button"
        className="thread-header-button"
        aria-label={card}
        title={`${card} ${altShortcutLabel("i")}`}
        aria-keyshortcuts={ariaAltShortcut("i")}
        aria-pressed={cardOpen}
        aria-expanded={cardOpen}
        aria-controls="thread-card"
        onClick={onCard}
      >
        <Icon name="details" size={17} />
        {(dot || (runs && !cardOpen)) && (
          <span
            className="thread-header-dot"
            data-tone={runs ? "work" : undefined}
            role="img"
            aria-label={runs ? "Something runs" : "Has changes or running agents"}
          />
        )}
      </button>
      <button
        type="button"
        className="thread-header-button"
        aria-label={side}
        title={`${side} ${altShortcutLabel("b")}`}
        aria-keyshortcuts={ariaAltShortcut("b")}
        aria-pressed={sideOpen}
        aria-controls="app-right-panel"
        onClick={onSide}
      >
        <Icon name="panelRight" size={17} />
      </button>
    </>
  );
}
