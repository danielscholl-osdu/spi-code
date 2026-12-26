// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { AreaEnvelope, AreaName, ViewSnapshot } from "@spi-code/contracts";

export type Evidence = Pick<ViewSnapshot, "areas" | "provenance">;

function within(path: string, prefix: string): boolean {
  return prefix === "" || path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Envelopes of every area feeding a value at or under the pointer prefix, including a value
 * that contains the pointer (a row feeds its fields), in the snapshot's area order.
 */
export function envelopesFor(snapshot: Evidence, pointerPrefix: string): AreaEnvelope[] {
  const feeding = new Set<AreaName>();
  for (const { path, areas } of snapshot.provenance) {
    if (within(path, pointerPrefix) || within(pointerPrefix, path)) {
      for (const area of areas) feeding.add(area);
    }
  }
  return snapshot.areas.filter(({ area }) => feeding.has(area));
}

/** Envelopes of every area feeding a value under any of the prefixes, in the snapshot's area order. */
export function envelopesForAll(
  snapshot: Evidence,
  pointerPrefixes: readonly string[],
): AreaEnvelope[] {
  const feeding = new Set(
    pointerPrefixes.flatMap((prefix) => envelopesFor(snapshot, prefix).map(({ area }) => area)),
  );
  return snapshot.areas.filter(({ area }) => feeding.has(area));
}
