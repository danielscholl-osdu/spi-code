// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isMacPlatform } from "../app/shortcuts.js";
import { stubActEnvironment } from "../test-utils/harness.js";
import { FIXTURE_MODELS } from "./fixture.test-helper.js";
import { ModelPicker, type ModelPickerProps } from "./ModelPicker.js";
import { MODELS_STORAGE_KEY } from "./model-prefs.js";

let root: Root;
let host: HTMLDivElement;
let restoreAct: () => void;
const onChoose = vi.fn();

beforeEach(() => {
  restoreAct = stubActEnvironment();
  localStorage.setItem(
    MODELS_STORAGE_KEY,
    JSON.stringify({ starred: ["gpt-6.1-sol", "claude-opus-5.5"] }),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.removeItem(MODELS_STORAGE_KEY);
  onChoose.mockClear();
  restoreAct();
});

const popup = () => document.querySelector<HTMLElement>(".model-picker");
const rows = (label: string) =>
  [
    ...(popup()?.querySelectorAll(
      `ul[aria-label="${label}"] li > .model-picker-name > span:first-child`,
    ) ?? []),
  ].map(({ textContent }) => textContent);
const named = (name: string | RegExp) => {
  const found = [...(popup()?.querySelectorAll("button") ?? [])].find((button) => {
    const label = button.getAttribute("aria-label") ?? button.textContent ?? "";
    return typeof name === "string" ? label === name : name.test(label);
  });
  if (!found) throw new Error(`No button ${name}`);
  return found;
};
const click = (element: HTMLElement) => act(async () => element.click());
const chip = () => host.querySelector("button") as HTMLElement;
const press = (key: string) =>
  act(async () => {
    const mac = isMacPlatform();
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key, metaKey: mac, ctrlKey: !mac, bubbles: true }),
    );
  });
async function open(props: Partial<ModelPickerProps> = {}) {
  await act(async () =>
    root.render(
      <ModelPicker
        models={FIXTURE_MODELS}
        choice={{ model: "auto" }}
        onChoose={onChoose}
        {...props}
      />,
    ),
  );
  await click(chip());
}
async function search(text: string) {
  const input = popup()?.querySelector("input") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("numbers Fusion and the starred models in the order they show, only while it is open", async () => {
  await open();
  expect(rows("Copilot Fusion and starred models")).toEqual([
    "Copilot Fusion",
    "GPT-6.1 Sol",
    "Claude Opus 5.5",
  ]);
  expect(rows("Models")).toEqual(["Claude Sonnet 5.5", "GPT-6 mini"]);
  await press("3");
  expect(onChoose).toHaveBeenLastCalledWith({ model: "claude-opus-5.5", effort: "high" });
  expect(popup()).toBeNull();

  onChoose.mockClear();
  await press("2");
  expect(onChoose).not.toHaveBeenCalled();

  await click(chip());
  await search("opus");
  expect(rows("Copilot Fusion and starred models")).toEqual(["Claude Opus 5.5"]);
  await press("2");
  expect(onChoose).not.toHaveBeenCalled();
  await press("1");
  expect(onChoose).toHaveBeenLastCalledWith({ model: "claude-opus-5.5", effort: "high" });
});

it("moves a starred model up with focus on its star", async () => {
  await open();
  const star = named("Star GPT-6 mini");
  star.focus();
  await click(star);
  expect(rows("Copilot Fusion and starred models").at(-1)).toBe("GPT-6 mini");
  expect(document.activeElement).toBe(named("Star GPT-6 mini"));
  expect(onChoose).not.toHaveBeenCalled();
});

it("lists the chosen model's own levels, and none for a model without them", async () => {
  await open({ choice: { model: "claude-sonnet-5.5", effort: "high" } });
  const levels = () => rows("Reasoning");
  expect(levels()).toEqual(["Low", "Medium", "High"]);
  await click(named(/^Claude Sonnet 5\.5/));
  expect(onChoose).not.toHaveBeenCalled();
  expect(popup()).not.toBeNull();
  await click(named("Low"));
  expect(onChoose).toHaveBeenLastCalledWith({ model: "claude-sonnet-5.5", effort: "low" });
  expect(popup()).toBeNull();

  await open({ choice: { model: "gpt-6.1-sol" } });
  expect(levels()).toEqual([]);
});

it("chooses neither a model the account can't use nor a level of one", async () => {
  await open({
    fusionTiers: [
      { tier: "standard", name: "Standard", enabled: true, visible: true },
      { tier: "high", name: "High", enabled: false, visible: true },
      { tier: "max", name: "Max", enabled: true, visible: false },
    ],
  });
  await click(named("High"));
  expect(onChoose).not.toHaveBeenCalled();
  expect(rows("Fusion levels")).toEqual(["Standard", "High"]);
  await click(named(/^Gemini 3 Pro/));
  expect(onChoose).not.toHaveBeenCalled();
  await click(named("Standard"));
  expect(onChoose).toHaveBeenCalledWith({ model: "auto", fusionTier: "standard" });
  onChoose.mockClear();

  await open({
    models: FIXTURE_MODELS.map((model) =>
      model.id === "claude-sonnet-5.5" ? { ...model, policy: "disabled" as const } : model,
    ),
    choice: { model: "claude-sonnet-5.5", effort: "high" },
  });
  await click(named("Low"));
  expect(onChoose).not.toHaveBeenCalled();
});

it("names a model the catalog does not list by its id, never Auto", async () => {
  await open({ models: [], choice: { model: "retired-1", effort: "xhigh" } });
  expect(chip().getAttribute("aria-label")).toBe("Model: retired-1 · Extra high");
});
