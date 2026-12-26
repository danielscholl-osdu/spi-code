// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HostExec } from "../../../dist/exec/host-exec.js";
import { fakeForge } from "./fake-forge.mjs";

/** The forge a crash writer talks to: its reads come from `config`, its send runs the fake gh. */
export function crashForge(root, config, { gh, replyTo, logged }) {
  const cwd = join(root, "forge");
  const bin = join(root, "bin");
  const { log, ...answers } = JSON.parse(readFileSync(config, "utf8"));
  const host = new HostExec({
    appData: root,
    capturedPath: bin,
    installer: { binDir: async () => bin },
    env: { PATH: bin },
  });
  const forge = fakeForge({
    replyTo: (args) => replyTo(args, answers),
    answered: (args) => appendFileSync(log, `${JSON.stringify(logged(args, cwd))}\n`),
    spawned: (args, opts) =>
      host.runText(process.execPath, [gh, config, ...args], { ...opts, cwd }),
  });
  return {
    cwd,
    exec: {
      runText: (_cmd, args, opts) => forge.runText(args, opts),
      runJSON: (_cmd, args, opts) => forge.runJSON(args, opts),
    },
  };
}

/** Freezes the process at a synchronous store boundary until the parent kills it. */
export function freeze() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

/** A card's writes, with a checkpoint after each one reaches the store. */
export function checkpointed(writes, checkpoint) {
  const then =
    (point, write) =>
    (...args) => {
      const result = write(...args);
      checkpoint(point);
      return result;
    };
  return {
    ...writes,
    record: then("intent", writes.record),
    executing: then("executing", writes.executing),
    attachReceipt: then("receipt", writes.attachReceipt),
    close: then("closed", writes.close),
  };
}
