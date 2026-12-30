// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { setTimeout as delay } from "node:timers/promises";
import type { TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import type { SpiJobs } from "../jobs/spi-jobs.js";
import type { SpiExit } from "../jobs/spi-process.js";
import type { CheckSnapshot, GitHubChecks, Pull } from "./gh-checks.js";
import { buildGatedTool } from "./registry.js";
import type { TurnToolOffer } from "./spi-reads.js";
import { GH } from "./tool-names.js";

const repository = z.string().regex(/^[a-z\d_.-]+\/[a-z\d_.-]+$/iu);
const target = z
  .strictObject({ repo: repository, number: z.int().positive() })
  .optional()
  .describe("A fleet pull request. Omit to use this thread's GitHub pull request.");

function ownPull({ request, landsIn }: TurnRequest["thread"]): Pull | undefined {
  const bound = request ?? (landsIn?.target === "request" ? landsIn : undefined);
  if (bound?.forge === "github") return { repo: bound.repository, number: bound.requestNumber };
}

function fleetPull(pull: Pull | undefined, repositories: readonly string[]): Pull {
  if (!pull) throw new Error("Name a fleet pull request. This thread has no GitHub pull request.");
  const repo = repositories.find((name) => name.toLowerCase() === pull.repo.toLowerCase());
  if (!repo || !repository.safeParse(repo).success)
    throw new Error("That pull request is outside the GitHub fleet.");
  return { repo, number: pull.number };
}

const timing = { limitMs: 10 * 60_000, pollMs: 10_000, emptyGraceMs: 60_000 };

async function waitForChecks(
  github: GitHubChecks,
  pull: Pull,
  head: string,
  stop: AbortSignal,
  { limitMs, pollMs, emptyGraceMs }: typeof timing,
): Promise<SpiExit> {
  const started = performance.now();
  const deadline = AbortSignal.timeout(limitMs);
  const signal = AbortSignal.any([stop, deadline]);
  let last: CheckSnapshot | undefined;
  const finish = async (
    wait: "completed" | "head_moved" | "timed_out",
    currentHead?: string,
  ): Promise<SpiExit> => {
    const result = last
      ? await last.withFailedJobs(stop)
      : { ...pull, head, state: "unknown", checks: [] };
    return {
      exitCode: wait === "completed" ? 0 : null,
      ...(wait === "head_moved" ? { reason: "The pull request head moved." } : {}),
      ...(wait === "timed_out" ? { reason: "The check wait reached its time limit." } : {}),
      result: {
        kind: "json",
        value: z.json().parse({ ...result, wait, ...(currentHead ? { currentHead } : {}) }),
      },
    };
  };
  try {
    for (;;) {
      last = await github.snapshot(pull, head, signal);
      const current = await github.head(pull, signal);
      if (current && current !== head) return finish("head_moved", current);
      const { state } = last.result;
      if (
        current === head &&
        (state === "completed" || (state === "none" && performance.now() - started >= emptyGraceMs))
      )
        return finish("completed");
      await delay(pollMs, undefined, { signal });
    }
  } catch (error) {
    stop.throwIfAborted();
    if (deadline.aborted) return finish("timed_out");
    throw error;
  }
}

export function ghOffer(
  github: GitHubChecks,
  jobs: SpiJobs,
  repositories: () => readonly string[],
  thread: (id: string) => TurnRequest["thread"],
  waitTiming = timing,
): TurnToolOffer {
  const description = {
    name: GH,
    tier: "Read",
    description:
      "Use checks or wait_checks on a fleet pull request. Omit pull for this thread's request.",
  } as const;
  const receipts = new WeakMap<AbortSignal, Map<string, ReturnType<SpiJobs["start"]>>>();
  const withPull =
    <T>(effect: (turn: TurnRequest, pull: Pull, head: string) => T) =>
    async (turn: TurnRequest, named: Pull | undefined) => {
      const pull = fleetPull(named ?? ownPull(thread(turn.threadId)), repositories());
      const head = await github.head(pull, turn.signal);
      if (!head)
        return { ...pull, state: "unknown", reason: "The pull request head was not read." };
      return effect(turn, pull, head);
    };
  const commands = {
    checks: withPull(({ signal }, pull, head) => github.checks(pull, head, signal)),
    wait_checks: withPull(async (turn, pull, head) => {
      const { signal, threadId } = turn;
      signal.throwIfAborted();
      const key = `${pull.repo.toLowerCase()}#${pull.number}@${head}`;
      const waits = receipts.get(signal) ?? new Map<string, ReturnType<SpiJobs["start"]>>();
      receipts.set(signal, waits);
      const previous = waits.get(key);
      if (previous) {
        const receipt = await previous;
        const job = jobs.ledger.get(threadId, receipt.jobId);
        return job?.state === "ended" ? job : receipt;
      }
      const started = jobs.start(threadId, ["wait_checks", `${pull.repo}#${pull.number}`], {
        key,
        run: async (_argv, _directory, signal) => {
          try {
            return await waitForChecks(github, pull, head, signal, waitTiming);
          } catch {
            return {
              exitCode: null,
              reason: signal.aborted ? "The check wait was stopped." : "Could not read checks.",
              result: { kind: "json", value: null },
            };
          }
        },
      });
      waits.set(key, started);
      return started.catch((error: unknown) => {
        waits.delete(key);
        throw error;
      });
    }),
  };
  const names = Object.keys(commands) as (keyof typeof commands)[];
  const args = z.strictObject({ command: z.enum(names), pull: target });
  return {
    description,
    bind: (turn) =>
      buildGatedTool(
        { name: GH, tier: "Read", milestone: "M6" },
        args,
        () => ({ allowed: true }),
        ({ command, pull }) => commands[command](turn, pull),
        description.description,
      ),
  };
}
