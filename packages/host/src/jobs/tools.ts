// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import type { RuntimeEvents, TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import { buildGatedTool } from "../tools/registry.js";
import type { TurnToolOffer } from "../tools/spi-reads.js";
import { JOB_STATUS, SHELL } from "../tools/tool-names.js";
import type { SpiJobs } from "./spi-jobs.js";

const shell = {
  name: SHELL,
  tier: "Command",
  description: `Run a command in ${process.platform === "win32" ? "Windows PowerShell" : "bash"}, with the operator's sign-ins. No input. Only the end of long output is kept.`,
} as const;

const shellArguments = z.strictObject({
  command: z
    .string()
    .refine((text) => text.trim() !== "", "Give a command.")
    .refine((text) => !text.includes("\0"), "A command cannot contain NUL."),
});

const status = {
  name: JOB_STATUS,
  tier: "Read",
  description: "Read a job by ID: state, exit code and result.",
} as const;

export type CommandApproval = (request: TurnRequest) => {
  supervised: boolean;
  events: RuntimeEvents | undefined;
};

export function jobOffers(
  jobs: SpiJobs,
  approval: CommandApproval,
  /** The thread's worktree, or its scratch folder when it has no branch. */
  folder: (threadId: string) => Promise<string>,
): TurnToolOffer[] {
  /** Each thread's last call to have its place in the order. */
  const placed = new Map<string, Promise<void>>();
  return [
    {
      description: shell,
      bind: (request) =>
        buildGatedTool(
          { name: SHELL, tier: shell.tier, milestone: "M6" },
          shellArguments,
          () => ({ allowed: true }),
          async ({ command }) => {
            const { threadId, signal } = request;
            signal.throwIfAborted();
            const ahead = placed.get(threadId);
            let place = () => {};
            const mine = Promise.all([
              ahead,
              new Promise<void>((resolve) => {
                place = resolve;
              }),
            ]).then(() => {
              if (placed.get(threadId) === mine) placed.delete(threadId);
            });
            placed.set(threadId, mine);
            try {
              const cwd = await folder(threadId);
              const { supervised, events } = approval(request);
              if (supervised) {
                const approved = await events?.requestApproval({
                  approvalId: randomUUID(),
                  kind: "custom-tool",
                  detail: `run \`${command}\` in ${cwd}`,
                  verbatim: true,
                });
                if (!approved) throw new Error("The operator did not approve this command.");
              }
              await ahead;
              signal.throwIfAborted();
              // Not awaited here: a started job already has its place, so the next call goes on.
              return jobs.start(threadId, [command], {
                cwd,
                turn: signal,
                approved: supervised,
                requiresApproval: () => approval(request).supervised,
              });
            } finally {
              place();
            }
          },
          shell.description,
        ),
    },
    {
      description: status,
      bind: ({ threadId, signal }) =>
        buildGatedTool(
          { name: JOB_STATUS, tier: status.tier, milestone: "M6" },
          z.strictObject({ jobId: z.string().min(1) }),
          () => ({ allowed: true }),
          async ({ jobId }) => {
            signal.throwIfAborted();
            return (
              (await jobs.settle(threadId, jobId, signal)) ?? {
                state: "unknown",
                reason: "This thread has no job with that ID.",
              }
            );
          },
          status.description,
        ),
    },
  ];
}
