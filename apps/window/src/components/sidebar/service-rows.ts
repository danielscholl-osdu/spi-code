// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { treeServices } from "../../app/queue.js";
import { PLACE_SCOPES, PROGRAM } from "../../threads/scopes.js";
import type { ThreadSummary } from "../../threads/store.js";

export type ServiceRowKind = "pinned" | "unpinned" | "temporary";
export type ServiceEntry = { id: string; kind: ServiceRowKind };

const UNSETTLED: ReadonlySet<ThreadSummary["status"]> = new Set([
  "Open",
  "Working",
  "Waiting on you",
  "Waiting on a job",
]);

export const isServiceScope = (scope: string) =>
  scope !== PROGRAM && !PLACE_SCOPES.some(({ id }) => id === scope);

/**
 * One list: pinned services in the operator's order; then services holding an unsettled thread,
 * latest activity first, settled threads' activity included; then the service open in the centre
 * when the tree lists it and it has no row yet.
 */
export function serviceEntries({
  pins,
  threads,
  tree,
  open,
}: {
  pins: readonly string[];
  threads: readonly ThreadSummary[];
  tree: readonly { id: string }[] | undefined;
  open: string | undefined;
}): ServiceEntry[] {
  const pinned = new Set(pins);
  const latest = new Map<string, number>();
  const unsettled = new Set<string>();
  for (const { status, activeAt, thread } of threads) {
    const { scope } = thread;
    if (status === "Can't be read" || !isServiceScope(scope) || pinned.has(scope)) continue;
    latest.set(scope, Math.max(latest.get(scope) ?? Number.NEGATIVE_INFINITY, activeAt));
    if (UNSETTLED.has(status)) unsettled.add(scope);
  }
  const active = [...unsettled].sort(
    (a, b) => (latest.get(b) ?? 0) - (latest.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0),
  );
  const entries: ServiceEntry[] = [
    ...[...pinned].map((id) => ({ id, kind: "pinned" as const })),
    ...active.map((id) => ({ id, kind: "unpinned" as const })),
  ];
  if (open && !pinned.has(open) && !unsettled.has(open) && treeServices(tree).includes(open))
    entries.push({ id: open, kind: "temporary" });
  return entries;
}
