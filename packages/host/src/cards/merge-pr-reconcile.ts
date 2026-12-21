// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { stripVTControlCharacters } from "node:util";
import type { CardIntent, CardOutcome, PhaseIntent } from "@spi-code/contracts";
import type { Exec } from "@spi-code/core";
import { z } from "zod";
import type { CardStore } from "./store.js";

const TOOL = "merge_pr";
export const MERGE_VISIBILITY_MS = 60_000;

type IntentRecord = ReturnType<CardStore["listIntents"]>[number];
type MergeTarget = NonNullable<CardIntent["mergePr"]>;

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const pullQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) {
      number state headRefOid
      mergeQueueEntry { id }
      autoMergeRequest { mergeMethod }
      mergeCommit { oid }
    }
  }
}`;
const graph = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({
    repository: z.object({
      nameWithOwner: z.string(),
      pullRequest: z.object({
        number: z.int().positive(),
        state: z.enum(["OPEN", "CLOSED", "MERGED"]),
        headRefOid: sha,
        mergeQueueEntry: z.object({ id: z.string().min(1) }).nullable(),
        autoMergeRequest: z
          .object({ mergeMethod: z.enum(["MERGE", "SQUASH", "REBASE"]) })
          .nullable(),
        mergeCommit: z.object({ oid: sha }).nullable(),
      }),
    }),
  }),
});
const mergedPull = z.object({
  number: z.int().positive(),
  state: z.literal("closed"),
  merged: z.literal(true),
  merge_commit_sha: sha,
  merged_at: z.iso.datetime().nullish().catch(undefined),
  merged_by: z.object({ id: z.int().positive(), login: z.string().min(1) }),
  base: z.object({ repo: z.object({ full_name: z.string() }) }),
});
const commit = z.object({ sha, parents: z.array(z.object({ sha })) });
const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function read<T>(exec: Exec, args: string[], schema: z.ZodType<T>): Promise<T | undefined> {
  try {
    const result = await exec.runText("gh", ["api", "--hostname", "github.com", ...args], {
      timeoutMs: 15_000,
    });
    if (!result.ok) return;
    const parsed = schema.safeParse(JSON.parse(result.data));
    return parsed.data;
  } catch {
    return undefined;
  }
}

function reportsMerge(intent: Pick<CardIntent, "receipt">, target: MergeTarget): boolean {
  const { receipt } = intent;
  if (receipt?.exitCode !== 0 || !receipt.output) return false;
  const prefix = `✓ merged pull request ${target.repo.toLowerCase()}#${target.number} (`;
  return stripVTControlCharacters(receipt.output)
    .split(/\r?\n/u)
    .some(
      (line) =>
        line.length > prefix.length + 1 &&
        line.toLowerCase().startsWith(prefix) &&
        line.endsWith(")"),
    );
}

type Observation =
  | { kind: "open"; moved: boolean }
  | { kind: "closed" }
  | { kind: "unknown"; reason: string }
  | { kind: "applied" | "not applied"; outcome: CardOutcome };

const unknown = (reason: string): Observation => ({ kind: "unknown", reason });

