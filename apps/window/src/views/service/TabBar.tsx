// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Icon } from "../../components/icons/Icon.js";
import { useStickyRow } from "../../components/tabs/useStickyRow.js";
import { useTabStrip } from "../../components/tabs/useTabStrip.js";
import { AskButton } from "../../threads/AskButton.js";
import { type ServiceTab, TABS, type TabFigures, type TabProps } from "./tabs.js";

type ChipProps = Omit<TabProps, "row" | "focus" | "tab">;

export function Figures({ chips, partial }: TabFigures) {
  return (
    <>
      {chips.map(({ tone, figure, word, bare, at }) => (
        <span
          key={`${tone} ${word} ${at}`}
          className="service-tab-count"
          data-tone={tone}
          data-at={at}
          title={`${figure} ${word}`}
        >
          {figure}
          {!bare && <span className="service-tab-word"> {word}</span>}
        </span>
      ))}
      {partial && (
        <span className="service-tab-gap" role="img" aria-label="Not read" title="Not read">
          <Icon name="alert" size={12} stroke={2} />
        </span>
      )}
    </>
  );
}

function Chips({ tab, props }: { tab: ServiceTab; props: ChipProps }) {
  const figures = tab.figures?.(props) ?? {
    chips: tab.chips?.(props) ?? [],
    partial: !!tab.partial?.(props),
  };
  const count = tab.figures || tab.chips ? 0 : tab.count?.(props);
  const unread = count === null || tab.held?.(props);
  return (
    <>
      <Figures {...figures} />
      {unread ? (
        <span className="service-tab-count" data-unread="" title="Not read">
          {typeof count === "number" ? `${count} ⌀` : "⌀"}
        </span>
      ) : (
        !!count && (
          <span className="service-tab-count" data-tone={tab.tone?.(props)}>
            {count}
          </span>
        )
      )}
    </>
  );
}

/** The page's tabs, then New thread in the fork; when the tabs overflow the bar fades at that edge and keeps the selected one in view. */
export function TabBar({
  ids,
  active,
  props,
  onTab,
}: {
  ids: string;
  active: ServiceTab;
  props: ChipProps;
  onTab(id: string): void;
}) {
  const bar = useTabStrip<HTMLDivElement>(active.id);
  const row = useStickyRow<HTMLDivElement>();
  return (
    <div ref={row} className="service-tabrow">
      <div ref={bar} className="service-tabs" role="tablist" aria-label={`${props.id} tabs`}>
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`${ids}-${tab.id}`}
            className="service-tab"
            data-tab={tab.id}
            aria-selected={tab === active}
            aria-controls={`${ids}-panel`}
            onClick={() => onTab(tab.id)}
          >
            {tab.label}
            <Chips tab={tab} props={props} />
          </button>
        ))}
      </div>
      <AskButton scope={props.id} />
    </div>
  );
}
