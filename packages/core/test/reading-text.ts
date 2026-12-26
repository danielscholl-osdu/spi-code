// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PlaceReading, ReadingItem, ReadingTile } from "../src/readings/index.js";

// Words the rib uses internally that a reading must not show.
const INTERNAL: readonly { name: string; pattern: RegExp }[] = Object.freeze([
  { name: "fork_upstream", pattern: /\bfork_upstream\b/i },
  { name: "fork_integration", pattern: /\bfork_integration\b/i },
  { name: "gate N", pattern: /\bgate \d\b/i },
  { name: "presses", pattern: /\bpress(es)?\b/i },
  { name: "cut as a label", pattern: /(^|\s)cut\s*[:·]|^cut$/i },
]);

export function internalNames(text: string): string[] {
  return INTERNAL.filter(({ pattern }) => pattern.test(text)).map(({ name }) => name);
}

// Every line of text a reading shows, in reading order.
export function readingText(
  reading: PlaceReading<ReadingItem, [ReadingTile] | [ReadingTile, ReadingTile, ReadingTile]>,
): string[] {
  const groups: string[] = [];
  for (const item of reading.items) if (!groups.includes(item.group)) groups.push(item.group);
  return [
    reading.headline,
    ...(reading.qualifier ? [reading.qualifier] : []),
    ...reading.tiles.flatMap((t) => [t.label, t.value, t.counts]),
    ...groups.flatMap((group) => [
      group,
      ...reading.items.filter((i) => i.group === group).flatMap((i) => [i.scope, i.title, i.sub]),
    ]),
    ...(reading.folded ? [reading.folded] : []),
  ];
}
