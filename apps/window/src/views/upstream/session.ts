// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { UpstreamPlace, UpstreamRow, UpstreamStageId } from "@spi-code/contracts";
import { create } from "zustand";

export type LensId = "fork" | "change";
/** What the place draws under its flow: one stage, by fork or by change. */
export type Sheet = { stage: UpstreamStageId; lens: LensId };

/** The sheet last chosen this session; until a stage is chosen the place opens on its own. */
export const upstreamSession = create<{ stage?: UpstreamStageId; lens: LensId }>(() => ({
  lens: "fork",
}));

const STAGES_BY_URGENCY = ["queued", "synced", "open"] as const;
const SHEETS: readonly Sheet[] = (["fork", "change"] as const).flatMap((lens) =>
  STAGES_BY_URGENCY.map((stage) => ({ stage, lens })),
);

const HOLDS: readonly ((row: UpstreamRow, id: string) => boolean)[] = [
  (row, id) => row.id === id,
  (row, id) => row.ids?.includes(id) ?? false,
  (row, id) => row.groups?.some(({ items }) => items.some((item) => item.id === id)) ?? false,
];

const rowsIn = (place: UpstreamPlace, { stage, lens }: Sheet) =>
  place.stages[stage][lens].sections.flatMap(({ rows }) => rows);

/** The row an id opens: one on the sheet showing, else the first row it names on another. */
export function rowOf(
  place: UpstreamPlace,
  id: string,
  shown: Sheet,
): { sheet: Sheet; row: UpstreamRow } | undefined {
  const on = (sheet: Sheet, holds: (typeof HOLDS)[number]) => {
    const row = rowsIn(place, sheet).find((each) => holds(each, id));
    return row && [{ sheet, row }];
  };
  return (
    HOLDS.flatMap((holds) => on(shown, holds) ?? [])[0] ??
    HOLDS.flatMap((holds) => SHEETS.flatMap((sheet) => on(sheet, holds) ?? []))[0]
  );
}

/** Every id that opens a row of the place. */
export function upstreamIds(place: UpstreamPlace): string[] {
  const rows = SHEETS.flatMap((sheet) => rowsIn(place, sheet));
  return [
    ...new Set(
      rows.flatMap(({ id, ids, groups }) => [
        id,
        ...(ids ?? []),
        ...(groups?.flatMap(({ items }) => items.map((item) => item.id)) ?? []),
      ]),
    ),
  ];
}
