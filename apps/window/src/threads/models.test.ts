// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ModelCatalogResult } from "@spi-code/contracts";
import { afterEach, expect, it, vi } from "vitest";
import {
  AUTO,
  MODELS_STORAGE_KEY,
  readModelPrefs,
  showModel,
  startOn,
  toggleStar,
} from "./model-prefs.js";
import { catalogModels, pickerModels, settingsModels, startChoice } from "./models.js";

type Model = ModelCatalogResult["models"][number];
const catalog = (...models: (string | Model)[]): ModelCatalogResult => ({
  models: models.map((model) => (typeof model === "string" ? { id: model, name: model } : model)),
});
const names = (models: readonly { name: string }[]) => models.map(({ name }) => name);
const off = (id: string, state: "disabled" | "unconfigured" | "not known"): Model => ({
  id,
  name: id,
  policy: { state, reason: "not known" },
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem(MODELS_STORAGE_KEY);
});

it("orders Copilot's list by maker, family and version, and leaves Auto to the picker", () => {
  const { models } = catalogModels(
    // The order Copilot sent on 2026-12-23.
    catalog(
      { id: AUTO, name: "Auto" },
      "Claude Sonnet 5.5",
      "Claude Sonnet 5",
      "Claude Opus 5.5",
      "Claude Haiku 5.5",
      "Claude Haiku 4.5",
      "GPT-6.2 Sol",
      "GPT-6.2 Astra",
      "GPT-6 Sol",
      "GPT-6 Luna",
      "GPT-5.3-Codex",
      "MAI Code 2",
      "MAI Code 2 Flash",
      "Grok 4.7",
      "Claude Opus 5.6",
      "Claude Sonnet 5.6",
      "GPT-6.3 Astra",
    ),
  );
  expect(names(models)).toEqual([
    "Claude Opus 5.6",
    "Claude Opus 5.5",
    "Claude Sonnet 5.6",
    "Claude Sonnet 5.5",
    "Claude Sonnet 5",
    "Claude Haiku 5.5",
    "Claude Haiku 4.5",
    "GPT-6.3 Astra",
    "GPT-6.2 Sol",
    "GPT-6.2 Astra",
    "GPT-6 Sol",
    "GPT-6 Luna",
    "GPT-5.3-Codex",
    "MAI Code 2",
    "MAI Code 2 Flash",
    "Grok 4.7",
  ]);
});

it("offers a model with no policy, and only the levels a message can carry", () => {
  const { models } = catalogModels(
    catalog({
      id: "luna",
      name: "Luna",
      reasoning: { supported: true, levels: ["none", "xhigh", "ultra"], defaultLevel: "xhigh" },
    }),
  );
  expect(models).toMatchObject([{ policy: "enabled", reasoningEfforts: ["none", "xhigh"] }]);
});

it("groups the picker and Settings from the same choices, with what the account can't use apart", () => {
  const { models } = catalogModels(
    catalog(
      "a",
      "b",
      "c",
      "d",
      off("x", "disabled"),
      off("y", "unconfigured"),
      off("z", "not known"),
    ),
  );
  const prefs = { starred: ["c", "x", "gone", "a"], hidden: ["b", "y"], start: AUTO };
  const picker = pickerModels(models, prefs, "d");
  expect([names(picker.starred), names(picker.rest), names(picker.unusable)]).toEqual([
    ["c", "a"],
    ["d"],
    ["x", "z"],
  ]);
  expect(names(pickerModels(models, prefs, "b").rest)).toEqual(["b", "d"]);
  const settings = settingsModels(models, prefs);
  expect([
    names(settings.shown),
    names(settings.hidden),
    names(settings.notEnabled),
    names(settings.notKnown),
  ]).toEqual([["a", "c", "d"], ["b"], ["x", "y"], ["z"]]);
});

it("starts on Auto once the catalog shows the chosen model is gone or can't be used", () => {
  const prefs = { starred: [], hidden: [], start: "a" };
  expect(startChoice(null, prefs)).toEqual({ model: "a" });
  expect(startChoice(catalog("a"), prefs)).toEqual({ model: "a" });
  expect(startChoice(catalog("b"), prefs)).toEqual({ model: AUTO });
  expect(startChoice(catalog(off("a", "disabled")), prefs)).toEqual({ model: AUTO });
});

it("keeps stars, hidden models and the start model in step, across a reload", () => {
  toggleStar("a");
  toggleStar("b");
  startOn("a");
  showModel("a", false);
  const saved = { starred: ["b"], hidden: ["a"], start: AUTO };
  expect(readModelPrefs()).toEqual(saved);
  expect(JSON.parse(localStorage.getItem(MODELS_STORAGE_KEY) ?? "")).toEqual(saved);
  toggleStar("a");
  expect(readModelPrefs()).toEqual({ starred: ["b", "a"], hidden: [], start: AUTO });
});

it.each(["{not json", "[]", "null", '{"starred":"a","hidden":[1,""],"start":3}'])(
  "reads damaged choices %s as none",
  (raw) => {
    localStorage.setItem(MODELS_STORAGE_KEY, raw);
    expect(readModelPrefs()).toEqual({ starred: [], hidden: [], start: AUTO });
  },
);

it("takes a model saved as both hidden and starred or started on as hidden", () => {
  localStorage.setItem(
    MODELS_STORAGE_KEY,
    JSON.stringify({ starred: ["a", "b"], hidden: ["a"], start: "a" }),
  );
  expect(readModelPrefs()).toEqual({ starred: ["b"], hidden: ["a"], start: AUTO });
});
