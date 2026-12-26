// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CoreContext } from "../context.js";
import type { Model } from "../model/index.js";
import type { TemplateStep } from "../model/template.js";
import type { CanvasTone } from "../tone.js";
import { plural, stamp } from "../util.js";

export const STEP_PREFIX = "step:";
export function spreadText(step: TemplateStep, total: number): string {
  const parts = [`${step.adopted.length} of ${total}`];
  const behind = total - step.adopted.length - step.unmeasured.length;
  if (behind > 0 && step.noPr.length === behind) parts.push("no PR carries it yet");
  else {
    if (step.waiting.length) parts.push(`${step.waiting.length} waiting`);
    if (step.failing.length) parts.push(`${step.failing.length} failing`);
    if (step.noPr.length) parts.push(`${step.noPr.length} without a PR`);
  }
  if (step.unmeasured.length) parts.push(`${step.unmeasured.length} unread`);
  return parts.join(" · ");
}

export function stepTitle(model: Model, id: string): string | undefined {
  const step = model.template.steps.find((s) => `${STEP_PREFIX}${s.marker}` === id);
  return step ? `osdu-spi · ${step.label}` : undefined;
}

export interface StepInspection {
  status: { label: string; tone: CanvasTone };
  chip?: string;
  summary: string;
  changes: { text: string; trailing: string; href: string }[];
  forks: { glyph: CanvasTone; text: string; trailing: string }[];
  evidence: { text: string; href: string }[];
}

export function inspectStep(model: Model, id: string, context: CoreContext): StepInspection {
  const steps = model.template.steps;
  const at = steps.findIndex((s) => `${STEP_PREFIX}${s.marker}` === id);
  const step = steps[at];
  if (!step) {
    return {
      status: { label: "MOVED", tone: "neutral" },
      summary: "No fork sits at this position any more; the ladder redrew.",
      changes: [],
      forks: [],
      evidence: [],
    };
  }
  const older = steps[at + 1];
  const now = context.clock.now();
  return {
    status: { label: step.label, tone: step.head ? "info" : "neutral" },
    chip: spreadText(step, model.template.rows.length),
    summary: older
      ? `${plural(step.changes.length, "change")} from ${older.label} to ${step.label}${step.consequences.length ? `, reaching ${step.consequences.join(", ")}` : ""}.`
      : `${step.label} is the oldest position a fork holds.`,
    changes: step.changes.map((c) => ({
      text: c.title,
      trailing: [c.pr ? `#${c.pr}` : undefined, stamp(c.at, now, context)].filter(Boolean).join(" · "),
      href: c.url,
    })),
    forks: [
      ...step.adopted.map((f) => ({ glyph: "ok" as const, text: f, trailing: "on it" })),
      ...step.waiting.map((f) => ({ glyph: "info" as const, text: f, trailing: "PR waits" })),
      ...step.failing.map((f) => ({ glyph: "warn" as const, text: f, trailing: "PR fails" })),
      ...step.noPr.map((f) => ({ glyph: "neutral" as const, text: f, trailing: "no PR carries it" })),
      ...step.unmeasured.map((f) => ({ glyph: "neutral" as const, text: f, trailing: "unread" })),
    ],
    evidence: step.url ? [{ text: "Compare on GitHub", href: step.url }] : [],
  };
}
