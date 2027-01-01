// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { AccessMode, ThreadDefinition } from "./types.js";

export const ACCESS_MODES: readonly AccessMode[] = [
  "supervised",
  "ask-except-edits",
  "auto-accept-edits",
];

/** Full access is the default. All services has no edits, so the middle level acts as Supervised. */
export function accessModeOf({
  accessMode,
  scope,
}: Pick<ThreadDefinition, "accessMode" | "scope">): AccessMode {
  if (scope === "program" && accessMode === "ask-except-edits") return "supervised";
  return accessMode ?? "auto-accept-edits";
}
