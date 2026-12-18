// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Card, ThreadWireEvent } from "@spi-code/contracts";

export interface ThreadCard {
  card: Card;
  /** The sequence of the first event that named the card, where its timeline row sits. */
  raisedAt: number;
  /** The sequence of the first event that left pending, where its result row sits. */
  decidedAt?: number;
}

/** Each card the journal names, at its latest state, in the order it was raised. */
export function threadCards(events: readonly ThreadWireEvent[]): ThreadCard[] {
  const cards = new Map<string, ThreadCard>();
  for (const event of events) {
    if (event.type !== "card.raised" && event.type !== "card.state") continue;
    const { card } = event;
    const known = cards.get(card.id);
    const decidedAt = known?.decidedAt ?? (card.state === "pending" ? undefined : event.sequence);
    cards.set(card.id, {
      card,
      raisedAt: known?.raisedAt ?? event.sequence,
      ...(decidedAt === undefined ? {} : { decidedAt }),
    });
  }
  return [...cards.values()];
}

export const TIER_WORDS: Record<Card["tier"], string> = {
  change: "Change",
  consequential: "Consequential",
};

export const CARD_STATE_WORDS: Record<Card["state"], string> = {
  pending: "Waiting on you",
  approved: "Approved",
  "binding failed": "Binding failed",
  executing: "Executing",
  applied: "Applied",
  "not applied": "Not applied",
  unknown: "Outcome not known",
  declined: "Declined",
  invalidated: "Invalidated",
};

export const cardTitle = ({ tier, tool, target }: Card) =>
  `${TIER_WORDS[tier]} · ${tool} · ${target.label}`;

const SHA = /^[0-9a-f]{40}$/u;

function bindingPart({ name, value }: Card["bindings"][number]): string {
  if (value === true || value === null) return name;
  if (typeof value === "string") return `${name} ${SHA.test(value) ? value.slice(0, 7) : value}`;
  if (typeof value === "number" || typeof value === "boolean") return `${name} ${value}`;
  return `${name} ${JSON.stringify(value)}`;
}

/** "Binds template main 4e1c2a9 · no Sync Template running · lane room · one call". */
export function bindingLine({ bindings }: Card): string {
  return bindings.length ? `Binds ${bindings.map(bindingPart).join(" · ")} · one call` : "One call";
}

const RUN = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/(\d+)/u;

/** "run 7718" from a run's URL. */
export const runLabel = (url: string) => {
  const id = RUN.exec(url)?.[1];
  return id ? `run ${id}` : "the run";
};

/** Every Actions run URL the lookup names: the runs it could not rule out. */
export function candidateRuns(lookup: unknown): string[] {
  const found = new Set<string>();
  const walk = (value: unknown) => {
    if (typeof value === "string") {
      if (RUN.test(value)) found.add(value);
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(lookup);
  return [...found];
}
