// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createContext, fleetOf } from "@spi-code/core";
import { CardStore } from "../../../dist/cards/store.js";
import { HostExec } from "../../../dist/exec/host-exec.js";
import { ScopeRegistry } from "../../../dist/scopes/registry.js";
import { openStore } from "../../../dist/store/open.js";
import { openThreadHost } from "../../../dist/threads/wiring.js";

const [database, config, stopAt, cardId, evidenceFile] = process.argv.slice(2);
const root = dirname(database);
const cwd = join(root, "forge");
const bin = join(root, "bin");
const gh = join(bin, "gh");
const { facts, reads, services, at, rollout } = JSON.parse(readFileSync(evidenceFile, "utf8"));
const context = createContext({
  fleet: fleetOf(services),
  clock: { now: () => new Date(at) },
  rollout,
});
const checkpoint = (point) => {
  if (point !== stopAt) return;
  process.stdout.write(`checkpoint ${point}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
const native = new HostExec({
  appData: root,
  capturedPath: bin,
  installer: { binDir: async () => bin },
  env: { PATH: bin },
});
const exec = {
  runText: (_cmd, args, opts) =>
    native.runText(process.execPath, [gh, config, ...args], { ...opts, cwd }),
  runJSON: (_cmd, args, opts) =>
    native.runJSON(process.execPath, [gh, config, ...args], { ...opts, cwd }),
};
const original = CardStore.prototype.register;
CardStore.prototype.register = function register(tool, execute) {
  if (tool !== "merge_pr") return original.call(this, tool, execute);
  return original.call(this, tool, (card, writes) => {
    checkpoint("approved");
    return execute(card, {
      ...writes,
      record(input, charge) {
        const intent = writes.record(input, charge);
        checkpoint("intent");
        return intent;
      },
      executing() {
        const next = writes.executing();
        checkpoint("executing");
        return next;
      },
      attachReceipt(receipt) {
        const intent = writes.attachReceipt(receipt);
        checkpoint("receipt");
        return intent;
      },
      close(result, receipt) {
        const next = writes.close(result, receipt);
        checkpoint("closed");
        return next;
      },
    });
  });
};

const unavailable = () => {
  throw new Error("This fixture only runs the card host.");
};
const db = openStore(database);
const host = openThreadHost({
  db,
  storePath: database,
  scopes: new ScopeRegistry(services),
  savedSweep: () => ({ view: { sweptAt: at }, actionEvidence: { facts, context, reads } }),
  git: unavailable,
  runtime: unavailable,
  workspaces: unavailable,
  forgeCwd: cwd,
  exec,
  env: { SPI_CODE_ROLLOUT: "1" },
});
const { threadId } = host.cards.get(cardId);
await host.decideCard({ threadId, cardId, decision: "approve" });
throw new Error(`Did not pause at ${stopAt}.`);
