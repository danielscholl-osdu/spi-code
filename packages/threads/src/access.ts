// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { AccessMode, ThreadDefinition } from "./types.js";

export const ACCESS_MODES: readonly AccessMode[] = ["supervised", "auto-accept-edits"];

/** What the operator chose, else edits pass once the thread has its own branch and ask before that. */
export function accessModeOf({
  accessMode,
  landsIn,
}: Pick<ThreadDefinition, "accessMode" | "landsIn">): AccessMode {
  if (accessMode) return accessMode;
  return landsIn && landsIn.target !== "asking" ? "auto-accept-edits" : "supervised";
}
