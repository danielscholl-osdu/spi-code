// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ViewSnapshot } from "@spi-code/contracts";
import { openHold } from "../views/environment/hold.js";
import { runningFact } from "../views/environment/lead.js";

/** ok is a fine word on a green tint, warn and bad a count, plain a state core did not read. */
export type StripTone = "ok" | "warn" | "bad" | "plain";

/** A state field's word or count, and the sentence behind it for its hover and accessible name. */
export type StripState = {
  text: string;
  tone: StripTone;
  label: string;
  classification:
    | "fine"
    | "unread"
    | "maintenance"
    | "refreshing"
    | "failed"
    | "pending"
    | "stopped"
    | "waiting";
  count?: number;
};

export const NOT_READ = "not read yet";

/** The strip's fields; next sync is absent when the snapshot carries none. */
export type StripFields = {
  environment: StripState;
  template: StripState;
  nextSync?: string;
};

type Rollout = Extract<
  NonNullable<NonNullable<ViewSnapshot["briefing"]["places"]>[number]["visual"]>,
  { kind: "rollout" }
>;

const list = (names: readonly string[]) => names.join(", ");
const state = (
  name: string,
  text: string,
  tone: StripTone,
  sentence: string,
  classification: StripState["classification"],
  count?: number,
): StripState => ({
  text,
  tone,
  label: `${name}: ${text}. ${sentence}`,
  classification,
  ...(count !== undefined ? { count } : {}),
});

function templateState(rollout: Rollout | undefined, fleet: readonly string[]): StripState {
  if (!rollout || rollout.slots.length === 0 || fleet.length === 0)
    return state("Templates", NOT_READ, "plain", "The template rollout was not read.", "unread");
  const of = (...states: string[]) =>
    rollout.slots.filter(({ state }) => states.includes(state)).map(({ service }) => service);
  const failed = of("broken");
  const pending = of("empty", "occupied", "waiting");
  const slotted = new Set(rollout.slots.map(({ service }) => service));
  const unread = [...of("unknown"), ...fleet.filter((service) => !slotted.has(service))];
  const target = rollout.target.slice(0, 7);
  const notRead = unread.length > 0 ? ` Not read yet on ${list(unread)}.` : "";
  const pendingOn = pending.length > 0 ? `pending on ${list(pending)}` : "";
  if (failed.length > 0)
    return state(
      "Templates",
      `${failed.length} failed`,
      "bad",
      `Template ${target} failed on ${list(failed)}${pendingOn ? `; ${pendingOn}` : ""}.${notRead}`,
      "failed",
      failed.length,
    );
  if (pending.length > 0)
    return state(
      "Templates",
      `${pending.length} pending`,
      "warn",
      `Template ${target} is ${pendingOn}.${notRead}`,
      "pending",
      pending.length,
    );
  if (unread.length > 0)
    return state(
      "Templates",
      NOT_READ,
      "plain",
      `Template ${target} was not read on ${list(unread)}.`,
      "unread",
    );
  return state("Templates", "Current", "ok", `Every fork is on template ${target}.`, "fine");
}

function environmentState(snapshot: ViewSnapshot): StripState {
  const fact = runningFact(snapshot);
  const { deployable } = snapshot.briefing.environment;
  if (!fact?.figure.trim() || fact.figure === "?")
    return state(
      "Environment",
      NOT_READ,
      "plain",
      "The environment's state was not read.",
      "unread",
    );
  const version = fact.figure;
  const hold = openHold(snapshot);
  const held = hold?.label
    ? `${version} has been in maintenance for ${hold.label}`
    : `${version} is in maintenance`;
  if (fact.tone === "warn") {
    const run = fact.sub.split(" · ")[0]?.trim() || "a run is in flight";
    return state("Environment", `Maintenance · ${run}`, "warn", `${held}; ${run}.`, "refreshing");
  }
  if (hold || deployable === "no")
    return state(
      "Environment",
      hold?.label ? `Maintenance ${hold.label}` : "Maintenance",
      "bad",
      snapshot.briefing.today?.fleet?.environment.resetsNotRead
        ? `${held}; its resets were not read.`
        : `${held}, and nothing is running to clear it.`,
      "maintenance",
    );
  if (deployable === "yes")
    return state("Environment", "Ready", "ok", `${version} is ready.`, "fine");
  return state("Environment", NOT_READ, "plain", `The state of ${version} was not read.`, "unread");
}

/** The strip's fields from a snapshot. */
export function selectStrip(snapshot: ViewSnapshot): StripFields {
  const rollout = snapshot.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  const fields: StripFields = {
    environment: environmentState(snapshot),
    template: templateState(
      rollout?.kind === "rollout" ? rollout : undefined,
      snapshot.stations.map(({ service }) => service),
    ),
  };
  const { nextSyncAt } = snapshot.briefing;
  if (nextSyncAt !== undefined) fields.nextSync = nextSyncAt;
  return fields;
}
