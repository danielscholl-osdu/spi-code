// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { useStore } from "zustand";
import { navigate } from "../app/navigation.js";
import { useRegistry } from "../app/routes.js";
import { rolloutProjection } from "../views/template/projection.js";
import { type ThreadSummary, threadStore } from "./store.js";

export interface Rollout {
  sha: string;
  /** "Rollout 77e1a05". */
  title: string;
  /** How far it has got: "2 of 17 merged · 15 need review", led by Not read when a stage was not read. */
  progress: string;
  /** The sweep read every fork verified. */
  done: boolean;
}

type Stage = NonNullable<ReturnType<typeof rolloutProjection>>["stages"];

const NEXT: readonly [NonNullable<Stage>[number]["stage"], string][] = [
  ["Stopped", "stopped"],
  ["Merge", "ready to merge"],
  ["Review", "need review"],
];

/** The sweep's template rollout, or null when no target names one; a rollout not read is never done. */
export function rolloutOf(body: Pick<ViewSnapshot, "briefing"> | undefined): Rollout | null {
  const projection = body && rolloutProjection(body);
  const sha = projection?.target?.sha;
  if (!projection || !sha) return null;
  const stages = projection.stages ?? [];
  const count = (...names: string[]) => stages.filter(({ stage }) => names.includes(stage)).length;
  const state = projection.status?.state;
  const unread = state === undefined || state === "not-read" || stages.length === 0;
  const merged = stages.length
    ? `${count("Verify", "Current")}${count("Not read") ? "+" : ""} of ${stages.length} merged`
    : undefined;
  const next = NEXT.find(([stage]) => count(stage) > 0);
  const parts = unread ? ["Not read", merged] : [merged, next && `${count(next[0])} ${next[1]}`];
  return {
    sha,
    title: `Rollout ${sha.slice(0, 7)}`,
    progress: parts.filter(Boolean).join(" · "),
    done: state === "current",
  };
}

export function rolloutThread(
  threads: readonly ThreadSummary[] | null,
  sha: string | undefined,
): ThreadSummary | undefined {
  return sha ? threads?.find(({ thread }) => thread.rollout === sha) : undefined;
}

/** The sweep's rollout and its thread, while threads can be opened at all. */
export function useRollout(
  body: Pick<ViewSnapshot, "briefing"> | undefined,
): { rollout: Rollout; thread: ThreadSummary | undefined } | null {
  const rollout = rolloutOf(body);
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
