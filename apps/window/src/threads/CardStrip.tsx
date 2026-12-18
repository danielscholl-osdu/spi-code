// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Card } from "@spi-code/contracts";
import { bindingLine, cardTitle } from "./cards.js";
import type { CardDecisionState } from "./store.js";

/** The thread's pending cards above its composer, in raise order: the one place they are decided. */
export function CardStrip({
  cards,
  decisions = {},
  onDecide,
}: {
  cards: readonly Card[];
  decisions?: Readonly<Record<string, CardDecisionState>> | undefined;
  onDecide(card: Card, decision: "approve" | "decline"): void;
}) {
  if (!cards.length) return null;
  return (
    <section className="thread-card-strip" aria-label="Cards waiting on you">
      {cards.map((card, index) => {
        const decision = decisions[card.id];
        const deciding = decision?.state === "deciding";
        const on = `${card.tool} on ${card.target.label}`;
        return (
          <div key={card.id} className="thread-card-pending" data-card={card.id}>
            <p className="thread-card-head">
              <span className="thread-card-title" title={card.target.repo}>
                {cardTitle(card)}
              </span>
              {cards.length > 1 && (
                <span className="thread-card-state">
                  {index + 1} of {cards.length}
                </span>
              )}
            </p>
            <p className="thread-card-binds">{bindingLine(card)}</p>
            {decision?.state === "refused" && (
              <p className="thread-card-refusal" role="status">
                {decision.reason}
              </p>
            )}
            <div className="thread-card-actions">
              <button
                type="button"
                aria-label={`Decline ${on}`}
                disabled={deciding}
                onClick={() => onDecide(card, "decline")}
              >
                Decline
              </button>
              <button
                type="button"
                className="thread-card-approve"
                aria-label={`Approve ${on}`}
                disabled={deciding}
                onClick={() => onDecide(card, "approve")}
              >
                Approve
              </button>
            </div>
          </div>
        );
      })}
    </section>
  );
}
