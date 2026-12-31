// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useSyncExternalStore } from "react";
import { readPinNotice, subscribePinNotice } from "../store/pin-feedback.js";

/** What desktop main says about this copy and its update, as preload.cjs validates it. */
export type UpdateSnapshot = { version: string; commit: string; dev: boolean } & (
  | { status: "disabled"; reason: string }
  | { status: "idle" | "checking" }
  | { status: "up-to-date"; checkedAt: string }
  | { status: "available" | "downloaded"; updateVersion: string }
  | { status: "downloading"; updateVersion: string; percent: number }
  | { status: "error"; reason: string; updateVersion?: string }
);

type RestartRequest = { confirmed: false } | { confirmed: true; version: string };

export interface UpdateBridge {
  onUpdateState?(listener: (snapshot: UpdateSnapshot) => void): () => void;
  checkForUpdates?(): Promise<boolean>;
  restartToUpdate?(request: RestartRequest): Promise<unknown>;
  openThirdPartyNotices?(): Promise<boolean>;
}

export type RestartPlace = "band" | "about";
/** Main's answer to Restart, where it was pressed. The window never counts turns itself. */
export type RestartAnswer =
  | { kind: "asking" }
  | { kind: "restarting" }
  | { kind: "confirm"; version: string; count: number | null }
  | { kind: "refused" };

export interface UpdateView {
  snapshot: UpdateSnapshot | null;
  /** The last snapshot that was not a running check: what About keeps saying while it checks. */
  settled: UpdateSnapshot | null;
  /** The downloaded version the band offers, or null when it has nothing to offer. */
  offer: string | null;
  /** The offer while the slot is free: Undo keeps the slot and the band waits for it. */
  band: string | null;
  answer: { place: RestartPlace; version: string; answer: RestartAnswer } | null;
}

export const DISMISSED_KEY = "spi-code.update-later";
export const ANSWER_WAIT_MS = 10_000;

type Answer =
  | { status: "restarting" | "refused" }
  | { status: "needs-confirmation"; version: string; count: number | null };

function parseAnswer(input: unknown): Answer | undefined {
  if (typeof input !== "object" || input === null || !("status" in input)) return undefined;
  if (input.status === "restarting" || input.status === "refused") return { status: input.status };
  if (
    input.status !== "needs-confirmation" ||
    !("version" in input) ||
    typeof input.version !== "string" ||
    !/^\d+\.\d+\.\d+$/u.test(input.version)
  )
    return undefined;
  const count = "count" in input ? input.count : undefined;
  return {
    status: "needs-confirmation",
    version: input.version,
    count: typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : null,
  };
}

/** True when version is numerically above dismissed, or nothing readable was dismissed. */
function newerThan(version: string, dismissed: string | null): boolean {
  const parts = (value: string) => /^(\d+)\.(\d+)\.(\d+)$/u.exec(value)?.slice(1).map(Number);
  const before = dismissed === null ? undefined : parts(dismissed);
  const after = parts(version);
  if (!before || !after) return version !== dismissed;
  for (let i = 0; i < 3; i++) if (after[i] !== before[i]) return (after[i] ?? 0) > (before[i] ?? 0);
  return false;
}

export interface Slot {
  held(): boolean;
  subscribe(listener: () => void): () => void;
}

export function createUpdateStore(
  bridge: UpdateBridge | undefined,
  storage: () => Pick<Storage, "getItem" | "setItem"> | undefined,
  slot: Slot,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
) {
  let dismissed: string | null = null;
  try {
    dismissed = storage()?.getItem(DISMISSED_KEY) ?? null;
  } catch {
    // Unreadable storage: Later holds for this session only.
  }
  let view: UpdateView = { snapshot: null, settled: null, offer: null, band: null, answer: null };
  let asking = 0;
  const listeners = new Set<() => void>();
  const ready = () =>
    view.snapshot?.status === "downloaded" ? view.snapshot.updateVersion : undefined;
  const publish = (next: Partial<UpdateView>) => {
    const merged = { ...view, ...next };
    const version = merged.snapshot?.status === "downloaded" ? merged.snapshot.updateVersion : null;
    const offer = version !== null && newerThan(version, dismissed) ? version : null;
    view = {
      ...merged,
      settled:
        merged.snapshot && merged.snapshot.status !== "checking" ? merged.snapshot : merged.settled,
      offer,
      band: slot.held() ? null : offer,
      answer: merged.answer && merged.answer.version === version ? merged.answer : null,
    };
    for (const listener of listeners) listener();
  };

  async function restart(place: RestartPlace, confirmed?: string) {
    const version = ready();
    if (!version || view.answer?.answer.kind === "asking") return;
    const token = ++asking;
    publish({ answer: { place, version, answer: { kind: "asking" } } });
    let answer: Answer | undefined;
    try {
      const request: RestartRequest = confirmed
        ? { confirmed: true, version: confirmed }
        : { confirmed: false };
      const reply = bridge?.restartToUpdate?.(request);
      if (reply)
        answer = parseAnswer(
          await Promise.race([reply, wait(ANSWER_WAIT_MS).then(() => undefined)]),
        );
    } catch {
      // No answer from main leaves the update ready.
    }
    if (token !== asking || view.answer?.version !== version) return;
    publish({
      answer: {
        place,
        version,
        answer:
          answer?.status === "restarting"
            ? { kind: "restarting" }
            : answer?.status === "needs-confirmation"
              ? { kind: "confirm", version: answer.version, count: answer.count }
              : { kind: "refused" },
      },
    });
  }

  const unsubscribe = bridge?.onUpdateState?.((snapshot) => publish({ snapshot }));
  const release = slot.subscribe(() => {
    if (view.band !== (slot.held() ? null : view.offer)) publish({});
  });
  return {
    read: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    check: () => void bridge?.checkForUpdates?.(),
    notices: () => void bridge?.openThirdPartyNotices?.(),
    /** Restart and Restart to update ask main with { confirmed: false }. */
    ask: (place: RestartPlace) => restart(place),
    /** Restart now names the version the warning was shown for. */
    confirm() {
      const shown = view.answer;
      if (shown?.answer.kind === "confirm") return restart(shown.place, shown.answer.version);
      return Promise.resolve();
    },
    /** Not yet closes the warning; the update stays ready. */
    notYet() {
      if (view.answer?.answer.kind === "asking") return;
      asking++;
      publish({ answer: null });
    },
    /** Later hides the band for this version; About keeps the offer. */
    later() {
      const version = ready();
      if (!version) return;
      dismissed = version;
      try {
        storage()?.setItem(DISMISSED_KEY, version);
      } catch {
        // Kept for this session only.
      }
      asking++;
      publish({ answer: null });
    },
    dispose() {
      unsubscribe?.();
      release();
    },
  };
}

