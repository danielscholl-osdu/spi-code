// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useCallback, useSyncExternalStore } from "react";

/** The groups the operator folded, by sidebar row key; a group is open until folded. */
type FoldChoices = Readonly<Record<string, boolean>>;

export const COLLAPSE_STORAGE_KEY = "spi-code.sidebar.collapsed";

const listeners = new Set<() => void>();
let cached: { raw: string | null; choices: FoldChoices } | undefined;

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(COLLAPSE_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function readFoldChoices(): FoldChoices {
  const raw = readRaw();
  if (cached?.raw === raw) return cached.choices;
  const choices: Record<string, boolean> = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (typeof parsed === "object" && parsed !== null) {
      for (const [group, value] of Object.entries(parsed)) {
        if (value === true) choices[group] = true;
      }
    }
  } catch {
    // An unreadable entry is no choice at all.
  }
  cached = { raw, choices };
  return choices;
}

export function setFolded(group: string, folded: boolean) {
  const { [group]: _, ...rest } = readFoldChoices();
  const next: FoldChoices = folded ? { ...rest, [group]: true } : rest;
  try {
    window.localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage refused: the choice holds for this window only.
    cached = { raw: readRaw(), choices: next };
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === COLLAPSE_STORAGE_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useFolds() {
  const choices = useSyncExternalStore(subscribe, readFoldChoices, readFoldChoices);
  const folded = useCallback((group: string) => choices[group] === true, [choices]);
  return { folded, setFolded };
}
