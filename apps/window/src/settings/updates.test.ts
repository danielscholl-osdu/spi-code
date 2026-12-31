// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  aboutSays,
  createUpdateStore,
  DISMISSED_KEY,
  restartWords,
  type Slot,
  showsCheck,
  type UpdateBridge,
  type UpdateSnapshot,
  warningWords,
} from "./updates.js";

const build = { version: "0.1.0", commit: "1713713", dev: false };
const ready = (updateVersion: string): UpdateSnapshot => ({
  ...build,
  status: "downloaded",
  updateVersion,
});
const free: Slot = { held: () => false, subscribe: () => () => {} };

function bridge(restart?: UpdateBridge["restartToUpdate"]) {
  let deliver: (snapshot: UpdateSnapshot) => void = () => {};
  const restartToUpdate = vi.fn(restart ?? (async () => ({ status: "refused" })));
  const value: UpdateBridge = {
    onUpdateState(listener) {
      deliver = listener;
      return () => {};
    },
    restartToUpdate,
  };
  return { value, restartToUpdate, send: (snapshot: UpdateSnapshot) => deliver(snapshot) };
}

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
}

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

it("shows the band once per downloaded version and again for the next one", () => {
  const storage = memoryStorage();
  const first = bridge();
  const store = createUpdateStore(first.value, () => storage, free);
  first.send(ready("0.2.0"));
  expect(store.read().band).toBe("0.2.0");
  store.later();
  expect(store.read()).toMatchObject({ band: null, offer: null });
  expect(storage.getItem(DISMISSED_KEY)).toBe("0.2.0");

  const restarted = bridge();
  const again = createUpdateStore(restarted.value, () => storage, free);
  restarted.send(ready("0.2.0"));
  expect(again.read().band).toBeNull();
  expect(again.read().snapshot).toMatchObject({ status: "downloaded", updateVersion: "0.2.0" });
  restarted.send(ready("0.3.0"));
  expect(again.read().band).toBe("0.3.0");
});

it.each([
  ["0.10.0", "0.9.0", null],
  ["0.10.0", "0.10.0", null],
  ["0.10.0", "0.10.1", "0.10.1"],
  ["0.10.0", "0.11.0", "0.11.0"],
  ["0.9.9", "0.10.0", "0.10.0"],
  ["1.0.0", "0.99.0", null],
  ["not a version", "0.2.0", "0.2.0"],
])(
  "after Later on %s, a downloaded %s shows the band as %s; About keeps it",
  (stored, next, band) => {
    const storage = memoryStorage();
    storage.setItem(DISMISSED_KEY, stored);
    const session = bridge();
    const store = createUpdateStore(session.value, () => storage, free);
    session.send(ready(next));
    expect(store.read().band).toBe(band);
    expect(store.read().snapshot).toMatchObject({ status: "downloaded", updateVersion: next });
  },
);

it.each([
  [
    "can't be read",
    {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {},
    },
  ],
  [
    "can't be written",
    {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
    },
  ],
  ["is missing", undefined],
])("shows the band when storage %s, and Later holds for the session only", (_, storage) => {
  const session = bridge();
  const store = createUpdateStore(session.value, () => storage, free);
  session.send(ready("0.2.0"));
  expect(store.read().band).toBe("0.2.0");
  store.later();
  expect(store.read().band).toBeNull();
  session.send({ ...build, status: "checking" });
  session.send(ready("0.2.0"));
  expect(store.read().band).toBeNull();

  const restarted = bridge();
  const again = createUpdateStore(restarted.value, () => storage, free);
  restarted.send(ready("0.2.0"));
  expect(again.read().band).toBe("0.2.0");
});

