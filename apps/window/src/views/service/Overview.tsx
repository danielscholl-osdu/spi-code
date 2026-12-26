// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Automation } from "./overview/Automation.js";
import { Blocked } from "./overview/Blocked.js";
import { OverviewCalm } from "./overview/OverviewCalm.js";
import { Todo } from "./overview/Todo.js";
import { Pending } from "./Pending.js";
import type { RowContext } from "./Row.js";
import { TabSections } from "./TabSection.js";
import type { TabProps } from "./tabs.js";
import { SAVED_AFTER } from "./work.logic.js";

/** The fork's rows under Today's columns: what needs someone, what runs and what waits. */
export function Overview(props: TabProps) {
  const { id, view, snapshot, row: open, focus } = props;
  const context: RowContext = { id, snapshot, tab: "overview", open, focus };
  return (
    <div className="service-overview">
      {view ? (
        <div className="today-table">
          <OverviewCalm {...props} calm={view.overview.calm} />
          <Blocked view={view} context={context} />
          <Todo view={view} context={context} />
          <Pending snapshot={snapshot} id={id} />
          <Automation view={view} context={context} />
          <TabSections
            sections={(view.overview.after ?? SAVED_AFTER).filter(({ id }) => id !== "history")}
            head={view.overview.sections.length === 0}
            context={context}
          />
        </div>
      ) : (
        <>
          <p className="service-quiet" data-quiet="unread">
            ⌀ This fork's rows were not read.
          </p>
          <div className="today-table">
            <Pending snapshot={snapshot} id={id} />
          </div>
        </>
      )}
    </div>
  );
}
