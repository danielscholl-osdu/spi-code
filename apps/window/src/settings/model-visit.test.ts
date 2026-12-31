// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, expect, it } from "vitest";
import { AUTO, MODELS_STORAGE_KEY, readModelPrefs } from "../threads/model-prefs.js";
import {
  type ModelVisit,
  offersShowHidden,
  openVisit,
  starModel,
  switchModel,
  visitList,
} from "./model-visit.js";

const models = ["a", "b", "c", "d"].map((id) => ({ id }));
const save = (prefs: { starred?: string[]; hidden?: string[]; start?: string }) =>
  localStorage.setItem(
    MODELS_STORAGE_KEY,
    JSON.stringify({ starred: [], hidden: [], start: AUTO, ...prefs }),
  );
const listed = (visit: ModelVisit) =>
  visitList(models, readModelPrefs(), visit).map(({ id }) => id);
const open = () => openVisit(readModelPrefs());

beforeEach(() => localStorage.removeItem(MODELS_STORAGE_KEY));
afterEach(() => localStorage.removeItem(MODELS_STORAGE_KEY));

it("lists the models shown when Settings opened, those switched on since, and every hidden one while Show hidden is ticked", () => {
  save({ hidden: ["c", "d"] });
  let visit = open();
  expect(listed(visit)).toEqual(["a", "b"]);
  expect(listed({ ...visit, showHidden: true })).toEqual(["a", "b", "c", "d"]);
  visit = switchModel(visit, "c", true);
  expect(listed(visit)).toEqual(["a", "b", "c"]);
  expect(readModelPrefs().hidden).toEqual(["d"]);
});

it("keeps a model switched off during the visit in place until the next opening", () => {
  save({ hidden: ["d"] });
  let visit = open();
  visit = switchModel(visit, "a", false);
  expect(readModelPrefs().hidden).toEqual(["d", "a"]);
  expect(listed(visit)).toEqual(["a", "b", "c"]);
  visit = switchModel(visit, "a", true);
  visit = switchModel(visit, "a", false);
  expect(listed(visit)).toEqual(["a", "b", "c"]);
  expect(listed(open())).toEqual(["b", "c"]);
});

it("offers Show hidden only when a model the account can use was hidden when Settings opened", () => {
  expect(offersShowHidden(models, open())).toBe(false);
  const visit = switchModel(open(), "a", false);
  expect(offersShowHidden(models, visit)).toBe(false);
  expect(offersShowHidden(models, open())).toBe(true);
  save({ hidden: ["gone"] });
  expect(offersShowHidden(models, open())).toBe(false);
  expect(open().showHidden).toBe(false);
});

it("takes a model's star when it is switched off and gives it back in its place when switched on again", () => {
  save({ starred: ["a", "b", "c"] });
  let visit = open();
  visit = switchModel(visit, "b", false);
  expect(readModelPrefs().starred).toEqual(["a", "c"]);
  visit = switchModel(visit, "b", true);
  expect(readModelPrefs().starred).toEqual(["a", "b", "c"]);
  expect(visit.stars.size).toBe(0);
});

it("gives no star back once the operator starred or unstarred the model since", () => {
  save({ starred: ["a", "b", "c"] });
  let visit = open();
  visit = switchModel(visit, "b", false);
  visit = starModel(visit, "b");
  expect(visit.stars.has("b")).toBe(false);
  visit = starModel(visit, "b");
  visit = switchModel(visit, "b", false);
  visit = switchModel(visit, "b", true);
  expect(readModelPrefs()).toMatchObject({ starred: ["a", "c"], hidden: [] });
});

it("shows a hidden model when it is starred", () => {
  save({ hidden: ["c"] });
  const visit = starModel(open(), "c");
  expect(readModelPrefs()).toMatchObject({ starred: ["c"], hidden: [] });
  expect(listed(visit)).toEqual(["a", "b", "c", "d"]);
});

it("moves new threads to Copilot Fusion when their start-on model is switched off, and keeps them there", () => {
  save({ start: "b" });
  let visit = switchModel(open(), "b", false);
  expect(readModelPrefs().start).toBe(AUTO);
  visit = switchModel(visit, "b", true);
  expect(readModelPrefs().start).toBe(AUTO);
  expect(listed(visit)).toEqual(["a", "b", "c", "d"]);
});
