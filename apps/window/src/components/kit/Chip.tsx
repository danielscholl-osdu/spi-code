// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import "./kit.css";

type ChipTone = "neutral" | "plain" | "bad" | "warn" | "ok" | "accent";

export interface ChipProps {
  label: string;
  /** The complete sentence supplied by core, shared by hover and accessible name. */
  text: string;
  tone?: ChipTone;
}

export function Chip({ label, text, tone = "neutral" }: ChipProps) {
  return (
    <span className={`kit-chip kit-chip--${tone}`} role="img" aria-label={text} title={text}>
      {label}
    </span>
  );
}

export interface PrBadgeProps {
  number: number;
  text: string;
  onOpen?: () => void;
}

export function PrBadge({ number, text, onOpen }: PrBadgeProps) {
  const label = `#${number}`;
  return onOpen ? (
    <button type="button" className="kit-pr" aria-label={text} title={text} onClick={onOpen}>
      {label}
    </button>
  ) : (
    <span className="kit-pr" role="img" aria-label={text} title={text}>
      {label}
    </span>
  );
}

export interface ServiceChipProps {
  service: string;
  text: string;
  onOpen: () => void;
}

export function ServiceChip({ service, text, onOpen }: ServiceChipProps) {
  return (
    <button
      type="button"
      className="kit-chip kit-chip--service"
      aria-label={text}
      title={text}
      onClick={onOpen}
    >
      {service}
    </button>
  );
}
