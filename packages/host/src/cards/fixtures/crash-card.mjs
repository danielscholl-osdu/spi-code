// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { join } from "node:path";
import { HostExec } from "../../../dist/exec/host-exec.js";
import { readSendCredential } from "../../../dist/exec/send-credential.js";

/** The forge a crash writer talks to: every command runs `gh`, which answers from `config`. */
export function crashForge(root, config, gh) {
  const cwd = join(root, "forge");
  const bin = join(root, "bin");
  const host = new HostExec({
    appData: root,
    capturedPath: bin,
    installer: { binDir: async () => bin },
    env: { PATH: bin },
  });
  const exec = {
    runText: (_cmd, args, opts) =>
      host.runText(process.execPath, [gh, config, ...args], { ...opts, cwd }),
    runJSON: (_cmd, args, opts) =>
      host.runJSON(process.execPath, [gh, config, ...args], { ...opts, cwd }),
    sendCredential: (host, signal) => readSendCredential(exec, host, cwd, () => {}, signal),
  };
  return { cwd, exec };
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
