// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { AccessMode } from "@spi-code/contracts";
import type { IconName } from "../components/icons/Icon.js";
import { canBranch } from "./lands-in.js";

export interface AccessLevel {
  mode: AccessMode;
  label: string;
  icon: IconName;
  /** What the level lets Copilot do in the scope. */
  says: string;
}

/** The levels a thread in this scope can run at, the one that asks first. */
export function accessLevels(
  scope: string,
): readonly [supervised: AccessLevel, ...levels: AccessLevel[]] {
  const edits = canBranch(scope);
  const supervised: AccessLevel = {
    mode: "supervised",
    label: "Supervised",
    icon: "lock",
    says: edits
      ? "Copilot asks before each edit, command and pull request."
      : "Copilot asks before each command.",
  };
  const full: AccessLevel = {
    mode: "auto-accept-edits",
    label: "Full access",
    icon: "shieldOff",
    says: edits
      ? "Copilot edits, runs commands and opens pull requests without asking."
      : "Copilot runs commands without asking.",
  };
  if (!edits) return [supervised, full];
  return [
    supervised,
    {
      mode: "ask-except-edits",
      label: "Auto-accept edits",
      icon: "pencil",
      says: "Edits don't ask. Copilot asks before each command and pull request.",
    },
    full,
  ];
}

/** The level a thread runs at. One the operator never set runs commands without asking. */
export function accessLevel(scope: string, mode: AccessMode | undefined): AccessLevel {
  const levels = accessLevels(scope);
  const chosen = mode ?? "auto-accept-edits";
  return levels.find((level) => level.mode === chosen) ?? levels[0];
}
