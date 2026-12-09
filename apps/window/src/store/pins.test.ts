// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  LEGACY_PINS_STORAGE_KEY,
  movePin,
  movePinBeside,
  PINS_STORAGE_KEY,
  pin,
  pinOf,
  readPins,
  SEED_PINS,
  unpin,
  V2_PINS_STORAGE_KEY,
  V3_PINS_STORAGE_KEY,
} from "./pins.js";

const LINE_PIN = "sheet:line";
const PLACES = [
  "place:upstream",
  "place:releases",
  "place:security",
  "place:environment",
  "place:engineering-system",
];

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function restart() {
  vi.resetModules();
  return (await import("./pins.js")).readPins();
}

/** Stands in for storage, recording each write; `refuse` makes writes throw, `refuseRead` reads of a key. */
function watchWrites() {
  const real = localStorage;
  const writes: [string, string][] = [];
  const control = { writes, refuse: false, refuseRead: undefined as string | undefined };
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => {
      if (key === control.refuseRead) throw new Error("denied");
      return real.getItem(key);
    },
    setItem: (key: string, value: string) => {
      if (control.refuse) throw new Error("quota");
      writes.push([key, value]);
      real.setItem(key, value);
    },
  });
  return control;
}

const stored = (key = PINS_STORAGE_KEY) => JSON.parse(localStorage.getItem(key) ?? "null");

it("starts empty when nothing is stored, and writes nothing", async () => {
  expect(SEED_PINS).toEqual([]);
  expect(readPins()).toEqual([]);
  expect(await restart()).toEqual([]);
  expect(localStorage.length).toBe(0);
});

it("migrates a v3 list of places and services to the services alone, in order", async () => {
  const v3 = JSON.stringify([
    "place:upstream",
    "schema",
    "place:releases",
    "place:security",
    "place:environment",
    "legal",
    "place:engineering-system",
  ]);
  localStorage.setItem(V3_PINS_STORAGE_KEY, v3);
  localStorage.setItem(V2_PINS_STORAGE_KEY, JSON.stringify(["file"]));
  expect(readPins()).toEqual(["schema", "legal"]);
  expect(stored()).toEqual(["schema", "legal"]);
  expect(localStorage.getItem(V3_PINS_STORAGE_KEY)).toBe(v3);
  expect(await restart()).toEqual(["schema", "legal"]);
});

it("changes nothing when the migration runs again", async () => {
  localStorage.setItem(V3_PINS_STORAGE_KEY, JSON.stringify([...PLACES, "schema", "legal"]));
  readPins();
  const once = localStorage.getItem(PINS_STORAGE_KEY);
  const storage = watchWrites();
  expect(await restart()).toEqual(["schema", "legal"]);
  vi.resetModules();
  expect((await import("./pins.js")).readPins()).toEqual(["schema", "legal"]);
  expect(storage.writes).toEqual([]);
  expect(localStorage.getItem(PINS_STORAGE_KEY)).toBe(once);
});

it("reads a readable v4 list over the older keys, dropping any place or Line pin in it", async () => {
  localStorage.setItem(PINS_STORAGE_KEY, JSON.stringify(["legal", LINE_PIN, "place:releases"]));
  localStorage.setItem(V3_PINS_STORAGE_KEY, JSON.stringify(["schema"]));
  localStorage.setItem(LEGACY_PINS_STORAGE_KEY, JSON.stringify(["file"]));
  expect(readPins()).toEqual(["legal"]);
  expect(await restart()).toEqual(["legal"]);
});

it.each([
  ["not JSON", "[legal"],
  ["null", "null"],
  ["not a list", '"legal"'],
  ["a list with a non-name", '["legal", 3]'],
  ["a list with an empty name", '["legal", ""]'],
])("gives the empty seed, never an older key, from a damaged store: %s", async (_, raw) => {
  for (const key of [PINS_STORAGE_KEY, V3_PINS_STORAGE_KEY]) {
    localStorage.clear();
    localStorage.setItem(key, raw);
    localStorage.setItem(V2_PINS_STORAGE_KEY, JSON.stringify(["schema"]));
    expect(await restart()).toEqual([]);
  }
});

it("migrates v2 to its services, in order", async () => {
  const v2 = JSON.stringify([
    "place:security",
    LINE_PIN,
    "legal",
    "place:environment",
    "schema",
    "place:engineering-system",
  ]);
  localStorage.setItem(V2_PINS_STORAGE_KEY, v2);
  localStorage.setItem(LEGACY_PINS_STORAGE_KEY, JSON.stringify(["file"]));
  expect(readPins()).toEqual(["legal", "schema"]);
  expect(stored()).toEqual(["legal", "schema"]);
  expect(localStorage.getItem(V2_PINS_STORAGE_KEY)).toBe(v2);
  expect(await restart()).toEqual(["legal", "schema"]);
});

it("migrates the legacy services, once", async () => {
  localStorage.setItem(LEGACY_PINS_STORAGE_KEY, JSON.stringify(["legal", "schema", "legal"]));
  expect(readPins()).toEqual(["legal", "schema"]);
  pin("file");
  localStorage.setItem(LEGACY_PINS_STORAGE_KEY, JSON.stringify(["storage"]));
  expect(await restart()).toEqual(["legal", "schema", "file"]);
});

