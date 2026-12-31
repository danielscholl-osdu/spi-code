// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { IdentifierSchema } from "@spi-code/contracts";
import { openFreshness } from "../components/sweep/reveal.js";
import { watchStore } from "../store/watch.js";
import { openTodayRow } from "../views/today/Table.js";
import { navigate } from "./navigation.js";

/** The closed set of places desktop main can send the window to, as preload.cjs passes them. */
export type WindowDestination =
  | { to: "evidence" }
  | { to: "readiness" }
  | { to: "about" }
  | { to: "rollout" }
  | { to: "today"; item: string }
  | { to: "thread"; id: string };

export function parseDestination(input: unknown): WindowDestination | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const keys = Object.keys(input);
  if (
    keys.length === 2 &&
    keys.includes("to") &&
    keys.includes("item") &&
    "to" in input &&
    input.to === "today" &&
    "item" in input
  ) {
    const item = IdentifierSchema.max(256).safeParse(input.item);
    if (
      item.success &&
      item.data.trim() === item.data &&
      !["__proto__", "constructor", "prototype"].includes(item.data) &&
      !/(?:^|[:/\\])\.\.(?:[/\\]|$)/.test(item.data) &&
      !/%2e|\.\.(?:%2f|\/)|(?:%2f|\/)\.\./i.test(item.data) &&
      !/^(?:[./~\\]|[a-z]:\/|(?:https?|file|data|javascript|vbscript|mailto):)|\\|:\/\/|[\p{Cc}\u2028\u2029]/iu.test(
        item.data,
      ) &&
      (!item.data.includes("/") || /^[a-z][a-z0-9-]*:/i.test(item.data))
    )
      return { to: "today", item: item.data };
    return undefined;
  }
  if (keys.length === 2 && "to" in input && input.to === "thread" && "id" in input) {
    const { id } = input;
    return typeof id === "string" && id !== "new" && /^[A-Za-z0-9-]{1,128}$/.test(id)
      ? { to: "thread", id }
      : undefined;
  }
  if (keys.length !== 1 || keys[0] !== "to") return undefined;
  const to = (input as { to: unknown }).to;
  return to === "evidence" || to === "readiness" || to === "about" || to === "rollout"
    ? { to }
    : undefined;
}

/** Native tray and notification clicks use the same validated route as the preload. A
 * readiness or About click means Settings, which the shell owns and opens itself. */
export function openDestination(input: unknown) {
  const destination = parseDestination(input);
  if (destination?.to === "evidence") openFreshness(watchStore.getState().snapshot);
  else if (destination?.to === "today")
    openTodayRow(watchStore.getState().snapshot?.body.briefing.lines, destination.item);
  else if (destination?.to === "rollout") window.location.hash = "#rollout";
  else if (destination?.to === "thread") navigate({ kind: "thread", id: destination.id });
}