const checkedAt = "2026-11-06T15:04:00.000Z";
const offer = { updateVersion: "0.2.1" };
it.each([
  [[{ status: "idle" }], "Not checked yet", "muted", true],
  [[{ status: "checking" }], "Not checked yet", "muted", true],
  [[{ status: "idle" }, { status: "checking" }], "Not checked yet", "muted", true],
  [[{ status: "up-to-date", checkedAt }], "Up to date", "ok", true],
  [[{ status: "up-to-date", checkedAt }, { status: "checking" }], "Up to date", "ok", true],
  [
    [{ status: "error", reason: "release feed could not be read" }, { status: "checking" }],
    "Couldn't check · the release feed couldn't be read",
    "error",
    true,
  ],
  [[{ status: "available", ...offer }], "Downloading 0.2.1", "strong", false],
  [[{ status: "downloading", ...offer, percent: 42 }], "Downloading 0.2.1", "strong", false],
  [[{ status: "downloaded", ...offer }], "0.2.1 is ready", "strong", false],
  [
    [{ status: "downloaded", ...offer }, { status: "checking" }],
    "Checking for updates",
    "muted",
    true,
  ],
  [
    [{ status: "downloaded", ...offer }, { status: "checking" }, { status: "checking" }],
    "Checking for updates",
    "muted",
    true,
  ],
  [
    [{ status: "error", reason: "staging timed out", ...offer }],
    "0.2.1 couldn't install",
    "error",
    true,
  ],
  [
    [{ status: "error", reason: "download checksum mismatch" }],
    "Couldn't download the update",
    "error",
    true,
  ],
  [
    [{ status: "error", reason: "release feed returned HTTP 503" }],
    "Couldn't check · the release feed returned HTTP 503",
    "error",
    true,
  ],
  [
    [{ status: "disabled", reason: "switch" }],
    "Updates off · SPI_CODE_DISABLE_AUTO_UPDATE is set",
    "muted",
    true,
  ],
  [
    [{ status: "disabled", reason: "dev" }],
    "Updates off · this is a development build",
    "muted",
    true,
  ],
] as const)(
  "says About's status after %j as %j (%s), drawing Check for updates: %s",
  (sequence, text, tone, check) => {
    const session = bridge();
    const store = createUpdateStore(session.value, () => memoryStorage(), free);
    for (const step of sequence) session.send({ ...build, ...step } as UpdateSnapshot);
    const { snapshot, settled } = store.read();
    expect(snapshot?.status).toBe(sequence.at(-1)?.status);
    expect(snapshot && aboutSays(snapshot, settled)).toMatchObject({ text, tone });
    expect(showsCheck(snapshot)).toBe(check);
  },
);

let pins: typeof import("../store/pins.js");
let feedback: typeof import("../store/pin-feedback.js");
let stopFeedback: () => void;
async function freshPins() {
  vi.resetModules();
  pins = await import("../store/pins.js");
  feedback = await import("../store/pin-feedback.js");
  localStorage.setItem(pins.PINS_STORAGE_KEY, JSON.stringify(["legal", "schema"]));
  stopFeedback = feedback.observePinFeedback(() => false);
  return {
    held: () => feedback.readPinNotice() !== null,
    subscribe: feedback.subscribePinNotice,
  } satisfies Slot;
}
beforeEach(() => {
  stopFeedback = () => {};
});
afterEach(() => stopFeedback());

it("waits behind Undo for the slot, then shows when Undo clears, by Undo or its timer", async () => {
  vi.useFakeTimers();
  const slot = await freshPins();
  const updates = bridge();
  const store = createUpdateStore(updates.value, () => memoryStorage(), slot);
  pins.unpin("schema");
  updates.send(ready("0.2.0"));
  expect(store.read()).toMatchObject({ offer: "0.2.0", band: null });
  feedback.undoPinChange();
  expect(store.read().band).toBe("0.2.0");

  pins.unpin("schema");
  expect(store.read().band).toBeNull();
  vi.advanceTimersByTime(8_000);
  expect(feedback.readPinNotice()).toBeNull();
  expect(store.read().band).toBe("0.2.0");
});

it("keeps a waiting band through a window reload that clears Undo", async () => {
  const storage = memoryStorage();
  const before = await freshPins();
  const updates = bridge();
  const store = createUpdateStore(updates.value, () => storage, before);
  pins.unpin("schema");
  updates.send(ready("0.2.0"));
  expect(store.read().band).toBeNull();
  stopFeedback();

  const after = await freshPins();
  const reloaded = bridge();
  const again = createUpdateStore(reloaded.value, () => storage, after);
  reloaded.send(ready("0.2.0"));
  expect(feedback.readPinNotice()).toBeNull();
  expect(again.read().band).toBe("0.2.0");
});

async function asked(answer: unknown, place: "band" | "about" = "band") {
  const updates = bridge(async () => answer);
  const store = createUpdateStore(updates.value, () => memoryStorage(), free);
  updates.send(ready("0.2.0"));
  await store.ask(place);
  return { store, updates };
}

