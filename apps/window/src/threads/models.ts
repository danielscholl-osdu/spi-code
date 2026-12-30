// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  availableFusionTier,
  type ModelCatalogResult,
  ReasoningEffortSchema,
} from "@spi-code/contracts";
import { AUTO, type ModelPrefs } from "./model-prefs.js";
import type { CopilotAccount, ModelChoice, ModelOption } from "./types.js";

const NOT_KNOWN = "not known";
const number = (value: unknown) => (typeof value === "number" ? value : undefined);

const EFFORT_WORDS: Readonly<Record<string, string>> = { xhigh: "Extra high" };
export const effortWords = (effort: string) =>
  EFFORT_WORDS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);

export const FUSION_NAME = "Copilot Fusion";
export const FUSION_START = { model: AUTO, fusionTier: "high" } as const satisfies ModelChoice;

export function displayedChoice(
  choice: ModelChoice,
  catalog: ModelCatalogResult | null,
): ModelChoice {
  if (choice.model !== AUTO) return choice;
  const fusionTier = availableFusionTier(
    choice.fusionTier ?? "high",
    catalog ? (catalog.fusionTiers ?? []) : undefined,
  );
  return { model: AUTO, ...(fusionTier ? { fusionTier } : {}) };
}

/** A model's name; one the catalog does not list reads as its id. */
export const modelName = (models: readonly ModelOption[], id: string | undefined) =>
  !id || id === AUTO ? "Auto" : (models.find((model) => model.id === id)?.name ?? id);

export const usable = (model: ModelOption) => model.policy === "enabled";

/** The maker, the family ("Claude Opus") and the version in a model's name. */
function named(name: string) {
  const version = /\d+(?:\.\d+)*/.exec(name);
  return {
    maker: /^[a-z]+/i.exec(name)?.[0].toLowerCase() ?? "",
    family: name.slice(0, version?.index ?? name.length).trim(),
    version: version?.[0].split(".").map(Number) ?? [],
  };
}

function newerFirst(a: readonly number[], b: readonly number[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const difference = (b[i] ?? 0) - (a[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/**
 * Makers in the order Copilot first lists them, each maker's families by their newest version, and
 * each family newest first. Ties keep Copilot's order.
 */
function inOrder(models: readonly ModelOption[]): ModelOption[] {
  const rows = models.map((model, at) => ({ model, at, ...named(model.name) }));
  const makers = [...new Set(rows.map(({ maker }) => maker))];
  const byVersion = [...rows].sort((a, b) => newerFirst(a.version, b.version) || a.at - b.at);
  const families = [...new Set(byVersion.map(({ family }) => family))];
  return byVersion
    .sort(
      (a, b) =>
        makers.indexOf(a.maker) - makers.indexOf(b.maker) ||
        families.indexOf(a.family) - families.indexOf(b.family),
    )
    .map(({ model }) => model);
}

/** The catalog as the picker and Settings read it; Auto is theirs, not one of its models. */
export function catalogModels(catalog: ModelCatalogResult | null): {
  models: ModelOption[];
  account?: CopilotAccount;
} {
  if (!catalog) return { models: [] };
  const models = inOrder(
    catalog.models
      .filter(({ id }) => id !== AUTO)
      .map((model): ModelOption => {
        const levels = model.reasoning?.levels;
        const fallback = model.reasoning?.defaultLevel;
        const multiplier = number(model.multiplier);
        return {
          id: model.id,
          name: model.name,
          policy: model.policy?.state ?? "enabled",
          ...(multiplier === undefined ? {} : { multiplier }),
          ...(Array.isArray(levels)
            ? {
                reasoningEfforts: levels.filter(
                  (level) => ReasoningEffortSchema.safeParse(level).success,
                ),
              }
            : {}),
          ...(fallback && fallback !== NOT_KNOWN ? { defaultReasoningEffort: fallback } : {}),
        };
      }),
  );
  const account = catalog.account;
  if (!account || account === NOT_KNOWN) return { models };
  const usage = catalog.usage === NOT_KNOWN ? undefined : catalog.usage;
  const used = number(usage?.used);
  const entitlement = number(usage?.entitlement);
  return {
    models,
    account: {
      login: account.login,
      ...(used !== undefined && entitlement
        ? { usedPercent: Math.round((used / entitlement) * 100) }
        : {}),
    },
  };
}

/** What choosing a model sends: its id and the level Copilot starts it on. */
export const choiceOf = (model: ModelOption): ModelChoice =>
  model.defaultReasoningEffort
    ? { model: model.id, effort: model.defaultReasoningEffort }
    : { model: model.id };

/**
 * What a new thread starts on. Until the catalog is read the setting stands as it is; once it is, a
 * model the account cannot use gives way to Auto.
 */
export function startChoice(catalog: ModelCatalogResult | null, { start }: ModelPrefs) {
  if (start === AUTO) return { model: AUTO };
  if (!catalog) return { model: start };
  const model = catalogModels(catalog).models.find(({ id }) => id === start);
  return model && usable(model) ? choiceOf(model) : { model: AUTO };
}

/** The picker's groups under Auto. A hidden model is left out unless the thread is on it. */
export function pickerModels(models: readonly ModelOption[], prefs: ModelPrefs, chosen: string) {
  const listed = models.filter(({ id }) => id === chosen || !prefs.hidden.includes(id));
  return {
    starred: prefs.starred.flatMap(
      (id) => listed.find((model) => model.id === id && usable(model)) ?? [],
    ),
    rest: listed.filter((model) => usable(model) && !prefs.starred.includes(model.id)),
    unusable: listed.filter((model) => !usable(model)),
  };
}

/** Settings › Models' groups. A model the account cannot use is neither shown nor hidden by the operator. */
export function settingsModels(models: readonly ModelOption[], prefs: ModelPrefs) {
  const own = models.filter(usable);
  return {
    shown: own.filter(({ id }) => !prefs.hidden.includes(id)),
    hidden: own.filter(({ id }) => prefs.hidden.includes(id)),
    notEnabled: models.filter(({ policy }) => policy === "disabled" || policy === "unconfigured"),
    notKnown: models.filter(({ policy }) => policy === NOT_KNOWN),
  };
}
