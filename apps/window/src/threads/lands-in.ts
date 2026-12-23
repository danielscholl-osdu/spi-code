// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { branchOf, threadRequestName } from "@spi-code/contracts";
import { PLACE_SCOPES, PROGRAM } from "./scopes.js";
import type { ThreadSummary } from "./store.js";

export type LandsInChoice = "asking" | "fork-main" | "fork-integration" | "upstream";

export const LANDS_IN_LABELS: Readonly<Record<LandsInChoice, string>> = {
  asking: "Asking",
  "fork-main": "Fork · main",
  "fork-integration": "Fork · fork_integration",
  upstream: "Upstream",
};
export const CHOICE_NOTES: Readonly<Record<LandsInChoice, string>> = {
  asking: "Reads only. No branch.",
  "fork-main": "A branch from the fork's main, for a pull request into it",
  "fork-integration": "A branch from fork_integration, for a pull request into it",
  upstream: "A branch from the upstream project, for a merge request there",
};

const TIPS = {
  open: "Choose before Copilot starts a branch",
  fixed: "Set when the branch started. Another destination is a new thread.",
  program: "An All services thread changes no code",
  starting: "Starting the branch",
} as const;

/** Where the thread lands; one from before that was recorded changes nothing. */
export function landsInLabel({ thread: { landsIn } }: ThreadSummary): string {
  const landing = branchOf(landsIn);
  if (!landing) return LANDS_IN_LABELS.asking;
  return landing.target === "request"
    ? threadRequestName(landing)
    : LANDS_IN_LABELS[landing.target];
}

export function landsInChoices(scope: string): readonly LandsInChoice[] {
  if (scope === PROGRAM) return ["asking"];
  if (PLACE_SCOPES.some(({ id }) => id === scope)) return ["asking", "fork-main"];
  return ["asking", "fork-main", "fork-integration", "upstream"];
}

/** Whether a thread in this scope can have a branch for Copilot to edit. */
export const canBranch = (scope: string) => landsInChoices(scope).length > 1;

export interface LandsInChipProps {
  words: string;
  tip: string;
  /** The destinations still open; none once the branch exists. */
  choices?: readonly LandsInChoice[];
  value?: LandsInChoice;
  onChange?(choice: LandsInChoice): void;
  /** The branch is being started. */
  starting?: boolean;
}

/** A draft's chip: every destination its scope offers. */
export function draftLanding(
  scope: string,
  value: LandsInChoice,
  onChange: (choice: LandsInChoice) => void,
): LandsInChipProps {
  const choices = landsInChoices(scope);
  if (choices.length < 2) return { words: LANDS_IN_LABELS.asking, tip: TIPS.program };
  return { words: LANDS_IN_LABELS[value], tip: TIPS.open, choices, value, onChange };
}

/** A thread's chip: open while it asks, fixed once its branch exists. */
export function threadLanding(
  summary: ThreadSummary,
  starting: LandsInChoice | undefined,
  onLand: (choice: Exclude<LandsInChoice, "asking">) => void,
): LandsInChipProps {
  if (starting) return { words: LANDS_IN_LABELS[starting], tip: TIPS.starting, starting: true };
  if (branchOf(summary.thread.landsIn)) return { words: landsInLabel(summary), tip: TIPS.fixed };
  return draftLanding(summary.thread.scope, "asking", (choice) => {
    if (choice !== "asking") onLand(choice);
  });
}
