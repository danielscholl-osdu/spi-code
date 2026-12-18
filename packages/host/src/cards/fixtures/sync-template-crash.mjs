// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { dirname, join } from "node:path";
import { ThreadEngine } from "@spi-code/threads";
import { CardStore } from "../../../dist/cards/store.js";
import { syncTemplateSender } from "../../../dist/cards/sync-template-send.js";
import { HostExec } from "../../../dist/exec/host-exec.js";
import { openStore } from "../../../dist/store/open.js";

const [path, config, stopAt, draftJson] = process.argv.slice(2);
const root = dirname(path);
const cwd = join(root, "forge");
const bin = join(root, "bin");
const gh = join(bin, "gh");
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
  // Freeze at the real synchronous store boundary until the parent kills this process.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
const host = new HostExec({
  appData: root,
  capturedPath: bin,
  installer: { binDir: async () => bin },
  env: { PATH: bin },
});
const exec = {
  runJSON: (_cmd, argv, opts) =>
    host.runJSON(process.execPath, [gh, config, ...argv], { ...opts, cwd }),
  runText: (_cmd, argv, opts) =>
    host.runText(process.execPath, [gh, config, ...argv], { ...opts, cwd }),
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
  return sender(card, {
    ...writes,
    record(input) {
      const intent = writes.record(input);
      checkpoint("intent");
      return intent;
    },
    executing() {
      const next = writes.executing();
      checkpoint("executing");
      return next;
    },
    attachReceipt(value) {
      const result = writes.attachReceipt(value);
      checkpoint("receipt");
      return result;
    },
    close(result, receipt) {
      const next = writes.close(result, receipt);
      checkpoint("closed");
      return next;
    },
  });
});
if (stopAt === "sent") {
  process.stdout.write(`${JSON.stringify({ point: "sent", threadId, cardId: card.id })}\n`);
}
await cards.decide({ threadId, cardId: card.id, decision: "approve" });
throw new Error(`Did not reach ${stopAt}.`);
