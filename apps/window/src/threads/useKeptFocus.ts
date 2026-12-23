// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useLayoutEffect, useRef } from "react";

/**
 * Keeps focus on a row's control when pressing it moves the row to another list. The control carries
 * `data-keeps-focus`; `keep` names it before the change.
 */
export function useKeptFocus<T extends HTMLElement>() {
  const box = useRef<T>(null);
  const kept = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = kept.current;
    kept.current = null;
    if (id === null) return;
    for (const control of box.current?.querySelectorAll<HTMLElement>("[data-keeps-focus]") ?? [])
      if (control.dataset.keepsFocus === id) control.focus({ preventScroll: true });
  });
  return {
    box,
    keep: (id: string) => {
      kept.current = id;
    },
  };
}
