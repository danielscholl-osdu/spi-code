// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type JobEnded, JobEndedSchema, JobStatusSchema } from "@spi-code/contracts";
import type { JobNotice, ThreadEngine } from "@spi-code/threads";
import type { TurnToolOffer } from "../tools/spi-reads.js";
import { unprinted } from "./job-output.js";
import type { JobLedger } from "./ledger.js";

type Engine = Pick<
  ThreadEngine<unknown>,
  "giveJobNotice" | "hasThread" | "jobDelivery" | "postJobNotice"
>;

/** An ending as the journal holds it. The turn that gets it gets the output from memory. */
export function noticeOf(job: JobEnded): JobNotice {
  const { jobId: id, outcome, result, exitCode, ending, kind } = unprinted(job);
  const cutOff = ending === "quit" || (ending === undefined && outcome === "cancelled");
  const effects =
    kind === "wait" ? "A check wait changes nothing." : "The command's effects are unknown.";
  const reason = [job.reason, cutOff ? effects : undefined].filter(Boolean).join(" ");
  return { id, outcome, result, exitCode, ...(reason ? { reason } : {}) };
}

/** A job tool's result as the journal holds it: how the job stands, and nothing it printed. */
export function journalResult(result: string | null): string | null {
  try {
    const job = JSON.parse(result ?? "") as { state?: unknown };
    if (job.state !== "ended") return result;
    return JSON.stringify(unprinted(JobEndedSchema.parse(job)));
  } catch {
    return "Output not kept";
  }
}

/** A tool that returns a job as ended gives its ending to the turn that called it. */
export function givesEndings(offer: TurnToolOffer, engine: () => Engine): TurnToolOffer {
  return {
    ...offer,
    bind: (turn) => {
      const gated = offer.bind(turn);
      const { handler } = gated.tool;
      return {
        ...gated,
        tool: {
          ...gated.tool,
          handler: async (args, invocation) => {
            const returned = await handler(args, invocation);
            const job = JobStatusSchema.safeParse(returned).data;
            if (job?.state !== "ended") return returned;
            const { threadId, jobId, delivery, reportedAt: _, ...ending } = job;
            // A record from before delivery was kept is only in the journal if it was a notice.
            if (delivery !== "reported" || engine().jobDelivery(threadId, jobId))
              engine().giveJobNotice(threadId, turn.turnId, noticeOf(job));
            return { threadId, jobId, ...ending };
          },
        },
      };
    },
  };
}

/** Puts endings the journal never took, such as those of a quit, in it for the next message. */
export function holdUndelivered(ledger: JobLedger, engine: Engine): void {
  for (const { threadId, jobId } of ledger.undelivered()) {
    if (!engine.hasThread(threadId)) continue;
    try {
      const job = ledger.get(threadId, jobId);
      if (job?.state === "ended") engine.postJobNotice(threadId, noticeOf(job), { held: true });
    } catch {
      console.error("Could not hold a job's ending for its thread.");
    }
  }
}
