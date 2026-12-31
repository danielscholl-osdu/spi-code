// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ModelPrefs, showModel, toggleStar } from "../threads/model-prefs.js";

/**
 * One opening of Settings, as Models sees it. The list is settled when Settings opens: a model
 * switched off stays in place, dimmed, until the next opening.
 */
export interface ModelVisit {
  readonly hiddenAtOpen: ReadonlySet<string>;
  /** Models switched off during this visit. */
  readonly hiddenDuring: ReadonlySet<string>;
  /** The star each switch-off took, by its place among the stars, to give back if switched on. */
  readonly stars: ReadonlyMap<string, number>;
  readonly showHidden: boolean;
}

export const openVisit = (prefs: Pick<ModelPrefs, "hidden">): ModelVisit => ({
  hiddenAtOpen: new Set(prefs.hidden),
  hiddenDuring: new Set(),
  stars: new Map(),
  showHidden: false,
});

/** The models listed: those shown, those switched off during the visit, and while Show hidden is ticked, all. */
export function visitList<T extends { id: string }>(
  models: readonly T[],
  prefs: Pick<ModelPrefs, "hidden">,
  visit: ModelVisit,
): T[] {
  return models.filter(
    ({ id }) => visit.showHidden || !prefs.hidden.includes(id) || visit.hiddenDuring.has(id),
  );
}

/** Show hidden is offered only when a model the account can use was hidden when Settings opened. */
export const offersShowHidden = (models: readonly { id: string }[], visit: ModelVisit) =>
  models.some(({ id }) => visit.hiddenAtOpen.has(id));

/** Switches a model on or off; switching it back on returns the star switching it off took. */
export function switchModel(visit: ModelVisit, id: string, on: boolean): ModelVisit {
  const stars = new Map(visit.stars);
  if (on) {
    showModel(id, true, stars.get(id));
    stars.delete(id);
    return { ...visit, stars };
  }
  const at = showModel(id, false);
  if (at >= 0) stars.set(id, at);
  return { ...visit, stars, hiddenDuring: new Set(visit.hiddenDuring).add(id) };
}

/** Stars or unstars a model; starring a hidden one shows it. Either way its taken star is not returned. */
export function starModel(visit: ModelVisit, id: string): ModelVisit {
  toggleStar(id);
  if (!visit.stars.has(id)) return visit;
  const stars = new Map(visit.stars);
  stars.delete(id);
  return { ...visit, stars };
}
