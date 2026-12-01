// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow } from "@spi-code/contracts";
import { useNow } from "../../../components/evidence/useNow.js";
import { type OverviewSectionProps, SectionRows } from "./SectionRows.js";

const dueAt = ({ due }: { due?: string | undefined }) => (due ? Date.parse(due) : Infinity);

/** The rows whose scheduled time has not passed here; one the tab keeps has its place without it. */
export function useScheduled(
  rows: readonly ServiceRow[],
  keeps: (row: ServiceRow) => boolean = () => false,
): ServiceRow[] {
  const next = Math.min(
    ...rows.map(dueAt).filter((due) => Number.isFinite(due) && due > Date.now()),
  );
  const now = useNow(60_000, Number.isFinite(next) ? next : undefined);
  return rows.flatMap((row) => {
    if (dueAt(row) > now) return row;
    const { due: _, ...rest } = row;
    return keeps(row) ? rest : [];
  });
}

/** What runs and what is scheduled; a scheduled row goes once its time has passed here. */
export function Automation({ view, context }: OverviewSectionProps) {
  const section = view.overview.sections.find(({ id }) => id === "moving");
  const rows = useScheduled(section?.rows ?? []);
  if (!section || !rows.length) return null;
  const sections = view.overview.sections.map((own) => (own === section ? { ...own, rows } : own));
  return (
    <SectionRows
      id="moving"
      view={{ ...view, overview: { ...view.overview, sections } }}
      context={context}
    />
  );
}
