// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type CoreContext, fleetOf, type ServiceDef } from "@spi-code/core";

export function snapshotContext(
  ctx: CoreContext,
  services: readonly ServiceDef[] | undefined,
): CoreContext {
  return services === undefined
    ? ctx
    : { ...ctx, fleet: fleetOf(services, ctx.stackRepo, ctx.fleet.coreLib) };
}
