// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Card, cardFork, cardNumber, cardUrl } from "@spi-code/contracts";
import { useState } from "react";
import { bindingLine } from "./cards.js";
import type { CardDecisionState } from "./store.js";
import type { Approval } from "./types.js";

/** A write an earlier release asked for. Nothing takes one now, so it can only be declined. */
function CardBar({
  card,
  decision,
  onDecline,
  onOpenLink,
}: {
  card: Card;
  decision?: CardDecisionState | undefined;
  onDecline(card: Card): void;
  onOpenLink(url: string): void;
}) {
  const number = cardNumber(card);
  const url = cardUrl(card);
  const fork = cardFork(card);
  return (
    <section className="thread-bar thread-ask" aria-label="Approval" data-card={card.id}>
      <span className="thread-ask-words">
        <b>
          {url ? (
            <>
              Merge{" "}
              <a
                href={url}
                title={url}
                onClick={(event) => {
                  event.preventDefault();
                  onOpenLink(url);
                }}
              >
                PR #{number} ↗
              </a>{" "}
              into {fork}'s main
            </>
          ) : (
            `Run Sync Template on ${fork}`
          )}
        </b>
        <span className="thread-ask-facts" title={bindingLine(card)}>
          This action has been retired. Decline it to clear the card.
        </span>
        {decision?.state === "refused" && (
          <span className="thread-ask-refused" role="status">
            {decision.reason}
          </span>
        )}
      </span>
      <button
        type="button"
        className="thread-btn"
        disabled={decision?.state === "deciding"}
        onClick={() => onDecline(card)}
      >
        Decline
      </button>
    </section>
  );
}

const fileName = (path: string) => path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;

/** An edit the running turn waits on, with its diff one click away. */
function EditBar({
  approval,
  onDecide,
}: {
  approval: Approval;
  onDecide(approval: Approval, approved: boolean): void;
}) {
  const [open, setOpen] = useState(false);
  const write = approval.requestKind === "write";
  const { path, diff, detail } = approval;
  return (
    <section
      className="thread-bar thread-ask"
      aria-label="Approval"
      data-approval={approval.approvalId}
    >
      <span className="thread-ask-words">
        <b>{write && path ? `Edit ${fileName(path)}?` : `Let Copilot ${detail}?`}</b>
        <span className="thread-ask-facts">
          {path ?? approval.requestKind}
          {diff && (
            <>
              {" · "}
              <button
                type="button"
                className="thread-quiet"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
              >
                {open ? "Hide the change" : "Show the change"}
              </button>
            </>
          )}
        </span>
      </span>
      <button type="button" className="thread-btn" onClick={() => onDecide(approval, false)}>
        Decline
      </button>
      <button type="button" className="thread-go" onClick={() => onDecide(approval, true)}>
        {write ? "Apply edit" : "Allow once"}
      </button>
      {open && diff && <pre className="thread-ask-diff">{diff}</pre>}
    </section>
  );
}

export function Approvals({
  cards,
  edits,
  decisions = {},
  onDecline,
  onDecideEdit,
  onOpenLink,
}: {
  cards: readonly Card[];
  edits: readonly Approval[];
  decisions?: Readonly<Record<string, CardDecisionState>> | undefined;
  onDecline(card: Card): void;
  onDecideEdit(approval: Approval, approved: boolean): void;
  onOpenLink(url: string): void;
}) {
  return (
    <>
      {edits.map((approval) => (
        <EditBar key={approval.id} approval={approval} onDecide={onDecideEdit} />
      ))}
      {cards.map((card) => (
        <CardBar
          key={card.id}
          card={card}
          decision={decisions[card.id]}
          onDecline={onDecline}
          onOpenLink={onOpenLink}
        />
      ))}
    </>
  );
}
