// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CopilotClient } from "@github/copilot-sdk";
import { buildClientOptions } from "../packages/host/dist/copilot/runtime.js";

/** @param {() => Promise<void>} run */
function operation(run) {
  return Promise.resolve()
    .then(run)
    .then(
      () => "resolved",
      () => "rejected",
    );
}

/**
 * @param {import("@microsoft/copilot-sdk").CopilotClient | CopilotClient} client
 * @param {{sessionId: string, abort: () => Promise<void>, disconnect: () => Promise<void>}} session
 * @param {"abort" | "detach" | "delete"} [kind]
 */
export async function injectLifecycleFaults(client, session, kind) {
  const connection = Reflect.get(client, "connection");
  const send = connection.sendRequest;
  /** @type {Record<string, unknown>} */
  const observed = {};
  const actions = {
    abort: () => session.abort(),
    detach: () => session.disconnect(),
    delete: () => client.deleteSession(session.sessionId),
  };
  for (const [action, run] of Object.entries(actions)) {
    if (kind !== undefined && action !== kind) continue;
    /** @type {string[]} */
    const calls = [];
    /** @type {{reject?: (error: Error) => void}} */
    const release = {};
    const held = new Promise((_, reject) => {
      release.reject = reject;
    });
    // The reject occurs only when the patched RPC takes ownership.
    connection.sendRequest = function (
      /** @type {string} */ method,
      /** @type {unknown[]} */ ...args
    ) {
      if (method === `session.${action}`) {
        calls.push(method);
        if (calls.length === 1) return Promise.reject(new Error("Probe rejected RPC"));
        return held;
      }
      return send.call(this, method, ...args);
    };
    try {
      const rejected = await operation(run);
      const pending = operation(run);
      const after700ms = await Promise.race([pending, delay(700, "pending")]);
      const second = action === "detach" || action === "delete" ? operation(run) : undefined;
      const concurrent = second && (await Promise.race([second, delay(100, "pending")]));
      const callsBeforeRelease = calls.length;
      if (calls.length > 1) release.reject?.(new Error("Probe released held RPC"));
      observed[action] = {
        rejected,
        after700ms,
        afterRelease: await pending,
        concurrent,
        callsBeforeRelease,
        concurrentAfterRelease: await second,
        calls,
      };
    } finally {
      connection.sendRequest = send;
    }
  }
  return observed;
}

/**
 * @param {{paths: {app: string, worktree: string}, authEnv: NodeJS.ProcessEnv, token: string}} ctx
 * @param {string} baseDirectory
 */
export async function recordLegacy(ctx, baseDirectory) {
  const options = buildClientOptions(
    { appDataDir: ctx.paths.app, capturedPath: "", env: ctx.authEnv },
    ctx.authEnv,
  );
  const client = new CopilotClient({ ...options, baseDirectory });
  try {
    await client.start();
    const session = await client.createSession({
      model: "auto",
      gitHubToken: ctx.token,
      workingDirectory: ctx.paths.worktree,
      streaming: true,
      enableConfigDiscovery: false,
      availableTools: [],
      onPermissionRequest: () => ({ kind: "reject" }),
    });
    const prompt = `Reply with only OK. SPI SDK continuity ${randomUUID()}`;
    /** @type {Promise<Record<string, unknown>> | undefined} */
    let abortFault;
    const unsubscribe = session.on("assistant.turn_start", () => {
      abortFault ??= injectLifecycleFaults(client, session, "abort");
    });
    try {
      await session.sendAndWait({ prompt }, 60_000);
    } finally {
      unsubscribe();
    }
    const events = await session.getEvents();
    const faults = {
      ...(await abortFault),
      ...(await injectLifecycleFaults(client, session, "detach")),
      ...(await injectLifecycleFaults(client, session, "delete")),
    };
    await session.disconnect();
    return {
      id: session.sessionId,
      prompt,
      kinds: events.map(({ type }) => type),
      faults,
    };
  } finally {
    await client.forceStop();
  }
}
