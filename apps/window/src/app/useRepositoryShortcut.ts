// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useEffect } from "react";
import { codeLink, homeRepository } from "../components/repository/homes.js";
import { watchStore } from "../store/watch.js";
import type { Route } from "./navigation.js";
import { isTypingEvent, matchesShiftShortcut } from "./shortcuts.js";

/**
 * ⌘⇧G (Ctrl+Shift+G) opens the Code page of the repository the open page is home to; elsewhere,
 * while typing and while `blocked` by a dialog, it does nothing.
 */
export function useRepositoryShortcut(route: Route, blocked: boolean, store = watchStore) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !matchesShiftShortcut(event, "g")) return;
      if (blocked || isTypingEvent(event)) return;
      const targets = homeRepository(store.getState().snapshot?.body, route);
      const url = targets && codeLink(targets);
      if (!url) return;
      event.preventDefault();
      if (!event.repeat) void window.spi?.openExternal(url);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [route, blocked, store]);
}
