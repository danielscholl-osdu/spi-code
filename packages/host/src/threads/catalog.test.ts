// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { projectCatalog } from "./catalog.js";

type Catalog = Parameters<typeof projectCatalog>[0];

const read = (multiplier: number, usedRequests: number) =>
  projectCatalog({
    catalog: { models: [{ id: "model", name: "Model", billing: { multiplier } }] },
    login: "recorded-account",
    premium: { isUnlimitedEntitlement: false, entitlementRequests: 300, usedRequests },
  } as Catalog);

it.each([
  { multiplier: 0.33, used: 0 },
  { multiplier: 0, used: 0.33 },
])("keeps a multiplier of $multiplier and $used requests used", ({ multiplier, used }) => {
  const { models, usage } = read(multiplier, used);
  expect(models[0]?.multiplier).toBe(multiplier);
  expect(usage).toMatchObject({ used, entitlement: 300 });
});
