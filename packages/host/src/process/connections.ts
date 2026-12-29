// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { parseMessage } from "@spi-code/contracts";
import type { HostPort } from "./port.js";

type TransferredPort = HostPort & { close(): void };
export interface HostConnection {
  data: unknown;
  ports: TransferredPort[];
}

export const stopThreadRuntimeMessage = "stop-thread-runtime";
/** The window closed, reloaded or is quitting, or a hidden one is shown again. */
export const windowGoneMessage = "window-gone";
export const windowBackMessage = "window-back";

export function attachHostConnections(
  parent: { on(event: "message", listener: (event: HostConnection) => void): unknown },
  connect: (port: TransferredPort) => void,
  log: (message: string) => void,
  stopThreadRuntime?: () => void,
  windowHere?: (here: boolean) => void,
): void {
  let current: TransferredPort | undefined;
  parent.on("message", ({ data, ports }) => {
    if (stopThreadRuntime && ports.length === 0 && data === stopThreadRuntimeMessage) {
      stopThreadRuntime();
      return;
    }
    if (
      windowHere &&
      ports.length === 0 &&
      (data === windowGoneMessage || data === windowBackMessage)
    ) {
      windowHere(data === windowBackMessage);
      return;
    }
    const parsed = parseMessage(data);
    const port = ports[0];
    if (!parsed.ok || parsed.message.type !== "ping" || ports.length !== 1 || !port) {
      for (const rejected of ports) rejected.close();
      log("Rejected invalid host connection: expected a ping and exactly one MessagePort");
      return;
    }
    current?.close();
    current = port;
    connect(port);
  });
}
