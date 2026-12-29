// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { PROTOCOL_VERSION, parseMessage } from "@spi-code/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { changesStore } from "../panels/thread/changes-store.js";
import { publicationStore } from "../panels/thread/publication-store.js";
import { watchStore } from "../store/watch.js";
import { threadStore } from "../threads/store.js";
import { type Appearance, createAppearance } from "./appearance.js";
import { openDestination, parseDestination } from "./destination.js";
import { hostMessages } from "./host-messages.js";

/** What the Rollout page raises for a press; the host answers with the page it leaves. */
const ROLLOUT_COMMAND_EVENT = "spi-code:rollout-command";

function sendRolloutCommand(event: Event) {
  const parsed = parseMessage({
    version: PROTOCOL_VERSION,
    id: crypto.randomUUID(),
    kind: "request",
    type: "rollout.command",
    payload: event instanceof CustomEvent ? event.detail : undefined,
  });
  if (parsed.ok) window.spi.postMessage(parsed.message);
}

/** The host's messages, tray destinations and appearance, and the line a bad message leaves. */
export function useHostConnection({
  openReadiness,
  openAbout,
  setSettingsOpen,
  setFindOpen,
}: {
  openReadiness: () => void;
  openAbout: () => void;
  setSettingsOpen: (open: boolean) => void;
  setFindOpen: (open: boolean) => void;
}) {
  const [appearance, setAppearance] = useState<ReturnType<typeof createAppearance>>();
  const [theme, setTheme] = useState<Appearance>();
  const pinTheme = useCallback(
    (value: Appearance) => {
      appearance?.setPin(value);
      setTheme(value);
    },
    [appearance],
  );
  const [error, setError] = useState("");
  /** Kept current so the one navigation subscription sees the current Settings controls. */
  const routeDestination = useRef<(input: unknown) => void>(() => {});
  useEffect(() => {
    routeDestination.current = (input) => {
      const destination = parseDestination(input);
      if (!destination) return;
      // A tray destination lands on top: close what would cover it before opening it.
      // Readiness is a Settings section: the dialog opens over whatever is showing.
      if (destination.to === "readiness" || destination.to === "about") {
        if (destination.to === "about") openAbout();
        else openReadiness();
        return;
      }
      setSettingsOpen(false);
      setFindOpen(false);
      openDestination(destination);
    };
  }, [openReadiness, openAbout, setSettingsOpen, setFindOpen]);
  useEffect(() => {
    const controller = createAppearance(undefined, undefined, undefined, (theme) => {
      void window.spi.setAppearance?.(theme);
    });
    setAppearance(controller);
    setTheme(controller.pin);
    const unsubscribe = window.spi.onMessage((input) => {
      // Validated once here: the stores share the message, so none may change it.
      const parsed = parseMessage(input);
      if (!parsed.ok) {
        setError("Invalid host message");
        return;
      }
      const { message } = parsed;
      for (const store of [threadStore, changesStore, publicationStore]) {
        try {
          store.getState().receive(message);
        } catch (reason) {
          console.error("A window store failed to take a host message", reason);
        }
      }
      try {
        watchStore.getState().receive(message);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
      hostMessages.dispatch(message);
    });
    const unroute = window.spi.onNavigate?.((input) => routeDestination.current(input));
    window.addEventListener(ROLLOUT_COMMAND_EVENT, sendRolloutCommand);
    return () => {
      window.removeEventListener(ROLLOUT_COMMAND_EVENT, sendRolloutCommand);
      controller.dispose();
      unsubscribe();
      unroute?.();
    };
  }, []);
  return { theme, pinTheme, error };
}
