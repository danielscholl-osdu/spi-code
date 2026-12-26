// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Route } from "./routes.js";

const SERVICE_PREFIX = "service:";

/** The services a sweep's tree names, in its order. */
export function treeServices(tree: readonly { id: string }[] | undefined): string[] {
  return (tree ?? [])
    .filter(({ id }) => id.startsWith(SERVICE_PREFIX))
    .map(({ id }) => id.slice(SERVICE_PREFIX.length));
}

/**
 * The thing's page a queue item's scope names. The fleet, a list of forks or a repository that is
 * not a thing has no page.
 */
export function scopeRoute(scope: string, services: readonly string[]): Route | undefined {
  if (scope === "Environment" || scope === "osdu-spi-stack") return { kind: "environment" };
  if (scope === "osdu-spi") return { kind: "engineering-system" };
  if (services.includes(scope)) return { kind: "service", id: scope };
  return undefined;
}
