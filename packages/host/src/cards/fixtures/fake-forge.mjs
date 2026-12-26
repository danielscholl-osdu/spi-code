// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execOutputDelivery, jsonResult, textResult } from "@spi-code/core";

// No read has a limit this short, so one that does is a mistake HostExec must see.
const SHORTEST_LIMIT_MS = 1_000;

/**
 * Answers an ordinary, successful gh read in this process. Everything else goes to `spawned`,
 * because only a real process shows an environment, an exit, a time limit or a signal.
 */
export function fakeForge({ replyTo, answered, spawned, everyRead = () => false }) {
  const runText = async (args, opts = {}) => {
    const reply = replyTo(args);
    if (
      everyRead() ||
      !reply ||
      reply.wait ||
      reply.kill ||
      reply.exit ||
      !["api", "auth"].includes(args[0]) ||
      !((opts.timeoutMs ?? SHORTEST_LIMIT_MS) >= SHORTEST_LIMIT_MS)
    )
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
    return textResult({ stdout, stderr, exit: 0 }, opts);
  };
  return { runText, runJSON: async (args, opts) => jsonResult(await runText(args, opts)) };
}
