// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ModelCatalogResult, PROTOCOL_VERSION } from "@spi-code/contracts";
import { afterEach, expect, it, vi } from "vitest";
import {
  AUTO,
  MODELS_STORAGE_KEY,
  readModelPrefs,
  showModel,
  startOn,
  toggleStar,
} from "./model-prefs.js";
import {
  catalogModels,
  displayedChoice,
  FUSION_START,
  pickerModels,
  settingsModels,
  startChoice,
} from "./models.js";
import { createThreadStore } from "./store.js";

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

it.each([
  [
    "none used",
    { used: 0, entitlement: 1500, resetAt: "not known" },
    { login: "operator", usedPercent: 0 },
  ],
  [
    "some used",
    { used: 615, entitlement: 1500, resetAt: "not known" },
    { login: "operator", usedPercent: 41 },
  ],
  [
    "use not read",
    { used: "not known", entitlement: 1500, resetAt: "not known" },
    { login: "operator" },
  ],
  [
    "no share to work out",
    { used: 12, entitlement: "unlimited", resetAt: "not known" },
    { login: "operator" },
  ],
  ["nothing read", "not known", { login: "operator" }],
] as const)("says the share of premium requests used with %s", (_name, usage, account) => {
  const read = catalogModels({ ...catalog("a"), account: { login: "operator" }, usage });
  expect(read.account).toEqual(account);
});

it("keeps a multiplier of 0 or a part of 1, and leaves out one Copilot did not say", () => {
  const { models } = catalogModels(
    catalog(
      { id: "a", name: "a", multiplier: 0.33 },
      { id: "b", name: "b", multiplier: 0 },
      { id: "c", name: "c", multiplier: "not known" },
      "d",
    ),
  );
  expect(models.map((model) => [model.id, "multiplier" in model, model.multiplier])).toEqual([
    ["a", true, 0.33],
    ["b", true, 0],
    ["c", false, undefined],
    ["d", false, undefined],
  ]);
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

it("says where hiding took a star from, and puts it back there when asked", () => {
  for (const id of ["a", "b", "c"]) toggleStar(id);
  expect(showModel("b", false)).toBe(1);
  expect(showModel("d", false)).toBe(-1);
  expect(readModelPrefs().starred).toEqual(["a", "c"]);
  expect(showModel("b", true, 1)).toBe(-1);
  expect(readModelPrefs()).toEqual({ starred: ["a", "b", "c"], hidden: ["d"], start: AUTO });
  showModel("c", false);
  showModel("c", true, 9);
  expect(readModelPrefs().starred).toEqual(["a", "b", "c"]);
  showModel("d", true);
  expect(readModelPrefs()).toEqual({ starred: ["a", "b", "c"], hidden: [], start: AUTO });
  showModel("b", true);
  expect(readModelPrefs().starred).toEqual(["a", "b", "c"]);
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

it.each([
  ["gh", "completed", true],
  ["gh", "failed", true],
  ["gh", "waiting", false],
  ["glab", "completed", false],
] as const)(
  "refreshes the Fusion choice after %s sign-in reports %s when needed",
  (tool, state, refresh) => {
    const post = vi.fn();
    const store = createThreadStore(post);
    const receiveCatalog = (id: string, payload: ModelCatalogResult) =>
      store.getState().receive({
        version: PROTOCOL_VERSION,
        kind: "response",
        id,
        type: "models.result",
        payload,
      });
    const tier = (tier: "standard" | "high") => ({
      tier,
      name: tier,
      enabled: true,
      visible: true,
    });
    receiveCatalog("before", { models: [], fusionTiers: [tier("standard")] });
    const choice = () => displayedChoice(FUSION_START, store.getState().catalog);
    expect(choice()).toMatchObject({ fusionTier: "standard" });

    store.getState().receive({
      version: PROTOCOL_VERSION,
      kind: "event",
      id: "signin-progress",
      type: "setup.signin.progress",
      payload:
        state === "failed"
          ? { tool, state, requestId: "signin", reason: "Sign-in failed." }
          : { tool, state, requestId: "signin" },
    });

    if (refresh) {
      expect(store.getState().catalog).toBeNull();
      expect(choice()).toMatchObject({ fusionTier: "high" });
      expect(post).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "models.list" }),
      );
      receiveCatalog(post.mock.calls[0]?.[0].id, { models: [], fusionTiers: [tier("high")] });
      expect(choice()).toMatchObject({ fusionTier: "high" });
    } else {
      expect(post).not.toHaveBeenCalled();
      expect(choice()).toMatchObject({ fusionTier: "standard" });
    }
  },
);
