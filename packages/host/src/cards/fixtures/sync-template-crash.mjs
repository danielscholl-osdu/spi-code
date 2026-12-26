// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ThreadEngine } from "@spi-code/threads";
import { CardStore } from "../../../dist/cards/store.js";
import { syncTemplateSender } from "../../../dist/cards/sync-template-send.js";
import { openStore } from "../../../dist/store/open.js";
import { checkpointed, crashForge, freeze } from "./crash-card.mjs";
import { replyTo } from "./sync-template-gh.mjs";

const [path, config, stopAt, draftJson] = process.argv.slice(2);
const { cwd, exec } = crashForge(dirname(path), config, {
  gh: fileURLToPath(new URL("./sync-template-gh.mjs", import.meta.url)),
  replyTo,
  logged: (argv, cwd) => ({ argv, cwd }),
});
const db = openStore(path);
const engine = new ThreadEngine(db, {
  runtime: { run: async () => {} },
  workspace: { resolve: () => ({ cwd }) },
  context: { prepare: () => ({ instructions: "", attachments: [] }) },
  tools: { offer: () => [] },
});
const cards = new CardStore(db, engine);
const threadId = engine.create({ scope: "service:partition" });
const { card } = cards.raise({ ...JSON.parse(draftJson), threadId });
const checkpoint = (point) => {
  if (point !== stopAt) return;
  process.stdout.write(`${JSON.stringify({ point, threadId, cardId: card.id })}\n`);
  freeze();
};
const sender = syncTemplateSender({
  cards,
  exec,
  lanes: () => ({ load: { cap: 1, inflight: [] } }),
  reconcile: () => checkpoint("settled"),
  signal: new AbortController().signal,
});
cards.register("sync_template", (card, writes) => {
  checkpoint("approved");
  return sender(card, checkpointed(writes, checkpoint));
});
if (stopAt === "sent") {
  process.stdout.write(`${JSON.stringify({ point: "sent", threadId, cardId: card.id })}\n`);
}
await cards.decide({ threadId, cardId: card.id, decision: "approve" });
throw new Error(`Did not reach ${stopAt}.`);
