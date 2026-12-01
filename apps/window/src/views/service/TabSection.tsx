// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceView } from "@spi-code/contracts";
import { Fragment, type ReactNode } from "react";
import { countText } from "../today/counts.js";
import { GapMark } from "../today/marks.js";
import { Section } from "../today/parts.js";
import { Window } from "../upstream/Rows.js";
import { HeldBand } from "./overview/SectionRows.js";
import { type RowContext, ServiceRowView } from "./Row.js";

export type TabSectionData = NonNullable<ServiceView["runs"]>["sections"][number];

const windowWords = ({ id, window }: TabSectionData) => {
  if (id === "history")
    return window === "24h" || window === "14d"
      ? `Everything that finished in the last ${window === "24h" ? "24 hours" : "14 days"} was read`
      : `Everything that finished was read back ${window}; older was not`;
  if (id === "synced")
    return window === "14d"
      ? "Every sync merged in the last 14 days was read"
      : `Every merged sync was read back ${window}; older was not`;
  return window === "14d"
    ? "Every strip was read back 14 days"
    : `The oldest run held is ${window} old; older runs were not read`;
};

/** One section of a tab; a group an older read held is under its band, last unless it leads some of the rows. */
export function TabSection({
  section,
  head,
  context,
}: {
  section: TabSectionData;
  head: boolean;
  context: RowContext;
}) {
  const { id, label, count, window, gap, rows, held = [] } = section;
  const drawn = (shown: TabSectionData["rows"]): ReactNode[] =>
    shown.map((row) => <ServiceRowView key={row.id} row={row} context={context} />);
  const ends = held.map(({ after = rows.length }) => after);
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
      live={rows.some(({ tone }) => tone === "work")}
      aside={
        <>
          {count && <span>{countText(count)}</span>}
          {gap && <GapMark what={gap} />}
          {window && <Window length={window} words={windowWords(section)} />}
        </>
      }
    >
      {held.map((group, at) => (
        <Fragment key={`${ends[at]}:${group.text}`}>
          {drawn(rows.slice(ends[at - 1] ?? 0, ends[at]))}
          <HeldBand held={group} />
          {drawn(group.rows)}
          {(ends[at] ?? 0) < rows.length && <hr className="service-held-end" />}
        </Fragment>
      ))}
      {drawn(rows.slice(ends.at(-1) ?? 0))}
    </Section>
  );
}

/** A tab's sections under Today's columns. */
export function TabSections({
  sections,
  head = true,
  context,
}: {
  sections: readonly TabSectionData[];
  /** The columns' names are on the first one. */
  head?: boolean;
  context: RowContext;
}) {
  return sections.map((section, at) => (
    <TabSection key={section.id} section={section} head={head && at === 0} context={context} />
  ));
}