export type UpdateStore = ReturnType<typeof createUpdateStore>;

let shared: UpdateStore | undefined;
export function updateStore(): UpdateStore {
  shared ??= createUpdateStore(
    typeof window === "undefined" ? undefined : window.spi,
    () => window.localStorage,
    { held: () => readPinNotice() !== null, subscribe: subscribePinNotice },
  );
  return shared;
}

export function useUpdates(): UpdateView {
  const store = updateStore();
  return useSyncExternalStore(store.subscribe, store.read, store.read);
}

export const RELEASES = "https://github.com/danielscholl-osdu/spi-code/releases/tag/v";

const OFF: Record<string, string> = {
  dev: "this is a development build",
  smoke: "this is a development build",
  proof: "this is a proof run",
  unpackaged: "this copy isn't packaged",
  "missing-config": "this copy has no update feed",
};

const REASONS: Record<string, string> = {
  "release feed could not be read": "the release feed couldn't be read",
  "no release read": "no release could be read from the feed",
  "update metadata could not be read": "the update's details couldn't be read",
  "invalid update metadata": "the update's details aren't valid",
  "check did not answer": "the check didn't answer",
  "update check failed": "the check failed",
  "update withheld": "the newer release isn't offered to this copy yet",
  "updater could not start": "the updater couldn't start",
  "download failed": "the download failed",
  "download did not progress": "the download stopped making progress",
  "download checksum mismatch": "the download's checksum didn't match",
  "downloaded update file is unavailable": "the downloaded file is gone",
};
const DOWNLOAD_REASONS = new Set([
  "download failed",
  "download did not progress",
  "download checksum mismatch",
  "downloaded update file is unavailable",
]);

function sentence(reason: string): string {
  const http = /^release feed returned (HTTP \d+)$/u.exec(reason);
  if (http) return `the release feed returned ${http[1]}`;
  return REASONS[reason] ?? reason.replace(/\bcould not\b/gu, "couldn't");
}

export type AboutTone = "ok" | "error" | "strong" | "muted";

/** About's status bar: the words for the last settled answer, and their tone. */
export function aboutStatus(snapshot: UpdateSnapshot): { text: string; tone: AboutTone } {
  switch (snapshot.status) {
    case "disabled":
      return {
        text:
          snapshot.reason === "switch"
            ? "Updates off · SPI_CODE_DISABLE_AUTO_UPDATE is set"
            : `Updates off · ${OFF[snapshot.reason] ?? "updates are off for this copy"}`,
        tone: "muted",
      };
    case "idle":
    case "checking":
      return { text: "Not checked yet", tone: "muted" };
    case "up-to-date":
      return { text: "Up to date", tone: "ok" };
    case "available":
    case "downloading":
      return { text: `Downloading ${snapshot.updateVersion}`, tone: "strong" };
    case "downloaded":
      return { text: `${snapshot.updateVersion} is ready`, tone: "strong" };
    case "error":
      if (snapshot.updateVersion)
        return { text: `${snapshot.updateVersion} couldn't install`, tone: "error" };
      return DOWNLOAD_REASONS.has(snapshot.reason)
        ? { text: "Couldn't download the update", tone: "error" }
        : { text: `Couldn't check · ${sentence(snapshot.reason)}`, tone: "error" };
  }
}

/** What About's bar says: the snapshot, or while a check runs the last answer. */
export function aboutSays(
  snapshot: UpdateSnapshot,
  settled: UpdateSnapshot | null,
): { said: UpdateSnapshot; text: string; tone: AboutTone } {
  if (snapshot.status !== "checking") return { said: snapshot, ...aboutStatus(snapshot) };
  // A check right after a download may be withdrawing that update for a newer release.
  if (settled?.status === "downloaded")
    return { said: snapshot, text: "Checking for updates", tone: "muted" };
  const said = settled ?? snapshot;
  return { said, ...aboutStatus(said) };
}

/** Check for updates is drawn except while an update is on its way or ready. */
export function showsCheck(snapshot: UpdateSnapshot | null): boolean {
  return !["available", "downloading", "downloaded"].includes(snapshot?.status ?? "");
}

export function warningWords(count: number | null): string {
  if (count === null) return "Turns in progress may be stopped";
  return `${count} ${count === 1 ? "turn" : "turns"} in progress will be stopped`;
}

/** About's short line for the same warning; warningWords is its hover. */
export function restartWords(count: number | null): string {
  if (count === null) return "Restarting may stop turns";
  return `Restarting stops ${count} ${count === 1 ? "turn" : "turns"}`;
}
