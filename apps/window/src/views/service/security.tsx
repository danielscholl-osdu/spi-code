// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { countText } from "../today/counts.js";
import type { RowContext } from "./Row.js";
import { type TabSectionData, TabSections } from "./TabSection.js";
import type { ServiceTab, TabProps } from "./tabs.js";

const NOT_READ: readonly TabSectionData[] = [
  { id: "spi", label: "Security alerts", gap: "what this saved sweep covered", rows: [] },
];

/** Every open alert, by whether it ships and whose code it is in. */
function Security({ id, view, snapshot, row: open, focus }: TabProps) {
  const sections = view?.security?.sections ?? NOT_READ;
  const context: RowContext = { id, snapshot, tab: "security", open, focus };
  return (
    <div className="service-overview service-security">
      {sections.length === 0 && <p className="service-none">No open alerts.</p>}
      <div className="today-table">
        <TabSections sections={sections} context={context} />
      </div>
    </div>
  );
}

export const SECURITY_TAB: ServiceTab = {
  id: "security",
  label: "Security",
  figures: ({ view }) => {
    const { open, tone } = view?.security?.chip ?? {};
    return {
      chips: open?.n
        ? [
            {
              ...(tone ? { tone } : {}),
              figure: countText(open),
              word: "open in shipped code",
              bare: true,
            },
          ]
        : [],
      partial: open?.atLeast ?? true,
    };
  },
  Panel: Security,
};
