// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type CoreContext, fleetOf, type Rollout, type ServiceDef } from "@spi-code/core";

export function snapshotContext(
  ctx: CoreContext,
  services: readonly ServiceDef[] | undefined,
  rollout: Rollout | null | undefined,
): CoreContext {
  if (services === undefined && rollout === undefined) return ctx;
  const withFleet =
    services === undefined
      ? ctx
      : { ...ctx, fleet: fleetOf(services, ctx.stackRepo, ctx.fleet.coreLib) };
  if (rollout === undefined) return withFleet;
  const { rollout: _previous, ...withoutRollout } = withFleet;
  return rollout === null ? withoutRollout : { ...withoutRollout, rollout };
}
