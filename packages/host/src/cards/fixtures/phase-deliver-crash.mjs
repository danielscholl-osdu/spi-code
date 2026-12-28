// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { appendFileSync, readFileSync } from "node:fs";
import { createContext, TEMPLATE_REPO } from "@spi-code/core";
import { ThreadEngine } from "@spi-code/threads";
import { PhaseRunner } from "../../../dist/cards/phase-runner.js";
import { PhaseStore } from "../../../dist/cards/phase-store.js";
import { CardStore } from "../../../dist/cards/store.js";
import { SendCredential } from "../../../dist/exec/send-credential.js";
import { openStore } from "../../../dist/store/open.js";

const [dbPath, inputPath, log, stopAt] = process.argv.slice(2);
const found = JSON.parse(readFileSync(inputPath, "utf8"));
found.now = new Date(found.now);
found.source.context = createContext({ clock: { now: () => found.now } });
const db = openStore(dbPath);
const engine = new ThreadEngine(db, {
  runtime: { run: async () => {} },
  workspace: { resolve: () => ({ cwd: "." }) },
  context: { prepare: () => ({ instructions: "", attachments: [] }) },
  tools: { offer: () => [] },
});
const phases = new PhaseStore(db, engine, true, undefined, () =>
  Date.parse(found.source.facts.sweep.at),
);
const cards = new CardStore(db, engine, undefined, undefined, undefined, true);

function checkpoint(point) {
  if (point !== stopAt) return;
  process.stdout.write(`${point}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const recordIntent = phases.recordIntent.bind(phases);
phases.recordIntent = (...args) => {
  checkpoint("before intent");
  recordIntent(...args);
  checkpoint("after intent");
};
const recordResult = phases.recordResult.bind(phases);
phases.recordResult = (...args) => {
  checkpoint("after receipt");
  recordResult(...args);
  checkpoint("after result");
};
const signedIn = readFileSync(
  new URL("../../setup/fixtures/gh-status-ok.txt", import.meta.url),
  "utf8",
);
const captured = JSON.parse(
  readFileSync(new URL("./sync-template-reads.json", import.meta.url), "utf8"),
);
const exec = {
  async runJSON(cmd, args) {
    if (cmd !== "gh") throw new Error(`Unexpected command ${cmd}`);
    const url = args[1] === "--hostname" ? args[3] : args[1];
    let data;
    if (url === `repos/${TEMPLATE_REPO}/commits/main`) data = { sha: found.model.head.sha };
    else if (url === "user") data = { id: 123 };
    else if (url === "graphql")
      data = {
        data: {
          repository: {
            marker: { text: "0".repeat(40) },
            pullRequests: { totalCount: 0, nodes: [] },
          },
        },
      };
    else if (url.includes("/compare/")) data = captured.compare;
    else if (url.includes("/actions/variables")) data = captured.vars;
    else if (url.includes("/actions/workflows/")) data = captured.active;
    else if (url === "repos/Azure/search") data = captured.ref;
    else throw new Error(`Unexpected gh read: ${url}`);
    return { ok: true, data };
  },
  async runText(cmd, args) {
    if (cmd !== "gh") throw new Error(`Unexpected command ${cmd}`);
    if (args[0] === "auth") return { ok: true, data: signedIn, exitCode: 0 };
    if (args.join(" ") !== "workflow run sync-template.yml -R Azure/search --ref main")
      throw new Error(`Unexpected gh write: ${args.join(" ")}`);
    appendFileSync(log, `${args[4]}\n`);
    checkpoint("after dispatch");
    return { ok: true, exitCode: 0, data: "https://github.com/Azure/search/actions/runs/99\n" };
  },
  sendCredential: async (host) => ({
    ok: true,
    data: new SendCredential(host, "x-access-token", "made-up-send-token-0001"),
  }),
};
await new PhaseRunner(phases, cards, exec, new AbortController().signal, () => {}).afterRead(
  () => found,
);
throw new Error(`Did not reach the crash checkpoint: ${stopAt}`);
