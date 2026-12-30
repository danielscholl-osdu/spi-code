// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { setTimeout as delay } from "node:timers/promises";
import { checkCounts, checkCountWords, type JobEnding } from "@spi-code/contracts";
import type { TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import type { SpiJobs } from "../jobs/spi-jobs.js";
import type { SpiExit } from "../jobs/spi-process.js";
import { type CheckSnapshot, type GitHubChecks, type Pull, verdictOf } from "./gh-checks.js";
import { buildGatedTool } from "./registry.js";
import type { TurnToolOffer } from "./spi-reads.js";
import { GH } from "./tool-names.js";

const repository = z.string().regex(/^[a-z\d_.-]+\/[a-z\d_.-]+$/iu);
const target = z
  .strictObject({ repo: repository, number: z.int().positive() })
  .optional()
  .describe("A fleet pull request. Omit to use this thread's GitHub pull request.");

/** The request the thread opened, or the one it lands in. */
export function ownRequest({ request, landsIn }: TurnRequest["thread"]) {
  const bound = request ?? (landsIn?.target === "request" ? landsIn : undefined);
  return bound && { forge: bound.forge, repository: bound.repository, number: bound.requestNumber };
}

function ownPull(thread: TurnRequest["thread"]): Pull | undefined {
  const own = ownRequest(thread);
  if (own?.forge === "github") return { repo: own.repository, number: own.number };
}

/** "PR #132's checks" for the thread's own request, "storage PR #88's checks" for another. */
function waitLabel({ repo, number }: Pull, own: Pull | undefined): string {
  const mine = own?.number === number && own.repo.toLowerCase() === repo.toLowerCase();
  const service = repo.split("/")[1]?.replace(/^osdu-spi-/u, "");
  return `${mine ? "" : `${service} `}PR #${number}'s checks`;
}

function fleetPull(pull: Pull | undefined, repositories: readonly string[]): Pull {
  if (!pull) throw new Error("Name a fleet pull request. This thread has no GitHub pull request.");
  const repo = repositories.find((name) => name.toLowerCase() === pull.repo.toLowerCase());
  if (!repo || !repository.safeParse(repo).success)
    throw new Error("That pull request is outside the GitHub fleet.");
  return { repo, number: pull.number };
}

const timing = { limitMs: 10 * 60_000, pollMs: 10_000, emptyGraceMs: 60_000 };

type WaitEnding = Exclude<
  JobEnding,
  "exited" | "could_not_start" | "interrupted" | "cancelled" | "quit"
>;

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
  /** The last complete read. A later poll that fails or is cut short does not replace it. */
  let last: CheckSnapshot | undefined;
  let unread = "GitHub did not answer in time.";
  /** Whether the last complete read, its head confirmed in the same poll, had checks unfinished. */
  let unfinished = false;
  const finish = async (
    ending: WaitEnding,
    reason?: string,
    movedTo?: string,
  ): Promise<SpiExit> => {
    const result = last
      ? await Promise.race([
          last.withFailedJobs(signal),
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          ),
        ]).catch(() => last?.result)
      : { ...pull, head, state: "unknown", checks: [] };
    return {
      exitCode: null,
      ending,
      ...(reason ? { reason } : {}),
      ...(last ? { checks: last.read } : {}),
      ...(movedTo ? { movedTo } : {}),
      result: {
        kind: "json",
        value: z.json().parse({ ...result, ...(movedTo ? { currentHead: movedTo } : {}) }),
      },
    };
  };
  try {
    for (;;) {
      const snapshot = await github.snapshot(pull, head, signal);
      const { read } = snapshot;
      if (read.state === "read") {
        last = snapshot;
        unread = "GitHub did not confirm the pull request's head.";
      } else unread = read.reason;
      const current = await github.head(pull, signal);
      if (current && current !== head)
        return finish("head_moved", "The pull request head moved.", current);
      if (read.state === "read") unfinished = current === head && !read.settled;
      const verdict = current && verdictOf(read, current);
      if (verdict === "passed") return finish(verdict);
      if (verdict === "failed" && read.state === "read")
        return finish(verdict, `The checks ended with ${checkCountWords(checkCounts(read.rows))}.`);
      if (verdict === "no_checks" && performance.now() - started >= emptyGraceMs)
        return finish(verdict, "The pull request head has no checks.");
      await delay(pollMs, undefined, { signal });
    }
  } catch {
    if (stop.aborted) return finish("stopped");
    if (deadline.aborted && unfinished && last?.result.state === "pending")
      return finish("timed_out", "The check wait reached its time limit.");
    return finish("not_read", `The checks were not read. ${unread}`);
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
        target: { forge: "github", repository: pull.repo, number: pull.number, head },
        label: waitLabel(pull, ownPull(thread(threadId))),
        run: (_argv, _directory, signal) => waitForChecks(github, pull, head, signal, waitTiming),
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
