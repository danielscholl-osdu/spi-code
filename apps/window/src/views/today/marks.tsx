// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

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

/** The one not-read mark: its source target is passed only when Today has proved it. */
export function GapMark({
  what,
  selection = null,
  linked = true,
}: {
  what: string;
  selection?: EvidenceSelection | null;
  linked?: boolean;
}) {
  const icon = <Icon name="alert" size={14} stroke={2} />;
  if (!linked)
    return (
      <span
        className="today-gap"
        role="img"
        aria-label={`Not read: ${what}`}
        data-tip={`Not read: ${what}`}
      >
        {icon}
      </span>
    );
  const target =
    selection?.kind === "gap"
      ? `Evidence at ${what}`
      : selection
        ? `Evidence for ${selection.id}`
        : "Evidence for the whole sweep";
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
      {icon}
    </a>
  );
}
