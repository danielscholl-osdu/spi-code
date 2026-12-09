// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useLayoutEffect, useRef } from "react";

/** A tab row pinned to the top of its pane: the pane learns its height as `--tabrow-height`. */
export function useStickyRow<T extends HTMLElement>() {
  const row = useRef<T>(null);
  useLayoutEffect(() => {
    const element = row.current;
    const pane = element?.closest<HTMLElement>(".today");
    if (!element || !pane) return;
    const set = () => pane.style.setProperty("--tabrow-height", `${element.offsetHeight}px`);
    set();
    if (typeof ResizeObserver === "undefined")
      return () => pane.style.removeProperty("--tabrow-height");
    const observer = new ResizeObserver(set);
    observer.observe(element);
    return () => {
      observer.disconnect();
      pane.style.removeProperty("--tabrow-height");
    };
  }, []);
  return row;
}
