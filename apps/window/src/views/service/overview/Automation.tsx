// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useNow } from "../../../components/evidence/useNow.js";
import { type OverviewSectionProps, SectionRows } from "./SectionRows.js";

const dueAt = ({ due }: { due?: string | undefined }) => (due ? Date.parse(due) : Infinity);

/** What runs and what is scheduled; a scheduled row goes once its time has passed here. */
export function Automation({ view, context }: OverviewSectionProps) {
  const section = view.overview.sections.find(({ id }) => id === "moving");
  const next = Math.min(
    ...(section?.rows ?? []).map(dueAt).filter((due) => Number.isFinite(due) && due > Date.now()),
  );
  const now = useNow(60_000, Number.isFinite(next) ? next : undefined);
  if (!section) return null;
  const rows = section.rows.filter((row) => dueAt(row) > now);
  if (!rows.length) return null;
  const sections = view.overview.sections.map((own) => (own === section ? { ...own, rows } : own));
  return (
    <SectionRows
      id="moving"
      view={{ ...view, overview: { ...view.overview, sections } }}
      context={context}
    />
  );
}
