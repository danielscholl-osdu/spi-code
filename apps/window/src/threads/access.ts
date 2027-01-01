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
export function accessLevels(scope: string): readonly [asks: AccessLevel, full: AccessLevel] {
  const edits = canBranch(scope);
  return [
    {
      mode: "supervised",
      label: "Supervised",
      icon: "lock",
      says: edits
        ? "Copilot asks before each edit, command and pull request."
        : "Copilot asks before each command.",
    },
    {
      mode: "auto-accept-edits",
      label: "Full access",
      icon: "shieldOff",
      says: edits
        ? "Copilot edits, runs commands and opens pull requests without asking."
        : "Copilot runs commands without asking.",
    },
  ];
}

/** The level a thread runs at. One the operator never set runs commands without asking. */
export function accessLevel(scope: string, mode: AccessMode | undefined): AccessLevel {
  const [asks, full] = accessLevels(scope);
  return mode === "supervised" ? asks : full;
}
