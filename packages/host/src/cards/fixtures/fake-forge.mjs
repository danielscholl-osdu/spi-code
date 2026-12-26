// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execOutputDelivery, jsonResult, textResult } from "@spi-code/core";

/**
 * Answers a gh read in this process. A send, and a reply that waits or dies, goes to `spawned`,
 * because only a real process shows an environment, a timeout or a signal.
 */
export function fakeForge({ replyTo, answered, spawned }) {
  const runText = async (args, opts = {}) => {
    const reply = replyTo(args);
    if (!reply || reply.wait || reply.kill || !["api", "auth"].includes(args[0]))
      return spawned(args, opts);
    if (opts.signal?.aborted)
      return textResult({ stdout: "", stderr: "", exit: null, error: "Command aborted." }, opts);
    answered(args, opts);
    const json = reply.json === undefined ? "" : JSON.stringify(reply.json);
    const stdout = `${json}${reply.stdout ?? ""}`;
    const stderr = reply.stderr ?? "";
    const delivery = execOutputDelivery(opts);
    delivery.push("stdout", stdout);
    delivery.push("stderr", stderr);
    delivery.finish();
    opts.onExit?.();
    return textResult({ stdout, stderr, exit: reply.exit ?? 0 }, opts);
  };
  return { runText, runJSON: async (args, opts) => jsonResult(await runText(args, opts)) };
}
