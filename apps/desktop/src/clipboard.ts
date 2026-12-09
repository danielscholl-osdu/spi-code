// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { fromMainFrame } from "./external-links.js";

/** Writes text to the system clipboard for the window, so the renderer needs no clipboard permission. */
export function clipboardHandler(
  contents: { mainFrame: unknown },
  dependencies: {
    writeText(text: string): Promise<void>;
    warn(message: string): void;
  },
) {
  return async (
    event: { sender: unknown; senderFrame: unknown },
    input: unknown,
  ): Promise<boolean> => {
    if (!fromMainFrame(contents, event)) {
      dependencies.warn("Refused clipboard write: untrusted sender");
      return false;
    }
    if (typeof input !== "string") {
      dependencies.warn("Refused clipboard write: not a string");
      return false;
    }
    try {
      await dependencies.writeText(input);
      return true;
    } catch {
      dependencies.warn("Could not write the clipboard");
      return false;
    }
  };
}
