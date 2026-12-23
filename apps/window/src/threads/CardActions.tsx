// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Card } from "@spi-code/contracts";
import type { CardDecisionState } from "./store.js";

export function CardActions({
  card,
  decision,
  onDecide,
}: {
  card: Card;
  decision?: CardDecisionState | undefined;
  onDecide(card: Card, decision: "approve" | "decline"): void;
}) {
  const deciding = decision?.state === "deciding";
  const on = `${card.tool} on ${card.target.label}`;
  return (
    <>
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
        {card.state === "pending" && (
          <button
            type="button"
            className="thread-card-approve"
            aria-label={`Approve ${on}`}
            disabled={deciding}
            onClick={() => onDecide(card, "approve")}
          >
            Approve
          </button>
        )}
      </div>
    </>
  );
}
