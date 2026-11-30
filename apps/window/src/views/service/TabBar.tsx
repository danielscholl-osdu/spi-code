// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { useEffect, useRef } from "react";
import { Icon } from "../../components/icons/Icon.js";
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

/** The page's tabs; when they overflow the bar fades at that edge and keeps the selected one in view. */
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
  const bar = useRef<HTMLDivElement>(null);
  const reveal = () => {
    const strip = bar.current;
    const tab = (
      strip?.querySelector(':focus[role="tab"]') ?? strip?.querySelector('[aria-selected="true"]')
    )?.getBoundingClientRect();
    if (!strip || !tab) return;
    const { left, right } = strip.getBoundingClientRect();
    strip.scrollLeft += Math.min(0, tab.left - left) + Math.max(0, tab.right - right);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: reveal reads only the strip
  useEffect(() => {
    const strip = bar.current;
    if (!strip || typeof ResizeObserver === "undefined") return;
    const mark = () => {
      const left = strip.scrollWidth - strip.clientWidth - strip.scrollLeft;
      strip.toggleAttribute("data-more-before", strip.scrollLeft > 1);
      strip.toggleAttribute("data-more-after", left > 1);
    };
    const observer = new ResizeObserver(() => {
      reveal();
      mark();
    });
    observer.observe(strip);
    strip.addEventListener("scroll", mark, { passive: true });
    return () => {
      observer.disconnect();
      strip.removeEventListener("scroll", mark);
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a newly selected tab scrolls into the bar's view
  useEffect(reveal, [active.id]);
  return (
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
  );
}
