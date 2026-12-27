// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useEffect, useRef } from "react";

/**
 * A row of tabs that scrolls when it overflows: it marks the edge that has more past it, so the
 * row fades there, and keeps the focused tab in view, or the selected one when the selection moves.
 */
export function useTabStrip<T extends HTMLElement>(active: string) {
  const bar = useRef<T>(null);
  const reveal = (selected = false) => {
    const strip = bar.current;
    const tab = (
      (selected ? null : strip?.querySelector(':focus[role="tab"]')) ??
      strip?.querySelector('[aria-selected="true"]')
    )?.getBoundingClientRect();
    if (!strip || !tab) return;
    const { left, right } = strip.getBoundingClientRect();
    strip.scrollLeft += Math.min(0, tab.left - left) + Math.max(0, tab.right - right);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: reveal reads only the strip
  useEffect(() => {
    const strip = bar.current;
    if (!strip || typeof ResizeObserver === "undefined") return;
    const mark = () => {
      const left = strip.scrollWidth - strip.clientWidth - strip.scrollLeft;
      strip.toggleAttribute("data-more-before", strip.scrollLeft > 1);
      strip.toggleAttribute("data-more-after", left > 1);
    };
    const observer = new ResizeObserver((entries) => {
      if (entries.some(({ target }) => target === strip)) reveal();
      mark();
    });
    observer.observe(strip);
    for (const tab of strip.children) observer.observe(tab);
    strip.addEventListener("scroll", mark, { passive: true });
    return () => {
      observer.disconnect();
      strip.removeEventListener("scroll", mark);
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a newly selected tab scrolls into the bar's view
  useEffect(() => reveal(true), [active]);
  return bar;
}
