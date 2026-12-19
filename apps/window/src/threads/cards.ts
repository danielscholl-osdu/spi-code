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

const CARD_STATE_WORDS: Record<Card["state"], string> = {
  pending: "Waiting on you",
  approved: "Approved",
  waiting: "Waiting for lane room…",
  "binding failed": "Binding failed",
  executing: "Executing",
  applied: "Applied",
  "not applied": "Not applied",
  unknown: "Outcome not known",
  declined: "Declined",
  invalidated: "Invalidated",
};

export const cardStateWords = ({ state, outcome }: Card) =>
  (state === "waiting" ? outcome?.reason : undefined) ?? CARD_STATE_WORDS[state];

export const cardTitle = ({ tier, tool, target }: Card) =>
  `${TIER_WORDS[tier]} · ${tool} · ${target.label}`;

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;

type Binding = Card["bindings"][number];

const short = (value: Binding["value"]) =>
  typeof value === "string" && SHA.test(value) ? value.slice(0, 7) : String(value);

const flag = (words: string) => (value: Binding["value"]) => (value === true ? words : undefined);

const BINDING_WORDS = new Map<string, (value: Binding["value"]) => string | undefined>([
  ["templateMain", (value) => `template main ${short(value)}`],
  ["templateTarget", (value) => `template target ${short(value)}`],
  ["workflowRef", (value) => `on ${short(value)}`],
  ["noActiveRun", flag("no Sync Template running")],
  ["notMirror", flag("not a mirror")],
  ["laneRoom", (value) => (typeof value === "string" ? `lane room ${value}` : undefined)],
]);

/** "workflowRef" reads "workflow ref": a binding the window has no words for keeps its name. */
const readableName = (name: string) =>
  name
    .replace(/[_-]+/gu, " ")
    .replace(
      /(?<=[a-z\d])(?:([A-Z]+)(?![a-z])|([A-Z][a-z\d]*))/gu,
      (_, acronym?: string, word?: string) => ` ${acronym ?? word?.toLowerCase()}`,
    );

function bindingPart({ name, value }: Binding): string {
  const words = BINDING_WORDS.get(name)?.(value);
  if (words) return words;
  const label = readableName(name);
  if (value === true || value === null) return label;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return `${label} ${short(value)}`;
  return `${label} ${JSON.stringify(value)}`;
}

/** "Binds template main 4e1c2a9 · no Sync Template running · lane room checked on approval · one call". */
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
