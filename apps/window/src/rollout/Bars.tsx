// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutBar, RolloutBarState } from "@spi-code/contracts";
import { type CSSProperties, type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { Icon, type IconName } from "../components/icons/Icon.js";
import { sameServices } from "./act.js";

const LEAST_BAR = 18;

const MARKS: Partial<Record<RolloutBarState, IconName>> = {
  "not-read": "question",
  done: "tick",
  approved: "thumbsUp",
  "to-approve": "equal",
  different: "equalNot",
  failed: "bang",
  blocked: "x",
  waiting: "pause",
  stuck: "ellipsis",
  "taken-out": "undo",
};

/** The counts' order: what needs a person first. */
const ORDER: readonly RolloutBarState[] = [
  "failed",
  "stuck",
  "blocked",
  "different",
  "waiting",
  "taken-out",
  "done",
  "merging",
  "approved",
  "to-approve",
  "checking",
  "unsent",
  "not-read",
];

/** How full a running bar is: Checking rises through the lower half, Merging through the upper. */
function level({ state, slow, progress = 0.2 }: RolloutBar): string | undefined {
  const at = slow ? 0.9 : progress;
  if (state === "checking") return `${Math.round(14 + at * 34)}%`;
  if (state === "merging") return `${Math.round(56 + at * 38)}%`;
  return undefined;
}

/** One row while each bar has room, else two. */
function useColumns(count: number) {
  const box = useRef<HTMLDivElement>(null);
  const [two, setTwo] = useState(false);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const fit = () => {
      const width = element.clientWidth;
      const gap = Math.min(8, Math.max(4, width * 0.0075));
      setTwo(width > 0 && (width - (count - 1) * gap) / count < LEAST_BAR);
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, [count]);
  return { box, rows: two ? 2 : 1, columns: Math.max(1, two ? Math.ceil(count / 2) : count) };
}

export const barId = (service: string) => `rollout-bar-${service}`;

export function Bars({
  bars,
  selected,
  opening,
  onPick,
}: {
  bars: readonly RolloutBar[];
  selected: readonly string[];
  /** Before the first read, when no mark says anything. */
  opening: boolean;
  onPick(services: string[]): void;
}) {
  const { box, rows, columns } = useColumns(bars.length);
  const [reached, setReached] = useState<string>();
  const [named, setNamed] = useState<{ service: string; at: number; top: number } | null>(null);
  const stop = [reached, selected[0], bars[0]?.service].find((service) =>
    bars.some((bar) => bar.service === service),
  );
  const name = (service: string, element: HTMLElement) =>
    setNamed({
      service,
      at: element.offsetLeft + element.offsetWidth / 2,
      top: element.offsetTop,
    });
  const steer = (event: KeyboardEvent, index: number) => {
    const to = {
      ArrowLeft: (index + bars.length - 1) % bars.length,
      ArrowRight: (index + 1) % bars.length,
      Home: 0,
      End: bars.length - 1,
    }[event.key];
    const service = to === undefined ? undefined : bars[to]?.service;
    if (service === undefined || event.altKey || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    document.getElementById(barId(service))?.focus();
  };
  const tip = named && bars.find(({ service }) => service === named.service);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would draw a form
    <div
      ref={box}
      className="rp-bars"
      role="group"
      aria-label="Forks"
      data-rows={rows}
      style={{ "--columns": columns } as CSSProperties}
    >
      {bars.map((bar, index) => {
        const { service, state, word, slow } = bar;
        const mark = slow ? "clock" : opening ? undefined : MARKS[state];
        return (
          <button
            key={service}
            id={barId(service)}
            type="button"
            className="rp-bar"
            data-state={state}
            data-slow={slow || undefined}
            aria-label={`${service}, ${word}`}
            aria-pressed={selected.includes(service)}
            tabIndex={service === stop ? 0 : -1}
            style={{ "--level": level(bar) } as CSSProperties}
            onClick={() => onPick([service])}
            onKeyDown={(event) => steer(event, index)}
            onPointerEnter={(event) => name(service, event.currentTarget)}
            onPointerLeave={() => setNamed(null)}
            onFocus={(event) => {
              setReached(service);
              name(service, event.currentTarget);
            }}
            onBlur={() => setNamed(null)}
          >
            {mark && <Icon name={mark} size={17} stroke={2.5} />}
          </button>
        );
      })}
      {named && tip && (
        <span
          className="rp-tip"
          aria-hidden="true"
          style={{ left: `clamp(56px, ${named.at}px, 100% - 56px)`, top: named.top - 6 }}
        >
          {tip.service} · {tip.word}
        </span>
      )}
    </div>
  );
}

/** A count for each state present; one selects every fork in it. */
export function Counts({
  bars,
  selected,
  onPick,
}: {
  bars: readonly RolloutBar[];
  selected: readonly string[];
  onPick(services: string[]): void;
}) {
  const groups = new Map<string, RolloutBar[]>();
  for (const bar of bars) groups.set(bar.word, [...(groups.get(bar.word) ?? []), bar]);
  const place = ([first]: RolloutBar[]) =>
    first ? (first.slow ? ORDER.indexOf("waiting") - 0.5 : ORDER.indexOf(first.state)) : 0;
  return (
    <div className="rp-counts">
      {[...groups]
        .sort(([, a], [, b]) => place(a) - place(b))
        .map(([word, members]) => {
          const services = members.map(({ service }) => service);
          return (
            <button
              key={word}
              type="button"
              className="rp-count"
              aria-pressed={sameServices(selected, services)}
              onClick={() => onPick(services)}
            >
              <span
                className="rp-swatch"
                data-state={members[0]?.state}
                data-slow={members[0]?.slow || undefined}
                aria-hidden="true"
              />
              <b>{members.length}</b> {word}
            </button>
          );
        })}
    </div>
  );
}
