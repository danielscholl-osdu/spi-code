// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { EnvActivitySegment, EnvEvent, Environment } from "@spi-code/contracts";
import type { ComponentProps } from "react";
import type { OpenSelection } from "../../app/navigation.js";
import { borrowInRange } from "./borrows.js";
import { missedIn, within } from "./range.js";
import { eventWhen, fixed, pctOf, span, TRACK_PX } from "./timeline.js";

export const IDLE_LABEL_SHARE = 1 / 8;

/** In 7 days, a hold this long or longer keeps its length beside a band too narrow to hold it. */
const HOUR_MS = 3_600_000;

/** What an older snapshot may still send for a borrow: all of it draws as borrowed. */
const BORROWED: ReadonlySet<EnvActivitySegment["kind"]> = new Set([
  "borrowed",
  "overlap",
  "estimated",
]);

export function activityView(env: Environment, from: number, to: number) {
  const { activity } = env;
  if (!activity) return undefined;
  const { words } = activity;
  const states = env.words?.states;
  const range = { from, to };
  const now = Date.parse(env.to);
  const borrows = env.borrows?.filter((borrow) => borrowInRange(borrow, from, to)) ?? [];
  const segments = activity.segments.flatMap((segment) => {
    const start = Math.max(from, Date.parse(segment.start));
    const end = Math.min(to, Date.parse(segment.end));
    return end > start ? [{ segment, start, end }] : [];
  });
  const holds =
    env.lanes
      .find(({ id }) => id === "holds")
      ?.events.filter((event) => within(range, event.start, event.end, now))
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start)) ?? [];
  const runs = env.lanes.filter(({ id }) => id !== "holds");
  const events = runs.flatMap(({ events }) =>
    events.filter(({ start, end }) => within(range, start, end, now)),
  );
  const legend = (
    [
      [
        "ok",
        states?.ok ?? "",
        events.some(({ state }) => state === "ok") ||
          borrows.some(({ result }) => result === "green"),
      ],
      [
        "failed",
        states?.failed ?? "",
        events.some(({ state }) => state === "failed") ||
          borrows.some(({ result }) => result === "failed"),
      ],
      [
        "running",
        states?.running ?? "",
        events.some(({ state }) => state === "running") ||
          borrows.some(({ result }) => result === "running"),
      ],
      ["cancelled", states?.cancelled ?? "", events.some(({ state }) => state === "cancelled")],
      ["borrowed", words.borrowed, segments.some(({ segment }) => BORROWED.has(segment.kind))],
      ["maintenance", words.maintenance, holds.length > 0],
      ["missed", words.missed, runs.some((lane) => missedIn(lane, range, now).length > 0)],
      ["byHand", words.byHand, events.some(({ byHand }) => byHand)],
    ] as const
  ).filter(([, , shown]) => shown);
  return { label: activity.label, words, place: env.words, segments, holds, legend };
}

/** What a small label draws at the track's narrowest: about 6 px a character and its padding. */
const drawnWidth = (text: string) => ((text.length * 6 + 8) / TRACK_PX) * 100;

/** Where each hold's length goes: in its band or beside it, and nowhere when it would cover another label. */
export function holdLabels(
  view: Pick<ActivityView, "segments" | "holds" | "words">,
  { from, to, week }: { from: number; to: number; week?: boolean | undefined },
): Map<string, "inside" | "after" | "before"> {
  const pct = (at: number) => pctOf(at, from, to);
  const taken = view.segments.flatMap(({ segment, start, end }): [number, number][] => {
    const text = segment.kind === "idle" ? idleLabel(view.words, start, end, to - from) : undefined;
    if (!text) return [];
    const middle = pct((start + end) / 2);
    const half = drawnWidth(text) / 2;
    return [[middle - half, middle + half]];
  });
  const placed = new Map<string, "inside" | "after" | "before">();
  for (const event of view.holds) {
    const start = Date.parse(event.start);
    const end = event.end ? Date.parse(event.end) : to;
    const text = holdLabel(event, from);
    const room = ((text.length * 7) / TRACK_PX) * 100;
    if (pct(end) - pct(start) >= room) {
      placed.set(event.id, "inside");
      taken.push([pct(start), pct(end)]);
      continue;
    }
    if (week && end - start < HOUR_MS) continue;
    const side = pct(end) + room > 100 ? "before" : "after";
    const width = drawnWidth(text);
    const [left, right] =
      side === "after" ? [pct(end), pct(end) + width] : [pct(start) - width, pct(start)];
    if (taken.some(([l, r]) => left < r && right > l)) continue;
    placed.set(event.id, side);
    taken.push([left, right]);
  }
  return placed;
}

const holdLabel = (event: EnvEvent, from: number) =>
  `${Date.parse(event.start) < from ? "\u2039 " : ""}${event.label}`;

const idleLabel = (words: ActivityView["words"], start: number, end: number, range: number) =>
  end - start > range * IDLE_LABEL_SHARE ? `${words.idle} ${span(end - start)}` : undefined;

type ActivityView = NonNullable<ReturnType<typeof activityView>>;

export function ActivityLegend({ view }: { view: ActivityView }) {
  if (!view.legend.length) return null;
  return (
    <div className="env-legend">
      {view.legend.map(([mark, label]) => (
        <span key={mark} data-legend={mark}>
          <i className="env-activity-mark" data-mark={mark} aria-hidden="true" />
          {label}
        </span>
      ))}
    </div>
  );
}

export function ActivityRow({
  view,
  from,
  to,
  opener,
  week,
}: {
  view: ActivityView;
  from: number;
  to: number;
  opener: (selection: OpenSelection) => ComponentProps<"button">;
  week?: boolean | undefined;
}) {
  const pct = (at: number) => pctOf(at, from, to);
  const band = (start: number, end: number) => ({
    left: `min(${fixed(pct(start))}%, calc(100% - 3px))`,
    width: `${fixed(pct(end) - pct(start))}%`,
  });
  const now = new Date(to);
  const placements = holdLabels(view, { from, to, week });
  return (
    <div className="env-row env-activity">
      <div className="env-lane-label">{view.label}</div>
      <div className="env-track">
        {view.segments.map(({ segment, start, end }) => {
          const { kind, title } = segment;
          if (kind === "idle") {
            const text = idleLabel(view.words, start, end, to - from);
            return text ? (
              <span
                className="env-idle-label"
                key={segment.start}
                style={{ left: `${fixed(pct((start + end) / 2))}%` }}
              >
                {text}
              </span>
            ) : null;
          }
          if (kind === "maintenance") return null;
          const text = `${title} · ${eventWhen(segment, now, view.place)}`;
          return (
            <button
              type="button"
              className="env-activity-mark"
              data-mark="borrowed"
              key={segment.start}
              aria-label={text}
              style={band(start, end)}
              {...opener({ kind: "activity", id: segment.start })}
            />
          );
        })}
        {view.holds.map((event: EnvEvent) => {
          const start = Date.parse(event.start);
          const end = event.end ? Date.parse(event.end) : to;
          const label = holdLabel(event, from);
          const placement = placements.get(event.id);
          const id = `holds:${event.id}`;
          return (
            <button
              type="button"
              className={`env-activity-mark${event.end ? "" : " open"}`}
              data-mark="maintenance"
              key={id}
              data-event={id}
              data-inspect={event.inspect}
              style={band(start, end)}
              aria-label={`${view.words.held} ${event.label}, ${eventWhen(event, now, view.place)}`}
              {...opener({ kind: "event", id })}
            >
              {placement && (
                <span className="env-hold-label" data-placement={placement}>
                  {label}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
