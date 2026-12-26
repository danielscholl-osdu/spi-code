// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { PlaceId, PlaceVisual } from "@spi-code/contracts";
import { buildModel } from "@spi-code/core";
import { describe, expect, it } from "vitest";

import { busyInput, unreadForksInput } from "../../test/watch/snapshot-fixture.js";
import { projectWatch, type WatchInput } from "./project.js";

function visual<K extends PlaceVisual["kind"]>(input: WatchInput, place: PlaceId, kind: K) {
  const value = projectWatch(input).briefing.places?.find((row) => row.place === place)?.visual;
  expect(value?.kind).toBe(kind);
  if (value?.kind !== kind) throw new Error(`Missing ${place} visual`);
  return value as Extract<PlaceVisual, { kind: K }>;
}
const modelOf = (input: WatchInput) =>
  buildModel(input.facts, input.context.clock.now(), {}, input.context);

describe("Today place micro-visuals (PS-03, PS-09)", () => {
  it("uses verified adoption for done rollout slots and leaves unread forks unknown", () => {
    for (const input of [busyInput(), unreadForksInput()]) {
      const model = modelOf(input);
      const rollout = visual(input, "engineering", "rollout");
      expect(rollout.slots.map((slot) => slot.service)).toEqual(
        model.lines.map((line) => line.fork.id),
      );
      expect(rollout.slots.filter((slot) => slot.state === "done")).toHaveLength(
        model.template.verified,
      );
      expect(rollout.target).toBe(model.rollout?.target.sha ?? model.template.head?.sha);
      for (const row of model.template.rows.filter((row) => row.behind === undefined))
        expect(rollout.slots.find((slot) => slot.service === row.service)?.state).toBe("unknown");
    }
  });
});
