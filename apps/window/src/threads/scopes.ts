// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { canonicalRoute, type Route } from "../app/navigation.js";
import { treeServices } from "../app/queue.js";
import type { IconName } from "../components/icons/Icon.js";

export const PROGRAM = "program";

/** What the window calls the Program scope where a thread starts: the picker, the draft and the tab row. */
export const ALL_SERVICES = "All services";

/** The scopes that are a place rather than a fork, in sidebar order, with the name the host gives Copilot and the Today tab they read. */
export const PLACE_SCOPES = [
  {
    id: "environment",
    label: "Stack",
    said: "Environment",
    icon: "server",
    repository: "osdu-spi-stack",
    route: { kind: "today", tab: "stack" },
  },
  {
    id: "template",
    label: "Template",
    said: "Template",
    icon: "layers",
    repository: "osdu-spi",
    route: { kind: "today", tab: "template" },
  },
] as const satisfies readonly {
  id: string;
  label: string;
  said: string;
  icon: IconName;
  repository: string;
  route: Route;
}[];

const place = (scope: string) => PLACE_SCOPES.find(({ id }) => id === scope);

export const scopeLabel = (scope: string): string =>
  scope === PROGRAM ? "Program" : (place(scope)?.label ?? scope);

export const scopeIcon = (scope: string): IconName =>
  scope === PROGRAM ? "sun" : (place(scope)?.icon ?? "box");

/** What picking the scope decides, in one line under it. */
export const scopeSays = (scope: string): string =>
  scope === PROGRAM
    ? "Copilot reads every service and changes no code"
    : `Copilot works in the ${place(scope)?.repository ?? scope} repository`;

/** Whether a thread can start in the scope: a fork the sweep lists, a place scope or the program. */
export function canStartIn(scope: string, tree: readonly { id: string }[] | undefined): boolean {
  return scope === PROGRAM || place(scope) !== undefined || treeServices(tree).includes(scope);
}

/** Find's ask scope for a page: the open service, Template on its tab, Environment on Stack; otherwise Program. */
export function scopeOfRoute(destination: Route | undefined): string {
  const route = destination && canonicalRoute(destination);
  if (route?.kind === "service") return route.id;
  if (route?.kind !== "today") return PROGRAM;
  return PLACE_SCOPES.find((entry) => entry.route.tab === route.tab)?.id ?? PROGRAM;
}
