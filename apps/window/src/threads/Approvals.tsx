// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Card, cardFacts, cardFork, cardNumber, cardUrl } from "@spi-code/contracts";
import { useState } from "react";
import { bindingLine, cardStateWords } from "./cards.js";
import type { CardDecisionState } from "./store.js";
import type { Approval } from "./types.js";

/** One write Copilot asked for: what it does, what it was checked on, and the button that names it. */
function CardBar({
  card,
  decision,
  onDecide,
  onOpenLink,
}: {
  card: Card;
  decision?: CardDecisionState | undefined;
  onDecide(card: Card, decision: "approve" | "decline"): void;
  onOpenLink(url: string): void;
}) {
  const number = cardNumber(card);
  const url = cardUrl(card);
  const fork = cardFork(card);
  const verb = number === undefined ? "Run" : "Merge";
  const deciding = decision?.state === "deciding";
  const pending = card.state === "pending";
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
              into {fork}'s main?
            </>
          ) : (
            `Run Sync Template on ${fork}?`
          )}
        </b>
        <span className="thread-ask-facts" title={bindingLine(card)}>
          {pending
            ? [...cardFacts(card), `checked again on ${verb}`].join(" · ")
            : cardStateWords(card)}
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
        disabled={deciding}
        onClick={() => onDecide(card, "decline")}
      >
        Decline
      </button>
      {pending && (
        <button
          type="button"
          className="thread-go"
          disabled={deciding}
          onClick={() => onDecide(card, "approve")}
        >
          {verb}
        </button>
      )}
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
  onDecide,
  onDecideEdit,
  onOpenLink,
}: {
  cards: readonly Card[];
  edits: readonly Approval[];
  decisions?: Readonly<Record<string, CardDecisionState>> | undefined;
  onDecide(card: Card, decision: "approve" | "decline"): void;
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
          onDecide={onDecide}
          onOpenLink={onOpenLink}
        />
      ))}
    </>
  );
}
