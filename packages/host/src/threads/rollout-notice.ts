// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutNotice } from "@spi-code/contracts";
import type { PhaseLine } from "../cards/phase-store.js";

const EVENT =
  /^(?:(?:stop|newer|newer-back|sync-soon|unread|held-green|approved|reopened):|(?:delivery-done|merge-finished|merge-held|merge-done|done)$)/u;
const NEEDS_YOU =
  /^(?:(?:stop|newer|newer-back|held-green|approved|reopened):|(?:delivery-done|merge-finished|merge-held)$)/u;

/** The one notice a written line sends, or none for a line that only records progress. */
export function rolloutNotice(line: PhaseLine): RolloutNotice | undefined {
  const { phaseId, threadId, commit, events, kind, text } = line;
  const event = events.find((name) => EVENT.test(name));
  if (kind === "progress" || !event || !text) return;
  const rollout = `Rollout ${commit.slice(0, 7)}`;
  return {
    type: "rollout-notice",
    id: `${phaseId}:${event}`,
    threadId,
    title: NEEDS_YOU.test(event) ? `Needs you · ${rollout}` : rollout,
    body: text,
  };
}
