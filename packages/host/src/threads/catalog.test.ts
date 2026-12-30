// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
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

it("projects the three managed Fusion tiers from SDK 2.0.9 in server order", () => {
  const auto = JSON.parse(
    readFileSync(new URL("../../test/traces/fusion/catalog.json", import.meta.url), "utf8"),
  ) as NonNullable<Catalog["catalog"]["auto"]>;
  const projected = (tiers: typeof auto.tiers) =>
    projectCatalog({
      catalog: { models: [], auto: { ...auto, tiers } },
      login: undefined,
      premium: undefined,
    }).fusionTiers;
  expect(projected(auto.tiers)).toEqual([
    { tier: "standard", name: "Standard", enabled: true, visible: true },
    { tier: "high", name: "High", enabled: true, visible: true },
    { tier: "max", name: "Max", enabled: true, visible: true },
  ]);
  const standard = auto.tiers[0];
  const high = auto.tiers[1];
  const max = auto.tiers[2];
  if (!standard || !high || !max) throw new Error("Incomplete tier capture");
  expect(
    projected([
      { ...standard, status: { enabled: true } },
      { ...high, status: { enabled: false, pickerVisible: true } },
      { ...max, status: { enabled: true, pickerVisible: false } },
    ]),
  ).toEqual([
    { tier: "standard", name: "Standard", enabled: true, visible: true },
    { tier: "high", name: "High", enabled: false, visible: true },
    { tier: "max", name: "Max", enabled: true, visible: false },
  ]);
  expect(projected([])).toBeUndefined();
});
