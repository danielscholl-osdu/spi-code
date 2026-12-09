// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useSyncExternalStore } from "react";
import type { Destination } from "../app/navigation.js";

/**
 * Pins (PS-08): the services the sidebar always keeps, in the operator's order. Today and Upstream
 * sit above them and are never pins. A service pin stays in storage when the snapshot stops naming
 * that service; the sidebar draws only the pins it can open.
 */
export const PINS_STORAGE_KEY = "spi-code.sidebar.pins.v4";
/** Places and services, migrated once into PINS_STORAGE_KEY without the places. */
export const V3_PINS_STORAGE_KEY = "spi-code.sidebar.pins.v3";
/** The list before the fixed block, read only when V3_PINS_STORAGE_KEY is absent. */
export const V2_PINS_STORAGE_KEY = "spi-code.sidebar.pins.v2";
/** Services only, from before V2_PINS_STORAGE_KEY. */
export const LEGACY_PINS_STORAGE_KEY = "spi-code.sidebar.pins";

export const SEED_PINS: readonly string[] = [];

/** A service's id; the retired place and sheet pins (`place:upstream`, `sheet:line`) are not. */
export function isPinnable(id: string) {
  return !id.startsWith("place:") && !id.startsWith("sheet:");
}

/** The pin a destination is kept under: only a service has one. */
export function pinOf(destination: Destination): string | undefined {
  return destination.kind === "service" ? destination.id : undefined;
}

/** `undefined` when storage refuses the read. */
function read(key: string): string | null | undefined {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return undefined;
  }
}

/** A list of non-empty strings, without repeats; anything else is corrupt. */
function parse(raw: string): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((id) => typeof id === "string" && id !== ""))
      return [...new Set<string>(parsed)];
  } catch {}
  return undefined;
}

function servicesOnly(pins: readonly string[]): readonly string[] {
  return pins.every(isPinnable) ? pins : pins.filter(isPinnable);
}

/** What each key held at a read, newest first; `undefined` when storage refused it, `null` when absent. */
type Raw = readonly Read[];
type Read = string | null | undefined;
const KEYS = [
  PINS_STORAGE_KEY,
  V3_PINS_STORAGE_KEY,
  V2_PINS_STORAGE_KEY,
  LEGACY_PINS_STORAGE_KEY,
] as const;

/** The newest key that holds anything decides; a corrupt one gives the seed, never an older key. */
function resolve(raw: Raw): readonly string[] {
  const found = raw.find((value) => typeof value === "string");
  return typeof found === "string" ? servicesOnly(parse(found) ?? SEED_PINS) : SEED_PINS;
}

/** Reads each key until one is present or refused. */
function readRaw(): Raw {
  const raw: Read[] = [];
  for (const key of KEYS) {
    const value = read(key);
    raw.push(value);
    if (value !== null) break;
  }
  return raw;
}

const sameRaw = (a: Raw, b: Raw) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const listeners = new Set<() => void>();
/** The list last read or written, with the storage it came from; a refused write holds it here. */
let cached: { raw: Raw; pins: readonly string[] } | undefined;

/** The window's list once storage refuses a read; nothing is written for the rest of the session. */
let held: readonly string[] | undefined;

/** `false` when storage refused the write. */
function store(pins: readonly string[]): boolean {
  if (held) {
    held = pins;
    return false;
  }
  const value = JSON.stringify(pins);
  try {
    window.localStorage.setItem(PINS_STORAGE_KEY, value);
  } catch {
    cached = { raw: readRaw(), pins };
    return false;
  }
  cached = { raw: [value], pins };
  return true;
}

export function readPins(): readonly string[] {
  if (held) return held;
  const raw = readRaw();
  if (raw.includes(undefined)) {
    held = cached?.pins ?? resolve(raw);
    return held;
  }
  if (cached && sameRaw(cached.raw, raw)) return cached.pins;
  const pins = resolve(raw);
  cached = { raw, pins };
  // Migration: an older key is read once into the new one and left as it was.
  if (raw[0] === null && raw.some((value) => typeof value === "string")) store(pins);
  return pins;
}

function writePins(pins: readonly string[]) {
  store(pins);
  for (const listener of listeners) listener();
}

export function isPinned(id: string, pins: readonly string[] = readPins()) {
  return pins.includes(id);
}

/** Appends a service pin; anything else is refused. */
export function pin(id: string) {
  if (!isPinnable(id)) return;
  const pins = readPins();
  if (pins.includes(id)) return;
  writePins([...pins, id]);
  changed({ kind: "pinned", pin: id, index: pins.length });
}

export function unpin(id: string) {
  if (!isPinnable(id)) return;
  const pins = readPins();
  const index = pins.indexOf(id);
  if (index < 0) return;
  writePins(pins.filter((pinned) => pinned !== id));
  changed({ kind: "unpinned", pin: id, index });
}

/** The window's change, independent of whether storage accepted its write. */
export type PinChange = { kind: "pinned" | "unpinned"; pin: string; index: number };
const changeListeners = new Set<(change: PinChange) => void>();
function changed(change: PinChange) {
  for (const listener of changeListeners) listener(change);
}
export function subscribePinChanges(listener: (change: PinChange) => void) {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

/** Restores a removed pin at its old index, bounded by the current list. */
export function restorePin(id: string, index: number) {
  if (!isPinnable(id) || isPinned(id)) return;
  const pins = [...readPins()];
  pins.splice(Math.max(0, Math.min(index, pins.length)), 0, id);
  writePins(pins);
}

export function togglePin(id: string) {
  if (isPinned(id)) unpin(id);
  else pin(id);
}

/** Moves a pin into the place `target` holds, pushing `target` the way the pin came from. */
export function movePin(id: string, target: string) {
  const pins = [...readPins()];
  const from = pins.indexOf(id);
  const to = pins.indexOf(target);
  if (from < 0 || to < 0 || from === to) return;
  pins.splice(from, 1);
  pins.splice(to, 0, id);
  writePins(pins);
}

/** Moves a pin to sit just before or just after `target`. */
export function movePinBeside(id: string, target: string, side: "before" | "after") {
  const all = readPins();
  if (id === target || !all.includes(id) || !all.includes(target)) return;
  const pins = all.filter((pinned) => pinned !== id);
  const at = pins.indexOf(target);
  pins.splice(side === "before" ? at : at + 1, 0, id);
  if (pins.some((pinned, index) => pinned !== all[index])) writePins(pins);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || (KEYS as readonly string[]).includes(event.key)) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function usePins(): readonly string[] {
  return useSyncExternalStore(subscribe, readPins, readPins);
}
