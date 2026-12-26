// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, fleetOf } from "@spi-code/core";
import { CardStore } from "../../../dist/cards/store.js";
import { ScopeRegistry } from "../../../dist/scopes/registry.js";
import { openStore } from "../../../dist/store/open.js";
import { openThreadHost } from "../../../dist/threads/wiring.js";
import { checkpointed, crashForge, freeze } from "./crash-card.mjs";
import { replyTo } from "./merge-pr-gh.mjs";

const [database, config, stopAt, cardId, evidenceFile] = process.argv.slice(2);
const { facts, reads, services, at, rollout } = JSON.parse(readFileSync(evidenceFile, "utf8"));
const context = createContext({
  fleet: fleetOf(services),
  clock: { now: () => new Date(at) },
  rollout,
});
const checkpoint = (point) => {
  if (point !== stopAt) return;
  process.stdout.write(`checkpoint ${point}\n`);
  freeze();
};
const { cwd, exec } = crashForge(dirname(database), config, {
  gh: fileURLToPath(new URL("./merge-pr-gh.mjs", import.meta.url)),
  replyTo,
  logged: (args) => args,
});
const original = CardStore.prototype.register;
CardStore.prototype.register = function register(tool, execute) {
  if (tool !== "merge_pr") return original.call(this, tool, execute);
  return original.call(this, tool, (card, writes) => {
    checkpoint("approved");
    return execute(card, checkpointed(writes, checkpoint));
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
  env: {},
});
const { threadId } = host.cards.get(cardId);
await host.decideCard({ threadId, cardId, decision: "approve" });
throw new Error(`Did not pause at ${stopAt}.`);
