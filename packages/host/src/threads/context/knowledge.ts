// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Scope } from "../../scopes/registry.js";

export type ScopeKind = Scope["kind"];

/** The tool that reads a guide; the instructions list guides only when it is offered. */
export const SPI_GUIDE = "spi_guide";

interface Rule {
  /** The scope kinds the rule is sent to; omitted means every thread. */
  readonly kinds?: readonly ScopeKind[];
  readonly text: string;
}

const RULES: readonly Rule[] = [
  {
    text: "The pull request a cascade opens from release/upstream-* into main is the Upstream Sync to Main PR. A release is the release-please pull request and its tag, never the sync.",
  },
  {
    text: "A fork's release marks a clean state. It waits until that fork has no open issue or pull request, even when the image would not change, so list what must close first.",
  },
  {
    text: "The shared backing environment exists for the forks' Deploy and Test lanes, and no person holds a role on it. Judge trouble there by the lanes it blocks. When several forks fail the same way at once, suspect the environment before any fork.",
  },
  {
    text: "A fork pull request or merge to main that changes what is built borrows that environment; one that changes only workflows, docs or legal notices does not. Nothing queues lanes across forks. Never suggest dispatching or re-running across the fleet at once; the template's .github/fleet/rollout.json sets how many lanes may run.",
  },
  {
    text: "A failure annotated Environment is the environment's: one re-run, after the other lanes drain. Any other failure, and an environment failure already re-run once, belongs to the change.",
  },
  {
    text: "On a pull request a bot opened, license/cla never completes and is not required. A pull request with merge conflicts starts only a few checks, so nothing pending does not mean everything passed.",
  },
  {
    text: "Size a fix to how often the failure happens and what it costs, and offer the smallest change that covers the common case first. One failure is not a pattern: fix it and say what to watch for. A change to the template's workflows or the stack's gates waits until the failure recurs.",
  },
  {
    text: "These repositories are public and are production. Text meant for an issue, pull request or commit names no person and carries no user, tenant or subscription id, and says the shared backing environment in full.",
  },
  {
    text: "Approving a pull request is a review a person signs. When a merge is blocked on review, say so and stop there.",
  },
  {
    kinds: ["service"],
    text: "The root pom and the shared modules are upstream's. Align a dependency in the provider's pom, by overriding the parent's version property or adjusting the provider's BOM imports.",
  },
  {
    kinds: ["service"],
    text: ".github/ apart from upstream-filter.yml and CODEOWNERS, build/ and the release-please config come from the template, and template sync overwrites them. Change the template instead.",
  },
  {
    kinds: ["service"],
    text: "A pull request into main that changes a file upstream owns fails Check Paths unless it carries the port label, which declares it a deliberate port.",
  },
  {
    kinds: ["service"],
    text: "A fork change that depends on a stack change waits until the shared backing environment has been upgraded to the stack release that carries it.",
  },
  {
    kinds: ["template"],
    text: "A template change reaches every fork through the daily template sync from the template's main, not from its release. A sync that changes only workflows borrows no environment; one that changes what is built, such as build/, borrows it in each fork. Say how the change will be paced before proposing it.",
  },
  {
    kinds: ["template"],
    text: "Never patch one fork by hand to get a template change green. Stop and fix forward in the template.",
  },
  {
    kinds: ["template"],
    text: "Each fork owns its .github/upstream-filter.yml; the template's copy under .github/fork-resources only seeds a new fork. A filter change for the fleet is one pull request per fork.",
  },
  {
    kinds: ["template"],
    text: "The bodies of bot pull requests are computed from git, on purpose without a model. Do not propose generating them.",
  },
  {
    kinds: ["environment"],
    text: "The stack repository merges by squash only and never retargets a pull request stacked on another's branch. Branch from origin/main and open against main.",
  },
  {
    kinds: ["environment"],
    text: "When an Environment Upgrade or Environment Refresh run fails, read its first attempt before any re-run. A later attempt can fail only because the first one already changed maintenance.",
  },
  {
    kinds: ["environment"],
    text: "A fork's first acceptance or load image is published private, and one private package fails image resolution for every service during an upgrade. Making it public is part of onboarding the fork.",
  },
];

/** The standing rules for one scope kind, in the order they are written. */
export function programRules(kind: ScopeKind): string[] {
  return RULES.filter(({ kinds }) => !kinds || kinds.includes(kind)).map(({ text }) => text);
}
