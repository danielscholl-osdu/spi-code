// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { KeyboardEvent } from "react";

/** Shift-F10 and the ContextMenu key open a context menu from the keyboard. */
export function isContextMenuKey(event: Pick<KeyboardEvent, "key" | "shiftKey">) {
  return event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
}
