// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutProgress, ViewSnapshot } from "@spi-code/contracts";
import { useStore } from "zustand";
import { navigate } from "../app/navigation.js";
import { useRegistry } from "../app/routes.js";
import { rolloutProjection } from "../views/template/projection.js";
import { type RolloutCommit, type ThreadSummary, threadStore } from "./store.js";

export interface Rollout {
  sha: string;
  /** "Rollout 77e1a05". */
  title: string;
  /** How far it has got: "2 of 17 merged · 15 need review", led by Not read when it was not proved. */
  progress: string;
  /** The rollout model read every fork verified. */
  done: boolean;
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
  return sha ? threads?.find(({ thread }) => thread.rollout === sha) : undefined;
}

/** The sweep's rollout, or the last one proved, and its thread, while threads can be opened at all. */
export function useRollout(
  body: Pick<ViewSnapshot, "briefing"> | undefined,
): { rollout: Rollout; thread: ThreadSummary | undefined } | null {
  const known = useStore(threadStore, (state) => state.rolloutCommits);
  const rollout = rolloutOf(body, known);
  const thread = useStore(threadStore, (state) => rolloutThread(state.threads, rollout?.sha));
  const threads = useRegistry().views.thread;
  return rollout && threads ? { rollout, thread } : null;
}

export function openRollout(sha: string, onOpened?: () => void) {
  threadStore.getState().openRollout(sha, (id) => {
    navigate({ kind: "thread", id });
    onOpened?.();
  });
}
