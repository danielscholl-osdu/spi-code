// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceView } from "@spi-code/contracts";
import { navigate } from "../../app/navigation.js";
import { GapMark } from "../today/marks.js";
import { Section } from "../today/parts.js";
import { Window } from "../upstream/Rows.js";
import { HeldBand } from "./overview/SectionRows.js";
import { type RowContext, ServiceRowView } from "./Row.js";
import type { ServiceTab, TabChip, TabProps } from "./tabs.js";

type RunsSection = NonNullable<ServiceView["runs"]>["sections"][number];

const NOT_READ: readonly RunsSection[] = [
  { id: "workflows", label: "Workflows", gap: "workflows", rows: [] },
];

const windowWords = (length: string) =>
  length === "14d"
    ? "Every strip was read back 14 days"
    : `The oldest run held is ${length} old; older runs were not read`;

function RunsSectionView({
  section: { id, label, window, gap, rows, held = [] },
  head,
  context,
}: {
  section: RunsSection;
  head: boolean;
  context: RowContext;
}) {
  const drawn = (shown: RunsSection["rows"]) =>
    shown.map((row) => <ServiceRowView key={row.id} row={row} context={context} />);
  if (rows.length === 0 && held.length === 0)
    return (
      <div className="yours-section" data-section={id}>
        <div className="yours-head">
          <h2>
            {gap && <GapMark what={gap} />}
            {label} not read
          </h2>
        </div>
      </div>
    );
  return (
    <Section
      id={id}
      label={label}
      head={head}
      aside={
        <>
          {gap && <GapMark what={gap} />}
          {window && <Window length={window} words={windowWords(window)} />}
        </>
      }
    >
      {drawn(rows)}
      {held.map((group) => [<HeldBand key={group.at ?? ""} held={group} />, ...drawn(group.rows)])}
    </Section>
  );
}

function Runs({ id, view, snapshot, row: open, focus }: TabProps) {
  const toggle = (row: string | undefined) =>
    navigate({ kind: "service", id, tab: "runs", ...(row ? { row } : {}) });
  const context: RowContext = { id, snapshot, tab: "runs", open, focus, toggle };
  const sections = view?.runs?.sections ?? NOT_READ;
  return (
    <div className="service-overview service-runs">
      <div className="today-table">
        {sections.map((section, at) => (
          <RunsSectionView key={section.id} section={section} head={at === 0} context={context} />
        ))}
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
  partial: ({ view }) => !!view && (view.runs?.chip.atLeast ?? true),
  Panel: Runs,
};
