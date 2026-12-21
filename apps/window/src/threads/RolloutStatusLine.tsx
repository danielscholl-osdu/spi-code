// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PhaseButton, RolloutPhaseView } from "@spi-code/contracts";
import { clockTime } from "../time.js";
import type { PhaseCardAsk, PhaseStep } from "./phases.js";
import "./rollout-status.css";

const FORWARD = new Set<PhaseButton>(["deliver", "merge", "review", "resume"]);

const LABEL: Record<PhaseButton, string> = {
  deliver: "Start delivery…",
  merge: "Start merging…",
  review: "Review next ›",
  pause: "Pause",
  resume: "Resume",
  end: "End rollout",
};

/** Whose move it is in a rollout thread, what it waits on, and the buttons for it, as the host projected them. */
export function RolloutStatusLine({
  phase,
  covered,
  ask,
  onStep,
  onOpenLink,
}: {
  phase: RolloutPhaseView | undefined;
  /** A card in the thread needs the operator: it says so, and the line steps aside. */
  covered: boolean;
  ask: PhaseCardAsk | undefined;
  onStep(step: PhaseStep, phaseId: string | undefined): void;
  onOpenLink(url: string): void;
}) {
  const status = phase?.status;
  if (!phase || !status || covered) return null;
  const sending = ask?.state === "deciding";
  const tone = status.working
    ? "working"
    : status.word.startsWith("Waiting on you")
      ? "you"
      : phase.chip === "Held"
        ? "held"
        : "still";
  return (
    <section className="rollout-status" aria-label="Rollout status" data-tone={tone}>
      <p className="rollout-status-words" aria-live="polite">
        <span
          className="rollout-status-dot"
          data-working={status.working || undefined}
          aria-hidden
        />
        <strong>{status.word}</strong>
        <span aria-hidden>·</span>
        <span>
          {status.sync ? (
            <>
              {status.text.replace(/\.$/, "")} ·{" "}
              <span className="rollout-status-sync">
                next sync {clockTime(status.sync, { now: Date.parse(status.sync), hint: false })}
              </span>
              .
            </>
          ) : (
            status.text
          )}
        </span>
      </p>
      {status.buttons.length > 0 && (
        <span className="rollout-status-buttons">
          {status.buttons.map((button, at) => (
            <button
              key={button}
              type="button"
              className={at === 0 && FORWARD.has(button) ? "rollout-status-main" : undefined}
              disabled={sending && button !== "review"}
              onClick={() =>
                button === "review"
                  ? status.review && onOpenLink(status.review)
                  : onStep(button, phase.phaseId)
              }
            >
              {LABEL[button]}
            </button>
          ))}
        </span>
      )}
      <p className="rollout-status-refused" role="status">
        {ask?.state === "refused" && ask.reason}
      </p>
    </section>
  );
}
