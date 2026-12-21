// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { buildModel, projectTemplateMerges } from "@spi-code/core";
import type { TurnRequest } from "@spi-code/threads";
import { z } from "zod";
import type { CardStore } from "../cards/store.js";
import { commitSha } from "../cards/sync-template-bindings.js";
import { pressedTemplateMerges } from "../sweep/template-dispatch.js";
import type { LatestSweep } from "../threads/context/sweep.js";
import type { ResolveCardFork } from "./card-offers.js";
import { buildGatedTool } from "./registry.js";
import type { ToolMetadata } from "./tool-names.js";

const metadata = { name: "merge_pr", tier: "Change", milestone: "M4" } satisfies ToolMetadata;
export const mergePrDescription = {
  name: metadata.name,
  tier: metadata.tier,
  description: "Check one template pull request and raise a merge card for the operator to decide.",
} as const;

export const mergePrArgs = z.strictObject({
  number: z.int().positive().describe("Pull request number"),
});
const programArgs = mergePrArgs.extend({
  fork: z.string().min(1).describe("Fleet service ID or GitHub owner/repo"),
});
const refused = (reason: string) => ({ raised: false as const, reason });

export function mergePrTool(
  {
    cards,
    latest,
  }: { cards: Pick<CardStore, "raise" | "liveCard" | "listCards">; latest: LatestSweep },
  fork: string | ResolveCardFork,
  { threadId, signal }: Pick<TurnRequest, "threadId" | "signal">,
) {
  function raise(repo: string, number: number) {
    const existing = cards.liveCard(repo);
    if (existing) return { ...refused("This fork already has a live card."), ...existing };
    const sweep = latest();
    const source = sweep?.actionEvidence;
    if (!source) return refused("Template pull requests not read.");
    const { facts, context, reads, modelReads } = source;
    const now = context.clock.now();
    const pressed = pressedTemplateMerges(cards.listCards(), sweep.view.sweptAt);
    const model = buildModel(facts, now, { reads: modelReads ?? reads, pressed }, context);
    const projection = projectTemplateMerges(facts, context, reads, +now, model);
    const row = projection.pullRequests.find((pr) => pr.repo === repo && pr.number === number);
    if (row?.heldReason) return refused(row.heldReason);
    if (projection.forksNotRead.includes(repo)) return refused("Fork pull requests not read.");
    if (!row?.eligible || !row.held) return refused("Template pull request not proved.");
    const { headSha, baseSha } = row.held;
    if (!commitSha.safeParse(headSha).success || !commitSha.safeParse(baseSha).success)
      return refused("Head and base SHA not read.");
    const templateCommit = commitSha.safeParse(row.templateCommit);
    if (!templateCommit.success) return refused("Template commit not read.");
    const target = model.template.target;
    const { requiredChecks, unrequiredChecks } = row.evidence;
    const required = Array.isArray(requiredChecks)
      ? requiredChecks.flatMap((check) =>
          "sources" in check
            ? [`${check.context}: ${check.state} (${check.detail ?? check.sources.join(", ")})`]
            : [],
        )
      : [];
    const unrequired = unrequiredChecks.map(
      ({ context, source, status }) => `${context}: ${status.toLowerCase()} (${source})`,
    );
    signal.throwIfAborted();
    const raised = cards.raise({
      threadId,
      tool: metadata.name,
      tier: "change",
      target: { repo, label: `${repo}#${number} → main` },
      args: { number },
      bindings: [
        { name: "headSha", value: headSha },
        { name: "baseSha", value: baseSha },
        { name: "templateCommit", value: templateCommit.data },
        { name: "templateTarget", value: target?.sha ?? "not read" },
        ...(required.length ? [{ name: "Required checks", value: required.join(", ") }] : []),
        ...(unrequired.length
          ? [{ name: "Checks not required", value: unrequired.join(", ") }]
          : []),
        { name: "laneRoom", value: "checked on approval" },
      ],
    });
    if (!raised.raised)
      return "reason" in raised
        ? raised
        : { ...raised, reason: "This fork already has a live card." };
    return { raised: true, id: raised.card.id, state: raised.card.state, reason: "waiting on you" };
  }

  const calls = new Map<string, ReturnType<typeof raise>>();
  function call(
    repo: string,
    number: number,
    {
      sessionId,
      toolCallId,
    }: {
      sessionId: string;
      toolCallId: string;
    },
  ) {
    const key = JSON.stringify([sessionId, toolCallId]);
    const prior = calls.get(key);
    if (prior) return prior;
    const result = raise(repo, number);
    calls.set(key, result);
    return result;
  }

  const gate = () => ({ allowed: true as const });
  return typeof fork === "string"
    ? buildGatedTool(
        metadata,
        mergePrArgs,
        gate,
        ({ number }, invocation) => call(fork, number, invocation),
        mergePrDescription.description,
      )
    : buildGatedTool(
        metadata,
        programArgs,
        gate,
        ({ fork: name, number }, invocation) => {
          const selected = fork(name);
          return "repo" in selected
            ? call(selected.repo, number, invocation)
            : refused(selected.reason);
        },
        mergePrDescription.description,
      );
}