it.each([
  [V2_PINS_STORAGE_KEY, "not JSON", "{"],
  [V2_PINS_STORAGE_KEY, "not a list", '{"legal":true}'],
  [V2_PINS_STORAGE_KEY, "a list with an empty name", '["legal", ""]'],
  [LEGACY_PINS_STORAGE_KEY, "not JSON", "{"],
  [LEGACY_PINS_STORAGE_KEY, "a list with a non-name", '["legal", 3]'],
])("gives the empty seed from a corrupt %s entry: %s", (key, _, raw) => {
  localStorage.setItem(key, raw);
  expect(readPins()).toEqual([]);
});

it("writes v4 once on migration and leaves the older keys as they were", async () => {
  const v3 = JSON.stringify(["place:upstream", "legal", LINE_PIN]);
  const legacy = JSON.stringify(["schema"]);
  localStorage.setItem(V3_PINS_STORAGE_KEY, v3);
  localStorage.setItem(LEGACY_PINS_STORAGE_KEY, legacy);
  const storage = watchWrites();
  readPins();
  readPins();
  expect(await restart()).toEqual(["legal"]);
  expect(storage.writes).toEqual([[PINS_STORAGE_KEY, '["legal"]']]);
  expect(localStorage.getItem(V3_PINS_STORAGE_KEY)).toBe(v3);
  expect(localStorage.getItem(LEGACY_PINS_STORAGE_KEY)).toBe(legacy);
});

it.each([PINS_STORAGE_KEY, V3_PINS_STORAGE_KEY, V2_PINS_STORAGE_KEY, LEGACY_PINS_STORAGE_KEY])(
  "gives the empty seed when storage refuses the read of %s, and holds writes in the window though it would take them",
  async (key) => {
    const storage = watchWrites();
    storage.refuseRead = key;
    vi.resetModules();
    const pins = await import("./pins.js");
    expect(pins.readPins()).toEqual([]);
    pins.pin("schema");
    pins.pin("legal");
    pins.movePin("legal", "schema");
    expect(pins.readPins()).toEqual(["legal", "schema"]);
    expect(storage.writes).toEqual([]);
    storage.refuseRead = undefined;
    expect(pins.readPins()).toEqual(["legal", "schema"]);
    expect(await restart()).toEqual([]);
  },
);

it("holds a change in the window when storage refuses its write, and reads the stored list on the next launch", async () => {
  localStorage.setItem(PINS_STORAGE_KEY, JSON.stringify(["legal"]));
  const storage = watchWrites();
  storage.refuse = true;
  pin("schema");
  unpin("legal");
  expect(readPins()).toEqual(["schema"]);
  expect(stored()).toEqual(["legal"]);
  storage.refuse = false;
  expect(await restart()).toEqual(["legal"]);
});

it("holds the migrated list when storage refuses its write, and migrates again on the next launch", async () => {
  localStorage.setItem(V3_PINS_STORAGE_KEY, JSON.stringify(["place:upstream", "legal"]));
  const storage = watchWrites();
  storage.refuse = true;
  expect(readPins()).toEqual(["legal"]);
  pin("schema");
  expect(readPins()).toEqual(["legal", "schema"]);
  expect(localStorage.getItem(PINS_STORAGE_KEY)).toBeNull();
  storage.refuse = false;
  expect(await restart()).toEqual(["legal"]);
  expect(stored()).toEqual(["legal"]);
});

it("refuses to pin, unpin or restore a place or Line, and writes nothing", async () => {
  const storage = watchWrites();
  const tryPlaces = async () => {
    const pins = await import("./pins.js");
    for (const id of [LINE_PIN, ...PLACES]) {
      pins.pin(id);
      pins.unpin(id);
      pins.restorePin(id, 0);
    }
  };
  await tryPlaces();
  expect(readPins()).toEqual([]);
  expect(storage.writes).toEqual([]);
  localStorage.setItem(PINS_STORAGE_KEY, JSON.stringify(["legal"]));
  storage.writes.length = 0;
  await tryPlaces();
  expect(readPins()).toEqual(["legal"]);
  expect(storage.writes).toEqual([]);
  expect(await restart()).toEqual(["legal"]);
});

it("adds a pin once when it is pinned again", () => {
  pin("legal");
  pin("legal");
  expect(stored()).toEqual(["legal"]);
});

it("persists an unpin, a pin again and moves across a restart", async () => {
  for (const id of ["schema", "legal", "file"]) pin(id);
  unpin("legal");
  movePin("file", "schema");
  pin("legal");
  movePinBeside("legal", "file", "after");
  expect(await restart()).toEqual(["file", "legal", "schema"]);
  const pins = await import("./pins.js");
  pins.movePinBeside("schema", "file", "before");
  pins.movePin("legal", "file");
  expect(await restart()).toEqual(["schema", "legal", "file"]);
});

it("names a pin for a service only: none for Upstream, Today's tabs, the old places or a month", () => {
  expect(pinOf({ kind: "service", id: "line" })).toBe("line");
  expect(pinOf({ kind: "upstream" })).toBeUndefined();
  expect(pinOf({ kind: "today", tab: "forks" })).toBeUndefined();
  expect(pinOf({ kind: "releases", section: "forming-releases" })).toBeUndefined();
  expect(pinOf({ kind: "engineering-system" })).toBeUndefined();
  expect(pinOf({ kind: "today" })).toBeUndefined();
  expect(pinOf({ kind: "release", month: "2026-10" })).toBeUndefined();
});
