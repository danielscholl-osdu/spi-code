// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useSyncExternalStore } from "react";

export const AUTO = "auto";
export const MODELS_STORAGE_KEY = "spi-code.models";

/** What the operator set in Settings › Models and the picker, by model id. */
export interface ModelPrefs {
  /** In the order they were starred, which is the picker's order. */
  readonly starred: readonly string[];
  /** A model not named here is shown, so a new one shows until it is hidden. */
  readonly hidden: readonly string[];
  /** The model a new thread starts on. */
  readonly start: string;
}

const NONE: ModelPrefs = { starred: [], hidden: [], start: AUTO };

const ids = (value: unknown): string[] =>
  Array.isArray(value)
    ? [...new Set(value.filter((id): id is string => typeof id === "string" && id !== ""))]
    : [];

function parse(raw: string | null): ModelPrefs {
  if (raw === null) return NONE;
  try {
    const saved: unknown = JSON.parse(raw);
    if (typeof saved !== "object" || saved === null) return NONE;
    const { starred, hidden, start } = saved as Record<string, unknown>;
    const off = ids(hidden);
    return {
      starred: ids(starred).filter((id) => !off.includes(id)),
      hidden: off,
      start: typeof start === "string" && start && !off.includes(start) ? start : AUTO,
    };
  } catch {
    return NONE;
  }
}

const listeners = new Set<() => void>();
let cached: { raw: string | null; prefs: ModelPrefs } | undefined;
/** The window's choices once storage refuses a read or a write; they last the session. */
let held: ModelPrefs | undefined;

export function readModelPrefs(): ModelPrefs {
  if (held) return held;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(MODELS_STORAGE_KEY);
  } catch {
    held = cached?.prefs ?? NONE;
    return held;
  }
  if (!cached || cached.raw !== raw) cached = { raw, prefs: parse(raw) };
  return cached.prefs;
}

function write(prefs: ModelPrefs) {
  if (held) held = prefs;
  else
    try {
      window.localStorage.setItem(MODELS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      held = prefs;
    }
  for (const listener of listeners) listener();
}

const without = (list: readonly string[], id: string) => list.filter((other) => other !== id);

/** Stars a model, or takes its star off. A star shows a hidden model again. */
export function toggleStar(id: string) {
  const prefs = readModelPrefs();
  write(
    prefs.starred.includes(id)
      ? { ...prefs, starred: without(prefs.starred, id) }
      : { ...prefs, starred: [...prefs.starred, id], hidden: without(prefs.hidden, id) },
  );
}

/**
 * Shows or hides a model. Hiding one takes its star, and new threads that started on it start on
 * Auto; it returns where the star stood, or -1. Showing one with `starAt` puts that star back there.
 */
export function showModel(id: string, shown: boolean, starAt = -1): number {
  const prefs = readModelPrefs();
  if (shown) {
    const starred = starAt >= 0 ? without(prefs.starred, id) : [...prefs.starred];
    if (starAt >= 0) starred.splice(Math.min(starAt, starred.length), 0, id);
    write({ ...prefs, starred, hidden: without(prefs.hidden, id) });
    return -1;
  }
  write({
    starred: without(prefs.starred, id),
    hidden: [...without(prefs.hidden, id), id],
    start: prefs.start === id ? AUTO : prefs.start,
  });
  return prefs.starred.indexOf(id);
}

export function startOn(id: string) {
  write({ ...readModelPrefs(), start: id });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useModelPrefs(): ModelPrefs {
  return useSyncExternalStore(subscribe, readModelPrefs, readModelPrefs);
}
