// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceRow } from "@spi-code/contracts";
import { shown } from "../upstream/words.js";
import { useScheduled } from "./overview/Automation.js";
import { Pending } from "./Pending.js";
import type { RowContext } from "./Row.js";
import { type TabSectionData, TabSections } from "./TabSection.js";
import type { ServiceTab, TabFigures, TabProps } from "./tabs.js";

const NOT_READ: readonly TabSectionData[] = [
  { id: "open", label: "Upstream", gap: "what this saved sweep covered", rows: [] },
];

/** The scheduled sync that holds queued commits, not only a link to the pull request that does. */
const ownsCommits = ({ id, groups }: ServiceRow) =>
  id.startsWith("automation:sync:") && !!groups?.some((group) => group.id !== "queued");

/** The Upstream place for this fork, with Overview's rows for the sync. */
function Upstream({ id, view, snapshot, row: open, focus }: TabProps) {
  const context: RowContext = { id, snapshot, tab: "upstream", open, focus };
  const page = view?.sync?.sections ?? NOT_READ;
  const rows = useScheduled(
    page.find((section) => section.id === "moving")?.rows ?? [],
    ownsCommits,
  );
  const sections = page.flatMap((section) => {
    if (section.id !== "moving") return section;
    return rows.length || section.held ? { ...section, rows } : [];
  });
  const acts = sections.filter((section) => section.id === "blocked" || section.id === "waiting");
  return (
    <div className="service-overview service-upstream">
      {sections.length === 0 && <p className="service-none">Nothing upstream.</p>}
      <div className="today-table">
        <TabSections sections={acts} context={context} />
        <Pending snapshot={snapshot} id={id} forge="gitlab" />
        <TabSections
          sections={sections.slice(acts.length)}
          head={acts.length === 0}
          context={context}
        />
      </div>
    </div>
  );
}

function figures({ view }: Pick<TabProps, "view">): TabFigures {
  const chip = view?.sync?.chip;
  if (!chip) return { chips: [], partial: true };
  const acts = [
    { tone: "bad" as const, count: chip.blocked, word: "blocked" },
    { tone: "warn" as const, count: chip.todo, word: "to do" },
  ];
  const lead = acts.some(({ count }) => count.n)
    ? acts.map((act) => ({ ...act, shown: act.count.n > 0 }))
    : [
        {
          count: chip.queued,
          word: "queued outside a pull request",
          shown: chip.queued.n > 0 || chip.queued.atLeast,
        },
      ];
  return {
    chips: lead
      .filter((entry) => entry.shown)
      .map(({ count, shown: _, ...rest }) => ({ ...rest, figure: shown(count), bare: true })),
    partial: [...acts, ...lead].some(({ count }) => count.atLeast),
  };
}

export const UPSTREAM_TAB: ServiceTab = {
  id: "upstream",
  label: "Upstream",
  figures,
  Panel: Upstream,
};
