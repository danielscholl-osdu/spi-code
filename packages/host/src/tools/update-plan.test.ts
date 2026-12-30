// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ThreadEventSchema, threadPlan } from "@spi-code/contracts";
import { type RuntimeTurn, ThreadEngine, type TurnRequest } from "@spi-code/threads";
import { afterEach, expect, it } from "vitest";
import { updatePlanOffers } from "./update-plan.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function bound(request: Partial<TurnRequest> = {}) {
  const [offer] = updatePlanOffers;
  if (!offer) throw new Error("update_plan is not offered");
  const { tool } = offer.bind({ signal: new AbortController().signal, ...request } as TurnRequest);
  return (args: unknown) =>
    tool.handler(args, {
      sessionId: "s",
      toolCallId: "c",
      toolName: "update_plan",
      arguments: args,
    });
}

const steps = [
  { step: "Read the stack", state: "done" },
  { step: "Run spi reconcile", state: "doing" },
  { step: "Check the pods", state: "todo" },
  { step: "Reset the environment", state: "stopped" },
];

it("takes up to ten steps, each with a state, and refuses anything else", async () => {
  const plan = bound();
  await expect(plan({ steps: [{ step: "  Read the stack ", state: "done" }] })).resolves.toEqual({
    steps: [{ step: "Read the stack", state: "done" }],
  });
  await expect(plan({ steps: [] })).resolves.toEqual({ steps: [] });
  for (const args of [
    {},
    { steps: [{ step: "Read", state: "blocked" }] },
    { steps: [{ step: "   ", state: "todo" }] },
    { steps: [{ step: "x".repeat(161), state: "todo" }] },
    { steps: [{ step: "Read", state: "todo", note: "extra" }] },
    { steps: Array.from({ length: 11 }, (_, i) => ({ step: `Step ${i}`, state: "todo" })) },
    { steps, extra: true },
  ])
    await expect(plan(args)).rejects.toThrow("update_plan: arguments refused");
});

it("keeps the plan in the thread's journal, replaced whole, across a reopen", async () => {
  const root = mkdtempSync(join(tmpdir(), "spi-plan-"));
  roots.push(root);
  const path = join(root, "threads.db");
  const calls = [steps, steps.slice(1)];
  const engine = (database: DatabaseSync) =>
    new ThreadEngine(database, {
      runtime: {
        async run(input: RuntimeTurn<string>, events) {
          for (const [index, given] of calls.entries()) {
            const args = { steps: given };
            const callId = `plan-${index}`;
            events.toolStarted({ callId, name: "update_plan", kind: "tool", arguments: args });
            const result = JSON.stringify(await bound(input)(args));
            events.toolFinished({ callId, outcome: "completed", result });
          }
          return undefined;
        },
      },
      workspace: { resolve: () => ({ cwd: root }) },
      context: { prepare: () => ({ instructions: "", attachments: [] }) },
      tools: { offer: () => ["update_plan"] },
    });
  const database = new DatabaseSync(path);
  const writer = engine(database);
  const id = writer.create({ scope: "program", title: "Plan" });
  await writer.send(id, { prompt: "Reconcile the stack" });
  await writer.shutdown();
  database.close();

  const reopened = new DatabaseSync(path);
  const events = engine(reopened)
    .eventsSince(id, 0)
    .map((event) => ThreadEventSchema.parse(event));
  reopened.close();
  expect(threadPlan(events)).toEqual(steps.slice(1));
});
