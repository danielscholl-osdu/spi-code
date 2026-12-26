// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { PLACE } from "./verify-places.mjs";

// The window's own type check covers this module, so this one does not follow it.
const navigation: string = "../apps/window/src/app/navigation.js";

it.each([
  "service/legal",
  "service/legal/upstream",
  "service/legal/upstream/pr%3A12",
  "service/legal/upstream/",
  "service/legal//pr%3A12",
  "service/legal/upstream/pr%3A12/more",
  "service/Legal",
])("takes %s as a place exactly when the window does", async (place) => {
  const { parseRoute } = await import(navigation);
  expect(PLACE.test(place)).toBe(parseRoute(`#${place}`) !== undefined);
});
