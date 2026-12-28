// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { ThreadEngine } from "@spi-code/threads";
import { PhaseStore } from "../../../dist/cards/phase-store.js";
import { openStore } from "../../../dist/store/open.js";

const [dbPath, phaseId, action, count, stopAt] = process.argv.slice(2);
const db = openStore(dbPath);
const engine = new ThreadEngine(db, {
  runtime: { run: async () => {} },
  workspace: { resolve: () => ({ cwd: "." }) },
  context: { prepare: () => ({ instructions: "", attachments: [] }) },
  tools: { offer: () => [] },
});
const phases = new PhaseStore(db, engine, true);

function checkpoint(point) {
  if (point !== stopAt) return;
  process.stdout.write(`${point}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const prepare = db.prepare.bind(db);
db.prepare = (sql) => {
  const statement = prepare(sql);
  if (!sql.includes("INSERT INTO phase_receipts")) return statement;
  return {
    run: (...args) => {
      checkpoint("before receipt");
      statement.run(...args);
      checkpoint("after receipt");
    },
  };
};
const exec = db.exec.bind(db);
db.exec = (sql) => {
  if (sql !== "COMMIT") return exec(sql);
  checkpoint("before commit");
  exec(sql);
  checkpoint("after commit");
};

const closing = JSON.parse(count);
const { threadId } = phases.get(phaseId);
const input = { threadId, phaseId, confirmation: "" };
if (action === "done") phases.finish(phaseId, true, closing);
else phases.operate(action, input, "You", [], "b".repeat(40), [], undefined, closing);
throw new Error(`Did not reach the crash checkpoint: ${stopAt}`);
