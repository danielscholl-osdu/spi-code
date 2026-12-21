// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PhaseChip, RolloutProgress, ViewSnapshot } from "@spi-code/contracts";
import { useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { navigate } from "../app/navigation.js";
import { useRegistry } from "../app/routes.js";
import { rolloutProjection } from "../views/template/projection.js";
import { type RolloutCommit, type ThreadSummary, threadStore } from "./store.js";

export const ROLLOUT_PIN_STORAGE_KEY = "spi-code.sidebar.rollout-pins.v1";

const pinListeners = new Set<() => void>();
let heldUnpinned: readonly string[] | undefined;

function readUnpinned(): readonly string[] {
  if (heldUnpinned) return heldUnpinned;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(ROLLOUT_PIN_STORAGE_KEY);
  } catch {
    heldUnpinned = [];
    return heldUnpinned;
  }
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((sha) => typeof sha === "string" && sha.length > 0)
      ? [...new Set<string>(parsed)]
      : [];
  } catch {
    return [];
  }
}

function writeUnpinned(unpinned: readonly string[]) {
  try {
    window.localStorage.setItem(ROLLOUT_PIN_STORAGE_KEY, JSON.stringify(unpinned));
  } catch {
    heldUnpinned = unpinned;
  }
  for (const listener of pinListeners) listener();
}

export function isRolloutPinned(sha: string) {
  return !readUnpinned().includes(sha);
}

export function pinRollout(sha: string) {
  const unpinned = readUnpinned();
  if (!unpinned.includes(sha)) return;
  writeUnpinned(unpinned.filter((commit) => commit !== sha));
}

export function unpinRollout(sha: string) {
  const unpinned = readUnpinned();
  if (unpinned.includes(sha)) return;
  writeUnpinned([...unpinned, sha]);
}

function subscribePins(listener: () => void) {
  pinListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === ROLLOUT_PIN_STORAGE_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    pinListeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useRolloutPinned(sha: string | undefined): boolean {
  return useSyncExternalStore(
    subscribePins,
    () => (sha ? isRolloutPinned(sha) : true),
    () => true,
  );
}

export interface Rollout {
  sha: string;
  /** "Rollout 77e1a05". */
  title: string;
  /** How far it has got: "2 of 17 merged · 15 need review", led by Not read when it was not proved. */
  progress: string;
  /** The rollout model read every fork verified. */
  done: boolean;
  /** The rollout thread's phase, which the host projects behind the rollout phases flag. */
  phase?: PhaseChip;
  /** Whether a phase was sent for the commit, whether one ever started, and whether every fork has it on main. */
  sent?: boolean;
  started?: boolean;
  rolledOut?: boolean;
}

const merged = (p: RolloutProgress) => `${p.merged}${p.atLeast ? "+" : ""} of ${p.total} merged`;

function next(p: RolloutProgress): string | undefined {
  if (p.stopped > 0) return `${p.stopped} stopped`;
  if (p.merge > 0) return `${p.merge} ready to merge`;
  if (p.review > 0) return `${p.review} need review`;
  return undefined;
}

const titled = (sha: string, parts: (string | undefined)[], done = false): Rollout => ({
  sha,
  title: `Rollout ${sha.slice(0, 7)}`,
  progress: parts.filter(Boolean).join(" · "),
  done,
});

/**
 * The sweep's template rollout, worded from its rollout model. When the sweep proves no rollout, the
 * last one proved stands, as Not read; it is never done.
 */
export function rolloutOf(
  body: Pick<ViewSnapshot, "briefing"> | undefined,
  known: readonly RolloutCommit[] = [],
): Rollout | null {
  const projection = body && rolloutProjection(body);
  const progress = projection?.progress;
  const live = projection?.target?.sha;
  if (live && progress && projection.status?.state !== "not-read")
    return titled(live, [merged(progress), next(progress)], progress.done);
  const sha = live ?? known[0]?.sha;
  if (!sha) return null;
  const last = progress ?? known.find((commit) => commit.sha === sha)?.progress;
  return titled(sha, ["Not read", last && merged(last)]);
}

/** Every rollout ⌘K can open: the sweep's own first, then each commit proved or followed before it. */
export function knownRollouts(
  body: Pick<ViewSnapshot, "briefing"> | undefined,
  known: readonly RolloutCommit[],
  threads: readonly ThreadSummary[] | null = null,
): Rollout[] {
  const current = rolloutOf(body, known);
  const listed = new Set(current ? [current.sha] : []);
  const earlier = known
    .filter(({ sha }) => !listed.has(sha) && listed.add(sha))
    .map(({ sha, progress }) => titled(sha, [merged(progress), next(progress)], progress.done));
  const followed = (threads ?? []).flatMap(({ thread: { rollout } }) =>
    rollout && !listed.has(rollout) && listed.add(rollout) ? [titled(rollout, ["Not read"])] : [],
  );
  return [...(current ? [current] : []), ...earlier, ...followed];
}

export function rolloutThread(
  threads: readonly ThreadSummary[] | null,
  sha: string | undefined,
): ThreadSummary | undefined {
  if (!sha) return undefined;
  const matching = threads?.filter(({ thread }) => thread.rollout === sha) ?? [];
  return (
    matching.find(({ status }) => status !== "Settled" && status !== "Can't be read") ?? matching[0]
  );
}

/** The sweep's rollout, or the last one proved, and its thread, while threads can be opened at all. */
export function useRollout(
  body: Pick<ViewSnapshot, "briefing"> | undefined,
): { rollout: Rollout; thread: ThreadSummary | undefined } | null {
  const known = useStore(threadStore, (state) => state.rolloutCommits);
  const rollout = rolloutOf(body, known);
  const thread = useStore(threadStore, (state) => rolloutThread(state.threads, rollout?.sha));
  const rows = useStore(threadStore, (state) => state.phaseRows);
  const threads = useRegistry().views.thread;
  if (!rollout || !threads) return null;
  const phase = thread && rows?.threads[thread.id];
  const commit = rows?.commit?.sha === rollout.sha ? rows.commit : undefined;
  return {
    rollout: {
      ...rollout,
      ...(phase ? { progress: phase.words, phase: phase.chip } : {}),
      ...(commit
        ? { sent: commit.sent, started: commit.started, rolledOut: commit.rolledOut }
        : {}),
    },
    thread,
  };
}

export function openRollout(sha: string, onOpened?: () => void) {
  threadStore.getState().openRollout(sha, (id) => {
    navigate({ kind: "thread", id });
    onOpened?.();
  });
}
