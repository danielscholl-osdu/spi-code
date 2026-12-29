// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { useMemo, useRef } from "react";
import { useStore } from "zustand";
import { isReachable, type Route, useRegistry } from "../../app/routes.js";
import { rolloutRow } from "../../rollout/row.js";
import { usePins } from "../../store/pins.js";
import { useRollout, useRolloutPinned } from "../../threads/rollout.js";
import { NEW_THREAD, type ThreadSummary, threadStore } from "../../threads/store.js";
import { serviceMark } from "./service-mark.js";
import { serviceEntries } from "./service-rows.js";
import { PHASE_TONES, type StatusMark, statusRows } from "./status-marks.js";
import { useSidebarThreads } from "./ThreadRows.js";
import { type ThreadEnd, threadEnd } from "./thread-groups.js";

/** The host's last good list, with threads this window knows sooner laid over it by id. */
function useListedThreads(): readonly ThreadSummary[] {
  const threads = useStore(threadStore, (state) => state.threads);
  const listed = useStore(threadStore, (state) => state.listed);
  const deleted = useStore(threadStore, (state) => state.deleted);
  const last = useRef<readonly ThreadSummary[]>([]);
  if (listed) last.current = listed;
  return useMemo(() => {
    if (listed) return threads ?? listed;
    const known = threads ?? [];
    const kept = last.current.filter(
      ({ id }) => !deleted[id] && !known.some((thread) => thread.id === id),
    );
    return kept.length ? [...known, ...kept] : known;
  }, [threads, listed, deleted]);
}

/** What the sidebar lists: its services, the rollout under Today and every thread. */
export function useSidebarRows(body: ViewSnapshot | undefined, route: Route | undefined) {
  const registry = useRegistry();
  const threadsOn = isReachable({ kind: "thread", id: NEW_THREAD }, registry);
  const found = useRollout(body);
  const rolloutPinned = useRolloutPinned(found?.rollout.sha);
  const status = found?.thread?.status;
  const rolloutActive = status === "Open" || status === "Working" || status === "Waiting on you";
  const rollout =
    !body?.rolloutPage &&
    threadsOn &&
    found &&
    !found.rollout.done &&
    (rolloutPinned || rolloutActive)
      ? found
      : null;
  const allThreadRows = useSidebarThreads();
  const pins = usePins();
  const listed = useListedThreads();
  return {
    threadsOn,
    rollout,
    rolloutPage: isReachable({ kind: "rollout" }, registry)
      ? rolloutRow(body?.rolloutPage, Date.now())
      : undefined,
    rolloutPinned,
    allThreadRows,
    threadRows: allThreadRows.filter(
      ({ thread }) => !rollout || thread.rollout !== rollout.rollout.sha,
    ),
    entries: isReachable({ kind: "service", id: "" }, registry)
      ? serviceEntries({
          pins,
          threads: listed,
          tree: body?.tree,
          open: route?.kind === "service" ? route.id : undefined,
        })
      : [],
  };
}

type SidebarRows = Pick<ReturnType<typeof useSidebarRows>, "rollout" | "threadRows" | "entries">;

const END_TONES: Readonly<Partial<Record<ThreadEnd, StatusMark["tone"]>>> = {
  waiting: "warning",
  failed: "error",
};

/** The tones of the sidebar's marks and phase, less Today's own mark, which its Interrupts stand for. */
export function sidebarTones(
  body: ViewSnapshot | undefined,
  { rollout, threadRows, entries }: SidebarRows,
  now: number,
): StatusMark["tone"][] {
  const marks = [
    statusRows(body, now)["place:upstream"].mark,
    ...entries.map(({ id }) => serviceMark(body, id)),
  ].flatMap((mark) => (mark ? [mark.tone] : []));
  const phase = rollout?.rollout.phase && PHASE_TONES[rollout.rollout.phase];
  const ends = threadRows.map(threadEnd);
  if (rollout?.thread?.status === "Waiting on you") ends.push("waiting");
  return [
    ...marks,
    ...(phase ? [phase] : []),
    ...ends.flatMap((end) => (end && END_TONES[end]) ?? []),
  ];
}
