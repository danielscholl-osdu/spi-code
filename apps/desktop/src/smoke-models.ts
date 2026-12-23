// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

const CHOICES = { starred: ["starred"], hidden: ["hidden"], start: "auto" };

/** Stars one of MODELS and hides another, as Settings › Models saves it. */
export const CHOOSE_MODELS = `localStorage.setItem("spi-code.models", ${JSON.stringify(JSON.stringify(CHOICES))})`;

/** A model list with one model in each group Settings › Models draws. */
export const MODELS = {
  models: [
    { id: "starred", name: "Claude Opus 5.6" },
    { id: "shown", name: "GPT-6.2 Sol" },
    { id: "hidden", name: "GPT-6 Luna" },
    { id: "off", name: "Grok 4.7", policy: { state: "disabled", reason: "not known" } },
  ],
};
