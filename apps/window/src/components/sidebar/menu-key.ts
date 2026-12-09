// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { KeyboardEvent } from "react";
import { isContextMenuKey } from "../pin/PinMenu.js";

/** Opens a row's right-click menu from Shift+F10 or the context-menu key. */
export function openMenuFromKeyboard(event: KeyboardEvent<HTMLElement>): boolean {
  if (!isContextMenuKey(event)) return false;
  event.preventDefault();
  const box = event.currentTarget.getBoundingClientRect();
  event.currentTarget.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: box.left,
      clientY: box.bottom,
    }),
  );
  return true;
}