it.each([
  [{ status: "restarting" }, { kind: "restarting" }],
  [
    { status: "needs-confirmation", version: "0.2.0", count: 2 },
    { kind: "confirm", version: "0.2.0", count: 2 },
  ],
  [
    { status: "needs-confirmation", version: "0.2.0", count: null },
    { kind: "confirm", version: "0.2.0", count: null },
  ],
  [
    { status: "needs-confirmation", version: "0.2.0", count: 0 },
    { kind: "confirm", version: "0.2.0", count: null },
  ],
  [
    { status: "needs-confirmation", version: "0.2.0", count: "2" },
    { kind: "confirm", version: "0.2.0", count: null },
  ],
  [
    { status: "needs-confirmation", version: "0.2.0", count: 1.5 },
    { kind: "confirm", version: "0.2.0", count: null },
  ],
  [{ status: "needs-confirmation", count: 2 }, { kind: "refused" }],
  [{ status: "refused" }, { kind: "refused" }],
  [undefined, { kind: "refused" }],
  [{ status: "restarted" }, { kind: "refused" }],
])("shows main's answer %j as %j, where Restart was pressed", async (reply, expected) => {
  const { store, updates } = await asked(reply);
  expect(updates.restartToUpdate).toHaveBeenCalledExactlyOnceWith({ confirmed: false });
  expect(store.read().answer).toEqual({ place: "band", version: "0.2.0", answer: expected });
  expect(store.read().offer).toBe("0.2.0");
});

it("never claims a restart for an unknown count; Restart now names the warning's version", async () => {
  const { store, updates } = await asked(
    { status: "needs-confirmation", version: "0.2.0", count: null },
    "about",
  );
  expect(store.read().answer?.answer.kind).toBe("confirm");
  updates.restartToUpdate.mockResolvedValueOnce({ status: "refused" });
  await store.confirm();
  expect(updates.restartToUpdate).toHaveBeenLastCalledWith({ confirmed: true, version: "0.2.0" });
  expect(store.read()).toMatchObject({
    offer: "0.2.0",
    answer: { place: "about", answer: { kind: "refused" } },
  });
});

it("leaves the update ready when main refuses, throws or never answers", async () => {
  vi.useFakeTimers();
  for (const restart of [
    () => Promise.reject(new Error("gone")),
    () => new Promise<never>(() => {}),
  ]) {
    const updates = bridge(restart);
    const store = createUpdateStore(updates.value, () => memoryStorage(), free);
    updates.send(ready("0.2.0"));
    const pending = store.ask("about");
    expect(store.read().answer?.answer).toEqual({ kind: "asking" });
    await store.ask("about");
    expect(updates.restartToUpdate).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    expect(store.read()).toMatchObject({
      offer: "0.2.0",
      band: "0.2.0",
      answer: { answer: { kind: "refused" } },
    });
  }
  const missing = createUpdateStore(
    {
      onUpdateState(send) {
        send(ready("0.2.0"));
        return () => {};
      },
    },
    () => undefined,
    free,
  );
  await missing.ask("band");
  expect(missing.read().answer?.answer).toEqual({ kind: "refused" });
});

it("closes the warning on Not yet and drops an answer once another version replaces it", async () => {
  const { store, updates } = await asked({
    status: "needs-confirmation",
    version: "0.2.0",
    count: 3,
  });
  store.notYet();
  expect(store.read()).toMatchObject({ offer: "0.2.0", band: "0.2.0", answer: null });
  await store.ask("band");
  updates.send(ready("0.3.0"));
  expect(store.read()).toMatchObject({ band: "0.3.0", answer: null });
  await store.confirm();
  expect(updates.restartToUpdate).toHaveBeenCalledTimes(2);
});

it.each([
  [2, "Restarting stops 2 turns", "2 turns in progress will be stopped"],
  [1, "Restarting stops 1 turn", "1 turn in progress will be stopped"],
  [null, "Restarting may stop turns", "Turns in progress may be stopped"],
])(
  "shortens the restart warning for %s turns, keeping the whole sentence for its hover",
  (count, short, whole) => {
    expect(restartWords(count)).toBe(short);
    expect(warningWords(count)).toBe(whole);
  },
);
