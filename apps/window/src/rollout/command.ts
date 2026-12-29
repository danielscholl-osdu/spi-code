// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { PROTOCOL_VERSION, parseMessage, type RolloutPageCommand } from "@spi-code/contracts";

/** The one way a press leaves the page; the host answers with the page it leaves. */
export function sendRollout(command: RolloutPageCommand) {
  const parsed = parseMessage({
    version: PROTOCOL_VERSION,
    id: crypto.randomUUID(),
    kind: "request",
    type: "rollout.command",
    payload: command,
  });
  if (parsed.ok) window.spi.postMessage(parsed.message);
}
