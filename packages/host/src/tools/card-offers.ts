// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TurnRequest } from "@spi-code/threads";
import type { CardExecutor, CardStore } from "../cards/store.js";
import type { ScopeRegistry } from "../scopes/registry.js";
import type { GatedTool } from "./registry.js";
import type { ChangeOffer } from "./spi-reads.js";

export type ResolveCardFork = (name: string) => { repo: string } | { reason: string };

interface CardToolRegistration {
  description: ChangeOffer["description"];
  enabled(): boolean;
  bind(request: TurnRequest, fork: string | ResolveCardFork): GatedTool;
  execute: CardExecutor;
}

export function registerCardTools(
  scopes: ScopeRegistry,
  cards: Pick<CardStore, "register" | "hasExecutor">,
  registrations: readonly CardToolRegistration[],
) {
  for (const { description, execute } of registrations) cards.register(description.name, execute);

  const resolveFork: ResolveCardFork = (name) => {
    const forks = scopes.fleetForks();
    const repoName = name.toLowerCase();
    const matches = forks.filter(({ id, repo }) => id === name || repo.toLowerCase() === repoName);
    const [match] = matches;
    if (match && matches.length === 1) return { repo: match.repo };
    const known = forks.map(({ id, repo }) => `${id} (${repo})`).join(", ");
    return {
      reason: `${matches.length ? "Ambiguous" : "Unknown"} fleet fork. Known forks: ${known || "none"}.`,
    };
  };

  return (thread: TurnRequest["thread"]): readonly ChangeOffer[] => {
    if (
      thread.startedOn === "upstream" ||
      thread.landsIn?.target === "upstream" ||
      (thread.landsIn?.target === "request" && thread.landsIn.forge === "gitlab")
    )
      return [];
    const scope = scopes.lookup(thread.scope);
    const fork = scope?.kind === "program" ? resolveFork : scope && scopes.fleetFork(scope);
    if (!fork) return [];
    return registrations
      .filter(({ description, enabled }) => enabled() && cards.hasExecutor(description.name))
      .map(({ description, bind }) => ({ description, bind: (request) => bind(request, fork) }));
  };
}
