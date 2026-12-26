// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { blocksWatch, type SetupState } from "@spi-code/contracts";

export const OPEN_READINESS_EVENT = "spi-code:open-readiness";

export function openReadiness() {
  window.dispatchEvent(new Event(OPEN_READINESS_EVENT));
}

export const OPEN_MODEL_SETTINGS_EVENT = "spi-code:open-model-settings";

export function openModelSettings() {
  window.dispatchEvent(new Event(OPEN_MODEL_SETTINGS_EVENT));
}

export function watchNeeds(setup: SetupState): string {
  const tools = setup.tools.filter(blocksWatch).map(({ tool }) => tool);
  return tools.length
    ? `Watch needs ${new Intl.ListFormat("en", { type: "conjunction" }).format(tools)}`
    : (setup.disabledReason ?? "Watch is ready");
}

export type ReadinessDot = "attention" | "failure";

/** Red when a tool failed, amber when one needs the operator; none while ready, installing or unchecked. */
export function readinessDot(setup: SetupState | null | undefined): ReadinessDot | null {
  if (!setup) return null;
  if (setup.tools.some((tool) => tool.state === "failed")) return "failure";
  if (setup.tools.some((tool) => tool.state !== "ready" && tool.state !== "installing"))
    return "attention";
  return null;
}

/** The nav's count: rows that need the operator, red once one failed; ready and installing rows are not counted. */
export function readinessCount(
  setup: SetupState | null | undefined,
): { tone: ReadinessDot; count: number } | null {
  const tone = readinessDot(setup);
  if (!tone || !setup) return null;
  const count = setup.tools.filter(
    (tool) => tool.state !== "ready" && tool.state !== "installing",
  ).length;
  return { tone, count };
}

export function readinessCountLabel(count: number): string {
  return `${count} ${count === 1 ? "tool needs" : "tools need"} you`;
}

export const READINESS_DOT_LABEL: Record<ReadinessDot, string> = {
  attention: "A tool needs attention",
  failure: "A tool failed",
};
