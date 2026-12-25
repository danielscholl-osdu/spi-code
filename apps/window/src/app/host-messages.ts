// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Message } from "@spi-code/contracts";

const subscribers = new Set<(message: Message) => void>();

/** Host messages the shell has already validated, for views that listen beyond the stores. */
export const hostMessages = {
  subscribe(listener: (message: Message) => void): () => void {
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
    };
  },
  /** Hands one validated message to every subscriber; none may change it, and a throw stops none of the rest. */
  dispatch(message: Message): void {
    for (const listener of [...subscribers]) {
      try {
        listener(message);
      } catch (reason) {
        console.error("A window view failed to take a host message", reason);
      }
    }
  },
};
