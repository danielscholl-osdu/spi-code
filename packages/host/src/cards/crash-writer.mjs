// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { appendFileSync } from "node:fs";
import { ThreadEngine } from "@spi-code/threads";
import { CardStore } from "../../dist/cards/store.js";
import { openStore } from "../../dist/store/open.js";

const [path, stopAt, calls] = process.argv.slice(2);
const db = openStore(path);
const engine = new ThreadEngine(db, {
  runtime: { run: async () => {} },
  workspace: { resolve: () => ({ cwd: "." }) },
  context: { prepare: () => ({ instructions: "", attachments: [] }) },
  tools: { offer: () => [] },
});
const store = new CardStore(db, engine);
const threadId = engine.create({ scope: "service:search" });
const { card } = store.raise({
  threadId,
  tool: "sync_template",
  tier: "change",
  target: { repo: "Azure/search", label: "Search" },
  args: { ref: "main" },
  bindings: [{ name: "ref", value: "main" }],
});

async function checkpoint(point) {
  if (point !== stopAt) return;
  process.stdout.write(`${JSON.stringify({ point, cardId: card.id, threadId })}\n`);
  await new Promise((resolve) => process.stdin.resume().once("end", resolve));
}

await checkpoint("raised");
store.register("sync_template", async (_card, writes) => {
  appendFileSync(calls, "executor\n");
  await checkpoint("approved");
  writes.record({
    argv: ["workflow", "run", "sync-template.yml", "-R", "Azure/search", "--ref", "main"],
    bindings: card.bindings,
    accountId: "1234",
  });
  await checkpoint("intent");
  writes.executing();
  await checkpoint("executing");
  appendFileSync(calls, "send\n");
  await checkpoint("sent");
  writes.attachReceipt({ exitCode: 0, runUrl: "https://github.com/Azure/search/actions/runs/12" });
  await checkpoint("receipt");
  await checkpoint("before close");
  writes.close({
    state: "applied",
    outcome: { runUrl: "https://github.com/Azure/search/actions/runs/12" },
  });
});
await store.decide({ threadId, cardId: card.id, decision: "approve" });
await checkpoint("closed");
throw new Error(`Reached end without being killed at ${stopAt}`);
