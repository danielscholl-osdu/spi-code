// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { PendingRequests } from "../../threads/PendingRequests.js";
import { GapMark } from "../today/marks.js";
import { ItemLink } from "../upstream/Rows.js";
import type { RowContext } from "./Row.js";
import { TabSections } from "./TabSection.js";
import type { ServiceTab, TabProps } from "./tabs.js";
import { workChips, workCount, workPage, workPartial } from "./work.logic.js";

/** Every open request in one section, then what merged or closed. */
function Work({ id, home, snapshot, row, tab, focus }: TabProps) {
  const page = workPage({ id, snapshot });
  const context: RowContext = {
    id,
    snapshot,
    tab: "pulls",
    open: row && `${tab === "issues" ? "issues" : "pulls"}:${row}`,
    focus,
  };
  const sections = page?.sections ?? [];
  const at = sections.findIndex((section) => ["can-wait", "history"].includes(section.id));
  const split = at < 0 ? sections.length : at;
  const acts = sections.slice(0, split).filter((section) => section.id !== "moving");
  const rest = sections.slice(acts.length);
  return (
    <div className="service-overview service-work">
      {page ? (
        <div className="today-table">
          <TabSections sections={acts} context={context} />
          <PendingRequests sweep={snapshot} scope={id} forge="github" />
          <TabSections sections={rest} head={acts.length === 0} context={context} />
        </div>
      ) : (
        <div className="yours-section" data-section="can-wait">
          <div className="yours-head">
            <h2>
              <GapMark what={`${id}'s pull requests and issues`} />
              PRs and issues not read
            </h2>
          </div>
          <PendingRequests sweep={snapshot} scope={id} forge="github" />
        </div>
      )}
      <p className="service-foot">
        <ItemLink
          link={{
            kind: "other",
            label: "All issues",
            url: `https://github.com/${home.repo}/issues`,
          }}
        />
      </p>
    </div>
  );
}

export const workTab: ServiceTab = {
  id: "pulls",
  also: ["issues"],
  label: "PRs and issues",
  count: workCount,
  chips: workChips,
  partial: workPartial,
  Panel: Work,
};
