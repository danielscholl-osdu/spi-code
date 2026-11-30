// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceSection, ServiceView } from "@spi-code/contracts";
import { evidenceLink, openEvidence } from "../../../app/navigation.js";
import { Icon } from "../../../components/icons/Icon.js";
import { clockTime } from "../../../time.js";
import { Section } from "../../today/parts.js";
import { type RowContext, ServiceRowView } from "../Row.js";

export type OverviewSectionProps = {
  view: ServiceView;
  context: RowContext;
};

export function HeldBand({ held }: { held: NonNullable<ServiceSection["held"]> }) {
  return (
    <p className="service-held">
      <a
        className="today-gap"
        href={evidenceLink(null)}
        aria-label={`${held.text}. Opens Evidence for the whole sweep`}
        onClick={(event) => {
          event.preventDefault();
          openEvidence(null);
        }}
      >
        <Icon name="alert" size={14} stroke={2} />
      </a>
      {held.text}
      {held.at && ` · Showing the read from ${clockTime(held.at, { hint: false })}`}
    </p>
  );
}

/** One of core's sections; the rows an older read held come last, under their band. */
export function SectionRows({
  id,
  view,
  context,
}: OverviewSectionProps & { id: ServiceSection["id"] }) {
  const { sections } = view.overview;
  const section = sections.find((entry) => entry.id === id);
  if (!section) return null;
  const rows = (held: boolean) =>
    section.rows
      .filter((row) => !!row.held === held)
      .map((row) => <ServiceRowView key={row.id} row={row} context={context} />);
  return (
    <Section
      id={section.id}
      label={section.label}
      head={section === sections[0]}
      live={section.rows.some(({ tone }) => tone === "work")}
    >
      {rows(false)}
      {section.held && <HeldBand held={section.held} />}
      {rows(true)}
    </Section>
  );
}
