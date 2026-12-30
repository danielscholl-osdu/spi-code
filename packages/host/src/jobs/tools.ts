// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import type { RuntimeEvents, TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import { liveText } from "../exec/live-redactor.js";
import { buildGatedTool } from "../tools/registry.js";
import type { TurnToolOffer } from "../tools/spi-reads.js";
import { JOB_STATUS, SPI } from "../tools/tool-names.js";
import { spiArguments, spiPermission } from "./spi-arguments.js";
import type { SpiJobs } from "./spi-jobs.js";

const spi = {
  name: SPI,
  tier: "Command",
  description:
    'Run the installed spi CLI on the operator\'s stack. Pass argv as separate strings, without spi itself. Use ["--help"] or ["<command>", "--help"] to learn the CLI. A long command returns a job ID.',
} as const;

const status = {
  name: JOB_STATUS,
  tier: "Read",
  description:
    "Read a job in this thread by ID, including its elapsed time, exit code and result when it ends.",
} as const;

export type SpiApproval = (request: TurnRequest) => {
  supervised: boolean;
  events: RuntimeEvents | undefined;
};

export function spiJobOffers(jobs: SpiJobs, approval: SpiApproval): TurnToolOffer[] {
  return [
    {
      description: spi,
      bind: (request) =>
        buildGatedTool(
          { name: SPI, tier: spi.tier, milestone: "M6" },
          spiArguments,
          ({ args }) => spiPermission(spiArguments.parse(args)),
          async ({ argv }) => {
            const { threadId, signal } = request;
            signal.throwIfAborted();
            const running = jobs.runningCommand(threadId);
            if (running) throw new Error(`This thread already has a running command (${running}).`);
            const { supervised, events } = approval(request);
            if (supervised) {
              const approved = await events?.requestApproval({
                approvalId: randomUUID(),
                kind: "custom-tool",
                detail: `run spi with arguments ${liveText(JSON.stringify(argv))}`,
              });
              if (!approved) throw new Error("The operator did not approve this spi call.");
            }
            signal.throwIfAborted();
            return jobs.start(threadId, argv);
          },
          spi.description,
        ),
    },
    {
      description: status,
      bind: ({ threadId, signal }) =>
        buildGatedTool(
          { name: JOB_STATUS, tier: status.tier, milestone: "M6" },
          z.strictObject({ jobId: z.string().min(1) }),
          () => ({ allowed: true }),
          ({ jobId }) => {
            signal.throwIfAborted();
            return (
              jobs.ledger.get(threadId, jobId) ?? {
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
