// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TodayLine, TodayMemberStation } from "@spi-code/contracts";
import type { MouseEvent } from "react";
import { type EvidenceSelection, evidenceLink, openEvidence } from "../../app/navigation.js";
import { Icon, type IconName } from "../../components/icons/Icon.js";

/** A tile's tone says the state; no tone is grey, nothing to act on now. */
export type Tone = "ok" | "warn" | "bad" | "work";

/** The icon is the station or place; the tone is its state. Always beside a word. */
export function Tile({ icon, tone }: { icon: IconName; tone?: Tone | undefined }) {
  return (
    <span className="today-tile" data-tone={tone} aria-hidden="true">
      <Icon name={icon} />
    </span>
  );
}

/** A fork and station locate one item only when no other Today's item has that source identity. */
export function gapSelection(
  lines: readonly TodayLine[] | undefined,
  source: { fork: string; station?: TodayMemberStation | undefined },
): EvidenceSelection | null {
  if (!lines) return null;
  const matches = lines.flatMap(({ members }) =>
    members.filter(
      (member) =>
        member.fork === source.fork &&
        (source.station === undefined || member.station === source.station),
    ),
  );
  const ids = [...new Set(matches.map(({ id }) => id))];
  return ids.length === 1 && ids[0] ? { kind: "item", id: ids[0] } : null;
}

/** The one not-read mark: its source target is passed only when Today has proved it. */
export function GapMark({
  what,
  selection = null,
}: {
  what: string;
  selection?: EvidenceSelection | null;
}) {
  const target = selection ? `Evidence for ${selection.id}` : "Evidence for the whole sweep";
  return (
    <a
      className="today-gap"
      href={evidenceLink(selection)}
      aria-label={`Not read: ${what}. Opens ${target}`}
      data-tip={`Not read: ${what}`}
      onClick={(event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        openEvidence(selection);
      }}
    >
      <Icon name="alert" size={14} stroke={2} />
    </a>
  );
}
