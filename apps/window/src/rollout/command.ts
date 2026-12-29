// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type RolloutPageCommand, RolloutPageCommandSchema } from "@spi-code/contracts";

export const ROLLOUT_COMMAND_EVENT = "spi-code:rollout-command";

/** The one way a press leaves the page, and where the host's wire plugs in. */
export function sendRollout(command: RolloutPageCommand) {
  window.dispatchEvent(
    new CustomEvent(ROLLOUT_COMMAND_EVENT, { detail: RolloutPageCommandSchema.parse(command) }),
  );
}
