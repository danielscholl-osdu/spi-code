// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { Fragment, type MouseEvent } from "react";
import type { FleetCells, FlowCell } from "./fleet.js";
import { GapMark, Tile } from "./marks.js";
import "./fleet-flow.css";

const follow = (open: () => void) => (event: MouseEvent) => {
  event.preventDefault();
  open();
};

/** A cell of Today's flow, or of a place that draws the same boxes under its own ids. */
export type BoxCell = Omit<FlowCell, "id"> & { id: string };

function Hit({ cell }: { cell: BoxCell }) {
  if (!cell.open) return null;
  const value =
    cell.unknown && cell.value === "?"
      ? (cell.unknownWords?.trim() ?? "Not read")
      : `${cell.value}${cell.spoken ?? ""}`;
  const name = [cell.label, value, cell.more, cell.sub, cell.fresh]
    .filter(Boolean)
    .join(", ")
    .replace(", · ", ", ");
  const shared = { className: "fleet-hit", title: cell.title, "aria-label": name };
  return cell.filter || cell.pressed !== undefined ? (
    <button type="button" {...shared} aria-pressed={cell.pressed ?? false} onClick={cell.open} />
  ) : (
    <a {...shared} href={cell.href} onClick={follow(cell.open)} />
  );
}

export function Cell({ cell, as }: { cell: BoxCell; as: "station" | "door" }) {
  const hidden = cell.open ? { "aria-hidden": true as const } : {};
  const className = [
    "fleet-cell",
    cell.boxed && "fleet-cell--boxed",
    cell.sub && "fleet-cell--sub",
    cell.unknown && "fleet-cell--unknown",
  ]
    .filter(Boolean)
    .join(" ");
  const value = cell.value.replace(/^(\S+) /, "$1\u00a0");
  return (
    <span className={cell.boxed ? "fleet-cellwrap fleet-cellwrap--boxed" : "fleet-cellwrap"}>
      <span
        className={className}
        {...{ [`data-${as}`]: cell.id }}
        data-tone={cell.tone}
        data-target={cell.target}
        data-new={cell.fresh ? "" : undefined}
        {...(cell.open ? {} : { title: cell.title })}
      >
        <Hit cell={cell} />
        <Tile icon={cell.icon} tone={cell.tone} />
        <span className="fleet-label">
          <span {...hidden}>{cell.label}</span>
          {cell.gap && <GapMark what={cell.gap.text} selection={cell.gap.selection} />}
        </span>
        <span className="fleet-value" {...hidden}>
          {value}
          {cell.unknown && cell.value === "?" && (
            <span className="visually-hidden">{cell.unknownWords ?? " not read"}</span>
          )}
          {cell.spoken && <span className="visually-hidden">{cell.spoken}</span>}
          {cell.more && " "}
          {cell.more && <span className="fleet-more">{cell.more.replace(/ /g, "\u00a0")}</span>}
        </span>
        {cell.sub && (
          <span className="fleet-sub" {...hidden}>
            {cell.parts?.map((part, at) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a part is its place in the line
              <Fragment key={at}>
                {at > 0 && <wbr />}
                {at > 0 ? ` · ${part}` : part}
              </Fragment>
            )) ?? cell.sub}
          </span>
        )}
      </span>
    </span>
  );
}

export const Track = () => (
  <span className="fleet-track" aria-hidden="true">
    <span className="fleet-arrow" />
  </span>
);

export function FleetFlow({ cells }: { cells: FleetCells }) {
  return (
    <div className="fleet">
      {/* biome-ignore lint/a11y/useSemanticElements: a grid of stations, not form controls a fieldset would group */}
      <div className="fleet-flow" role="group" aria-label={cells.label}>
        <div className="fleet-lanes">
          <div className="fleet-lane fleet-lane--stations">
            {cells.stations.map((cell) => (
              <span key={cell.id} className="fleet-slot">
                <Cell cell={cell} as="station" />
                <Track />
              </span>
            ))}
          </div>
          <div className="fleet-lane fleet-lane--doors">
            <span className="fleet-legend">Direct to main</span>
            {cells.doors.map((cell, at) => (
              <span key={cell.id} className="fleet-slot">
                <Cell cell={cell} as="door" />
                {at === cells.doors.length - 1 && <Track />}
              </span>
            ))}
          </div>
          <span className="fleet-rail" aria-hidden="true" />
        </div>
        <div className="fleet-dest">
          <span className="fleet-join" aria-hidden="true">
            <span className="fleet-turn">
              <span className="fleet-down">
                <span className="fleet-arrow" />
              </span>
            </span>
          </span>
          <span className="fleet-slot">
            <Cell cell={cells.main} as="station" />
          </span>
          <span className="fleet-sep" aria-hidden="true">
            <Track />
          </span>
          <span className="fleet-slot">
            <Cell cell={cells.environment} as="station" />
          </span>
        </div>
      </div>
    </div>
  );
}
