// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceView } from "@spi-code/contracts";
import type { RowContext } from "./Row.js";
import { type TabSectionData, TabSections } from "./TabSection.js";
import type { ServiceTab, TabChip, TabProps } from "./tabs.js";

const NOT_READ: readonly TabSectionData[] = [
  { id: "workflows", label: "Workflows", gap: "workflows", rows: [] },
];

function Runs({ id, view, snapshot, row: open, focus }: TabProps) {
  const context: RowContext = { id, snapshot, tab: "runs", open, focus };
  return (
    <div className="service-overview service-runs">
      <div className="today-table">
        <TabSections sections={view?.runs?.sections ?? NOT_READ} context={context} />
      </div>
    </div>
  );
}

function chips(view: ServiceView | undefined): TabChip[] {
  if (!view?.runs) return [];
  const { blocked, other, atLeast } = view.runs.chip;
  const reds: Pick<TabChip, "figure" | "at">[] =
    atLeast && other
      ? [
          { figure: `${blocked}`, at: "wide" },
          { figure: `${blocked}+`, at: "narrow" },
        ]
      : [{ figure: `${blocked}${atLeast ? "+" : ""}` }];
  return [
    ...(blocked ? reds.map((chip) => ({ tone: "bad" as const, word: "failed", ...chip })) : []),
    ...(other ? [{ figure: `${other}${atLeast ? "+" : ""}`, word: "failed" }] : []),
  ];
}

export const runsTab: ServiceTab = {
  id: "runs",
  label: "Runs",
  count: ({ id, snapshot }) => {
    const chip = snapshot.services?.find(({ service }) => service === id)?.view?.runs?.chip;
    if (!chip) return null;
    const total = chip.blocked + chip.other;
    if (!chip.atLeast) return total;
    return total ? `${total}+` : null;
  },
  chips: ({ view }) => chips(view),
  partial: ({ view }) => view?.runs?.chip.atLeast ?? true,
  Panel: Runs,
};
