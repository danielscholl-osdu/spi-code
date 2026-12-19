// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Card, timeUnit } from "@spi-code/contracts";
import type { ReactNode } from "react";
import { useNow } from "../components/evidence/useNow.js";
import { bindingLine, CARD_STATE_WORDS, candidateRuns, cardTitle, runLabel } from "./cards.js";

const NOTHING_SENT = "Nothing was sent.";

const MERGE_RESULT_WORDS = {
  receipt: "Merged by this card",
  observed: "Merge observed",
  outside: "Merged outside the app",
} as const;

function WaitAge({ at }: { at: number }) {
  const minutes = Math.max(0, Math.floor((useNow(30_000) - at) / 60_000));
  return <> · {minutes ? timeUnit(minutes, "min") : "<1 min"}</>;
}

function CardHead({ card }: { card: Card }) {
  return (
    <p className="thread-card-head">
      <span className="thread-card-title" title={card.target.repo}>
        {cardTitle(card)}
      </span>
      <span
        className="thread-card-state"
        title={card.state === "waiting" ? card.outcome?.reason : undefined}
      >
        {CARD_STATE_WORDS[card.state]}
        {card.state === "waiting" && card.approvedAt !== undefined && (
          <WaitAge at={card.approvedAt} />
        )}
      </span>
    </p>
  );
}

/** A card where Copilot raised it: what it binds and its state; it is decided only in the strip. */
export function CardTimelineRow({ card }: { card: Card }) {
  return (
    <section className="thread-card" data-state={card.state} data-card={card.id}>
      <CardHead card={card} />
      <p className="thread-card-binds">{bindingLine(card)}</p>
    </section>
  );
}

function Runs({
  label,
  urls,
  onOpenLink,
}: {
  label: string;
  urls: readonly string[];
  onOpenLink?: ((url: string) => void) | undefined;
}) {
  if (!urls.length) return null;
  return (
    <p className="thread-card-line">
      <span className="thread-card-key">{label}</span>
      {urls.map((url, index) => (
        <span key={url}>
          {index > 0 && " · "}
          <button
            type="button"
            className="thread-card-link"
            title={url}
            onClick={() => onOpenLink?.(url)}
          >
            {runLabel(url)}
          </button>
        </span>
      ))}
    </p>
  );
}

export function cardDetail(card: Card, onOpenLink?: (url: string) => void): ReactNode {
  const { outcome = {} } = card;
  const reason = outcome.reason && <p className="thread-card-reason">{outcome.reason}</p>;
  const run = outcome.runUrl ? [outcome.runUrl] : [];
  const merge = outcome.mergeSha && (
    <p className="thread-card-line">
      <span className="thread-card-key">
        {outcome.merge
          ? MERGE_RESULT_WORDS[outcome.merge.source]
          : card.state === "not applied"
            ? MERGE_RESULT_WORDS.outside
            : "Merge"}
      </span>
      <span title={outcome.mergeSha}>{outcome.mergeSha.slice(0, 7)}</span>
      {outcome.merge && ` · @${outcome.merge.mergedBy.login}`}
    </p>
  );
  switch (card.state) {
    case "pending":
      return null;
    case "approved":
      return <p className="thread-card-reason">Approved. Checking its bindings before it sends.</p>;
    case "executing":
      return (
        <>
          <p className="thread-card-reason">
            {card.tool === "merge_pr"
              ? "Waiting to confirm the merge."
              : run.length
                ? "Sent. Waiting to confirm its run."
                : "Dispatching…"}
          </p>
          <Runs label="Run" urls={run} onOpenLink={onOpenLink} />
        </>
      );
    case "applied":
      if (merge) return merge;
      return (
        <>
          <Runs label="Run" urls={run} onOpenLink={onOpenLink} />
          <p className="thread-card-line">
            <span className="thread-card-key">Workflow</span>
            {outcome.workflowResult ?? "not read yet"}
          </p>
        </>
      );
    case "unknown": {
      const candidates = candidateRuns(outcome.lookup).filter((url) => !run.includes(url));
      return (
        <>
          {reason}
          <Runs label="Unverified receipt" urls={run} onOpenLink={onOpenLink} />
          <Runs
            label={candidates.length === 1 ? "Candidate run" : "Candidate runs"}
            urls={candidates}
            onOpenLink={onOpenLink}
          />
          {card.tool !== "merge_pr" && !run.length && !candidates.length && (
            <p className="thread-card-reason">No run identified yet.</p>
          )}
        </>
      );
    }
    case "not applied":
      if (merge)
        return (
          <>
            {merge}
            {reason}
          </>
        );
      return reason ?? <p className="thread-card-reason">It was not applied.</p>;
    case "binding failed":
    case "invalidated":
      return (
        <>
          {reason}
          <p className="thread-card-reason">{NOTHING_SENT}</p>
        </>
      );
    case "declined":
      return <p className="thread-card-reason">{NOTHING_SENT}</p>;
  }
}

/** What came of a card once it left pending, at its latest state. */
export function CardResultRow({
  card,
  onOpenLink,
}: {
  card: Card;
  onOpenLink?: ((url: string) => void) | undefined;
}) {
  return (
    <section className="thread-card thread-card-result" data-state={card.state}>
      <CardHead card={card} />
      {cardDetail(card, onOpenLink)}
    </section>
  );
}
