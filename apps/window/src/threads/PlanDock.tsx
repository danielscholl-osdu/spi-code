// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type PlanStep, type ThreadWireEvent, threadPlan } from "@spi-code/contracts";
import { useMemo, useState } from "react";
import { Icon } from "../components/icons/Icon.js";
import "./jobs.css";

const STATE_WORDS: Record<PlanStep["state"], string> = {
  todo: "To do",
  doing: "Doing",
  done: "Done",
  stopped: "Stopped",
};

function PlanMark({ state }: { state: PlanStep["state"] }) {
  return (
    <span className="plan-mark" role="img" aria-label={STATE_WORDS[state]}>
      {state === "todo" ? (
        <span className="plan-ring" />
      ) : (
        <Icon
          name={state === "doing" ? "circleDot" : state === "done" ? "tick" : "circleX"}
          size={14}
        />
      )}
    </span>
  );
}

/** Copilot's plan as it last set it; nothing when it set none. */
export function PlanDock({ events }: { events: readonly ThreadWireEvent[] | undefined }) {
  const steps = useMemo(() => threadPlan(events ?? []), [events]);
  const [open, setOpen] = useState(true);
  if (steps.length === 0) return null;
  const done = steps.filter(({ state }) => state === "done").length;
  return (
    <section className="plan-dock" aria-label="Copilot's plan">
      <button
        type="button"
        className="thread-quiet plan-head"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <b>Plan</b>
        <span>
          {done} of {steps.length} done
        </span>
        <Icon name="chevR" size={12} className="thread-turns" />
      </button>
      {open && (
        <ol className="plan-steps">
          {steps.map(({ step, state }, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: each call replaces the whole list, and a step has no id.
            <li key={`${index}:${step}`} className="plan-step" data-state={state}>
              <PlanMark state={state} />
              <span>{step}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
