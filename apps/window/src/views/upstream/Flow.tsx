// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { UpstreamCell, UpstreamPlace, UpstreamStageId } from "@spi-code/contracts";
import { Fragment } from "react";
import { useNow } from "../../components/evidence/useNow.js";
import type { IconName } from "../../components/icons/Icon.js";
import { type BoxCell, Cell, Track } from "../today/FleetFlow.js";
import { relative } from "../today/parts.js";
import { figureText, gapSelection, gapText, shown } from "./words.js";

export const STAGES: readonly UpstreamStageId[] = ["open", "queued", "synced"];
const ICONS: Readonly<Record<UpstreamStageId, IconName>> = {
  open: "pr",
  queued: "upstream",
  synced: "merge",
};

const subText = (sub: UpstreamCell["sub"], now: number) =>
  sub
    .map((part) =>
      "text" in part
        ? [part.text, part.at && relative(part.at, now)].filter(Boolean).join(" ")
        : figureText(part).replaceAll(" ", "\u00a0"),
    )
    .join("\u00a0· ");

function boxOf(
  id: UpstreamStageId,
  { label, cell }: UpstreamPlace["stages"][UpstreamStageId],
  now: number,
): Omit<BoxCell, "open" | "pressed"> {
  const { value, more, sub, gaps } = cell;
  const unknown = shown(value.count) === "?";
  return {
    id,
    label,
    icon: ICONS[id],
    tone: cell.tone,
    boxed: true,
    value: unknown || value.spoken ? shown(value.count) : figureText(value),
    unknown,
    spoken: value.spoken && !unknown ? ` ${value.word}` : undefined,
    more: more && `· ${figureText(more)}`,
    sub: sub.length ? subText(sub, now) : undefined,
    title: cell.title,
    gap: gaps.length ? { text: gapText(gaps), selection: gapSelection(gaps) ?? null } : undefined,
  };
}

/** The three stages in the order a change travels; the chosen one draws its sheet below. */
export function Flow({
  place,
  stage,
  onStage,
}: {
  place: UpstreamPlace;
  stage: UpstreamStageId;
  onStage(stage: UpstreamStageId): void;
}) {
  const now = useNow(60_000);
  return (
    <div className="fleet">
      {/* biome-ignore lint/a11y/useSemanticElements: a group of stages, not form controls a fieldset would group */}
      <div
        className="fleet-flow upstream-flow"
        role="group"
        aria-label="Upstream changes by stage, from open to synced"
      >
        {STAGES.map((id, at) => (
          <Fragment key={id}>
            {at > 0 && (
              <span className="fleet-sep" aria-hidden="true">
                <Track />
              </span>
            )}
            <span className="fleet-slot">
              <Cell
                as="station"
                cell={{
                  ...boxOf(id, place.stages[id], now),
                  pressed: id === stage,
                  open: () => onStage(id),
                }}
              />
            </span>
          </Fragment>
        ))}
      </div>
    </div>
  );
}