async function readPullState(exec: Exec, { repo, number }: MergeTarget) {
  const [owner, name] = repo.split("/");
  const response = await read(
    exec,
    [
      "graphql",
      "--method",
      "POST",
      "-f",
      `query=${pullQuery}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `number=${number}`,
    ],
    graph,
  );
  const repository = response?.data.repository;
  const pr = repository?.pullRequest;
  if (!repository || !pr || !sameRepo(repository.nameWithOwner, repo) || pr.number !== number)
    return;
  return pr;
}

export async function observePhaseMerge(
  exec: Exec,
  intent: PhaseIntent,
  target: MergeTarget,
  now = Date.now,
) {
  const readAt = now();
  const observation = await observe(exec, intent, target, true);
  if ("outcome" in observation) {
    const { outcome, kind } = observation;
    return kind === "applied"
      ? { state: "applied" as const, outcome }
      : {
          state: "failed" as const,
          outcome: { ...outcome, reason: outcome.reason ?? "Merge not applied." },
        };
  }
  const ended = intent.receipt?.sendEndedAt;
  const stayedOpen =
    observation.kind === "open" &&
    ended !== undefined &&
    ended >= intent.intentAt &&
    readAt > ended + MERGE_VISIBILITY_MS &&
    !reportsMerge(intent, target);
  if (
    observation.kind === "closed" ||
    (observation.kind === "open" && observation.moved) ||
    stayedOpen
  )
    return {
      state: "failed" as const,
      outcome: {
        reason:
          observation.kind === "closed"
            ? "Pull request closed without merging."
            : observation.kind === "open" && observation.moved
              ? "Pull request head changed."
              : "Pull request still open at the bound head after the merge wait.",
      },
    };
  return {
    state: "unknown" as const,
    outcome: {
      reason:
        observation.kind === "unknown"
          ? observation.reason
          : reportsMerge(intent, target)
            ? "GitHub acknowledged the merge, but the pull request still reads open."
            : "Pull request still reads open at the approved head. Merge not confirmed.",
    },
  };
}

async function observe(
  exec: Exec,
  intent: Pick<CardIntent, "accountId" | "receipt">,
  target: MergeTarget,
  phase = false,
): Promise<Observation> {
  const { repo, number, headSha } = target;
  const pr = await readPullState(exec, target);
  if (!pr) return unknown("Pull request not read.");
  if (phase && pr.mergeQueueEntry) return unknown("Pull request is in the merge queue.");
  if (phase && pr.autoMergeRequest) return unknown("Pull request has auto-merge enabled.");
  if (pr.state === "CLOSED") {
    if (pr.mergeCommit) return unknown("Closed pull request reported a merge commit.");
    return { kind: "closed" };
  }
  if (pr.state === "OPEN") {
    if (pr.mergeQueueEntry) return unknown("Pull request is in the merge queue.");
    if (pr.autoMergeRequest) return unknown("Pull request has auto-merge enabled.");
    if (pr.mergeCommit) return unknown("Open pull request reported a merge commit.");
    return { kind: "open", moved: pr.headRefOid !== headSha };
  }

  const mergeSha = pr.mergeCommit?.oid;
  if (pr.headRefOid !== headSha)
    return {
      kind: "not applied",
      outcome: { mergeSha, reason: "Pull request merged at another head." },
    };
  if (!mergeSha) return unknown("Merge commit not read.");
  const [merged, history] = await Promise.all([
    read(exec, [`repos/${repo}/pulls/${number}`], mergedPull),
    read(exec, [`repos/${repo}/commits/${mergeSha}`], commit),
  ]);
  if (
    !merged ||
    merged.number !== number ||
    !sameRepo(merged.base.repo.full_name, repo) ||
    merged.merge_commit_sha !== mergeSha
  )
    return unknown("Merge or merging account not confirmed.");
  if (!history || history.sha !== mergeSha) return unknown("Merge commit parents not read.");
  const mergedBy = merged.merged_by;
  if (
    history.parents.length !== 2 ||
    history.parents[1]?.sha !== headSha ||
    history.parents[0]?.sha === headSha
  )
    return {
      kind: "not applied",
      outcome: {
        mergeSha,
        merge: { mergedBy, source: "outside" },
        reason: "Pull request merged, but not by a merge commit of the approved head.",
      },
    };

  const source =
    String(mergedBy.id) !== intent.accountId
      ? "outside"
      : reportsMerge(intent, target)
        ? "receipt"
        : "observed";
  return {
    kind: "applied",
    outcome: {
      mergeSha,
      ...(merged.merged_at ? { mergedAt: merged.merged_at } : {}),
      merge: { mergedBy, source },
    },
  };
}

function unresolved({ card, intent, closedAs }: IntentRecord): boolean {
  return (
    card.tool === TOOL &&
    closedAs === null &&
    (card.state === "unknown" || (card.state === "executing" && intent.receipt !== undefined))
  );
}

export class MergePrReconciler {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private stopped = false;

  constructor(
    private readonly cards: CardStore,
    private readonly exec: Exec,
    private readonly now = Date.now,
  ) {}

  async reconcileAll(): Promise<void> {
    if (this.stopped) return;
    for (const record of this.cards.listIntents()) {
      if (unresolved(record)) await this.reconcileCard(record.card.id);
    }
  }

  async reconcileCard(id: string): Promise<void> {
    const previous = this.pending.get(id);
    const task = (previous?.catch(() => {}) ?? Promise.resolve()).then(() => this.reconcile(id));
    this.pending.set(id, task);
    try {
      await task;
    } finally {
      if (this.pending.get(id) === task) this.pending.delete(id);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private current(id: string) {
    return this.cards.listIntents().find(({ card }) => card.id === id);
  }

  private async reconcile(id: string): Promise<void> {
    if (this.stopped) return;
    const record = this.current(id);
    if (!record || !unresolved(record)) return;
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }

    const { card, intent } = record;
    const target = intent.mergePr;
    if (
      !target ||
      !sameRepo(target.repo, card.target.repo) ||
      !/^[1-9]\d*$/u.test(intent.accountId)
    ) {
      this.cards.markUnknown(id, { reason: "Merge intent bindings not read." });
      return;
    }

    const readAt = this.now();
    const observation = await observe(this.exec, intent, target);
    if (this.stopped) return;
    const latest = this.current(id);
    if (!latest || !unresolved(latest)) return;
    if ("outcome" in observation) {
      this.cards.close(id, { state: observation.kind, outcome: observation.outcome });
      return;
    }
    if (observation.kind === "unknown") {
      this.cards.markUnknown(id, { reason: observation.reason });
      return;
    }

    // A lookup that began before the deadline can still reflect the server's earlier state.
    const ended = intent.receipt?.sendEndedAt;
    const deadline =
      ended !== undefined && ended >= intent.intentAt ? ended + MERGE_VISIBILITY_MS : undefined;
    if (observation.kind === "closed") {
      if (deadline !== undefined && readAt <= deadline) this.retryAtBound(id, deadline);
      else
        this.cards.close(id, {
          state: "not applied",
          outcome: { reason: "Pull request closed without merging." },
        });
      return;
    }
    if (deadline === undefined) {
      this.cards.markUnknown(id, { reason: "Merge send end time not recorded." });
      return;
    }
    if (readAt > deadline) {
      if (reportsMerge(intent, target)) {
        this.cards.markUnknown(id, {
          reason: "GitHub acknowledged the merge, but the pull request still reads open.",
        });
        return;
      }
      this.cards.close(id, {
        state: "not applied",
        outcome: {
          reason: observation.moved
            ? "Pull request head changed."
            : "Pull request still open at the bound head after the merge wait.",
        },
      });
      return;
    }
    this.retryAtBound(id, deadline);
  }

  private retryAtBound(id: string, deadline: number): void {
    const delay = Math.max(1, Math.min(MERGE_VISIBILITY_MS, deadline - this.now() + 1));
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.reconcileCard(id).catch(() => console.error("Could not retry a merge lookup."));
    }, delay);
    timer.unref();
    this.timers.set(id, timer);
  }
}
