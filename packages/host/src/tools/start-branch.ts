// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import type { Scope } from "../scopes/registry.js";
import { buildGatedTool } from "./registry.js";
import { START_BRANCH } from "./tool-names.js";

/** The bases Copilot can name, and the landing each one is. */
export const BRANCH_BASES = {
  main: "fork-main",
  fork_integration: "fork-integration",
  upstream: "upstream",
} as const;
export type BranchBase = keyof typeof BRANCH_BASES;

/** The bases a scope's thread can start from; none where it changes no code. */
export function branchBases(scope: Scope | undefined): BranchBase[] {
  if (!scope?.canStart || scope.kind === "program") return [];
  if (scope.kind !== "service") return ["main"];
  return ["main", "fork_integration", ...(scope.upstream ? (["upstream"] as const) : [])];
}

export interface StartedBranch {
  readonly branch: string;
  /** The turn goes on in another worktree once Copilot ends it here. */
  readonly moves: boolean;
  /** The thread was on this base already, so nothing changed. */
  readonly already?: true;
  /** The branch this one took the place of, and why it was kept if it was not removed. */
  readonly replaced?: { readonly branch: string; readonly kept?: string };
}

export type StartBranch = (
  request: Pick<TurnRequest, "threadId" | "turnId" | "signal">,
  start: { readonly base: BranchBase; readonly name: string | undefined },
) => Promise<StartedBranch>;

/** What Copilot reads when its turn goes on in the worktree. */
export const CONTINUE_ON_BRANCH =
  "The branch is started and this thread now works in its worktree. Continue the operator's request there.";

const DESCRIPTION =
  "Starts this thread's branch in its own worktree. Before the first push, another base starts it again, unless the branch holds any change.";

const baseMeans = (bases: readonly BranchBase[]) =>
  [
    "Where the change lands. main is the default.",
    ...(bases.includes("fork_integration") ? ["fork_integration is for integration work."] : []),
    ...(bases.includes("upstream")
      ? [
          "upstream is OSDU's public GitLab project, only when the operator asked for an upstream merge request.",
        ]
      : []),
  ].join(" ");

function told({ branch, moves, already, replaced }: StartedBranch) {
  return {
    started: branch,
    ...(already ? { note: "This thread was already on that base. Nothing changed." } : {}),
    ...(replaced
      ? {
          replaced: replaced.kept
            ? `${replaced.branch} was left behind with its worktree. ${replaced.kept}`
            : `${replaced.branch} held no changes and was removed with its worktree.`,
        }
      : {}),
    next: moves
      ? "End your turn now. SPI Code continues you in the worktree."
      : "You are in its worktree. Go on here.",
  };
}

/** Offered in every thread that can hold a branch; the host refuses a start that comes too late. */
export function startBranchOffers(scope: Scope | undefined, start: StartBranch) {
  const bases = branchBases(scope);
  if (!bases.length) return [];
  const description = { name: START_BRANCH, tier: "Local", description: DESCRIPTION } as const;
  return [
    {
      description,
      bind: (request: TurnRequest) =>
        buildGatedTool(
          { name: START_BRANCH, tier: "Local", milestone: "M5" },
          z.strictObject({
            base: z.enum(bases).describe(baseMeans(bases)),
            name: z.string().min(1).max(80).optional().describe("A few words for the branch."),
          }),
          () => ({ allowed: true }),
          async ({ base, name }) => JSON.stringify(told(await start(request, { base, name }))),
          description.description,
        ),
    },
  ];
}
