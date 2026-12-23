// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ThreadLanding, TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import type { Scope } from "../scopes/registry.js";
import { buildGatedTool } from "./registry.js";
import { START_BRANCH } from "./tool-names.js";

export type StartBranch = (
  request: Pick<TurnRequest, "threadId" | "turnId" | "signal">,
  name: string | undefined,
) => Promise<ThreadLanding>;

/** What Copilot reads when its turn goes on in the worktree. */
export const CONTINUE_ON_BRANCH =
  "The branch is started and this thread now works in its worktree. Continue the operator's request there.";

const description = {
  name: START_BRANCH,
  tier: "Local",
  description:
    "Starts this thread's branch in its own worktree, from the fork's main, when the operator asked for a change to files. Optional name: a few words for the branch. End your turn after calling it; you continue in the worktree.",
} as const;

/** Offered only while a thread that can hold a branch is Asking. */
export function startBranchOffers(
  scope: Scope | undefined,
  thread: TurnRequest["thread"],
  start: StartBranch,
) {
  if (
    !scope?.canStart ||
    scope.kind === "program" ||
    (thread.landsIn && thread.landsIn.target !== "asking")
  )
    return [];
  return [
    {
      description,
      bind: (request: TurnRequest) =>
        buildGatedTool(
          { name: START_BRANCH, tier: "Local", milestone: "M5" },
          z.strictObject({ name: z.string().min(1).max(80).optional() }),
          () => ({ allowed: true }),
          async ({ name }) => {
            const landsIn = await start(request, name);
            return JSON.stringify({
              started: landsIn.target === "asking" ? null : landsIn.branch,
              next: "End your turn now. SPI Code continues you in the worktree.",
            });
          },
          description.description,
        ),
    },
  ];
}
