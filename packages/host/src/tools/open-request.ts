// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import type { PublicationOutcome } from "../threads/publication.js";
import { buildGatedTool } from "./registry.js";
import type { TurnToolOffer } from "./spi-reads.js";
import { OPEN_REQUEST } from "./tool-names.js";

const text = z.string().refine((value) => !value.includes("\0"), "Text cannot contain NUL.");
const args = z.strictObject({
  message: text
    .refine((value) => Boolean(value.trim()))
    .describe("Commit message for all uncommitted worktree changes"),
  title: text.trim().min(1).describe("Title for a new request"),
  body: text.describe("Markdown body for a new request"),
});

export type OpenRequest = (
  turn: TurnRequest,
  details: z.output<typeof args>,
) => Promise<PublicationOutcome>;

export function openRequestOffer(publish: OpenRequest): TurnToolOffer {
  const description = {
    name: OPEN_REQUEST,
    tier: "Change",
    description:
      "Commit this thread's worktree and push its branch. Open a regular GitHub pull request, or a draft GitLab merge request when the branch started from upstream, into the base start_branch gave it, or update the request already open on the branch. A thread with no branch has nothing to push.",
  } as const;
  return {
    description,
    bind: (turn) =>
      buildGatedTool(
        { name: OPEN_REQUEST, tier: "Change", milestone: "M5" },
        args,
        () => ({ allowed: true }),
        async (details) => {
          if (!turn.thread.landsIn || turn.thread.landsIn.target === "asking")
            return JSON.stringify({
              outcome: "refused",
              reason: "An Asking thread has nothing to push.",
            });
          return JSON.stringify(await publish(turn, details));
        },
        description.description,
      ),
  };
}
