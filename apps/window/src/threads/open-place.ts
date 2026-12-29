// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { StepPlace } from "@spi-code/contracts";
import { navigate, type Route } from "../app/navigation.js";
import { surfaceStore } from "./surface-store.js";

/** The page behind what a step read. */
export function openPlace(threadId: string, place: StepPlace): void {
  if (place.kind === "changes") {
    surfaceStore.getState().show(threadId, "changes");
    return;
  }
  const route: Route =
    place.kind === "service"
      ? { kind: "service", id: place.service }
      : place.kind === "upstream"
        ? { kind: "upstream" }
        : place.kind === "rollout"
          ? { kind: "rollout" }
          : place.kind === "today"
            ? { kind: "today" }
            : { kind: "today", tab: place.kind };
  navigate(route);
}
