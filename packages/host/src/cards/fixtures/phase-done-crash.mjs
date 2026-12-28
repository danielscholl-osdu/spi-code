// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync, writeSync } from "node:fs";
import { createContext } from "@spi-code/core";
import { ThreadEngine } from "@spi-code/threads";
import { PhaseRunner } from "../../../dist/cards/phase-runner.js";
import { PhaseStore } from "../../../dist/cards/phase-store.js";
import { CardStore } from "../../../dist/cards/store.js";
import { openStore } from "../../../dist/store/open.js";

const [dbPath, inputPath, killAt] = process.argv.slice(2);
const read = JSON.parse(readFileSync(inputPath, "utf8"));
read.now = new Date(read.now);
read.source.context = createContext({ clock: { now: () => read.now } });

function checkpoint(point) {
  if (point !== killAt) return;
  writeSync(1, point);
  process.kill(process.pid, "SIGKILL");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const db = openStore(dbPath);
const engine = new ThreadEngine(db, {
  runtime: { run: async () => {} },
  workspace: { resolve: () => ({ cwd: "." }) },
  context: { prepare: () => ({ instructions: "", attachments: [] }) },
  tools: { offer: () => [] },
  blocksSettlement: () => true,
});
const phases = new PhaseStore(
  db,
  engine,
  true,
  undefined,
  () => +read.now,
  ({ text }) => {
    if (text?.startsWith("Rollout done.")) checkpoint("notice");
  },
);
const prepare = db.prepare.bind(db);
db.prepare = (sql) => {
  const statement = prepare(sql);
  if (!sql.includes("INSERT INTO phase_receipts")) return statement;
  return {
    run: (...args) => {
      if (args.includes("closing-count")) checkpoint("closing count");
      return statement.run(...args);
    },
  };
};
const unread = async () => ({ ok: false, code: 404, error: "not read" });
const runner = new PhaseRunner(
  phases,
  new CardStore(db, engine, undefined, undefined, undefined, true),
  { runText: unread, runJSON: unread },
  new AbortController().signal,
  () => {},
);
await runner.afterRead(() => read, undefined, false);
throw new Error(`Did not reach the crash checkpoint: ${killAt}`);
