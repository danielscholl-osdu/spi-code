// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type Message, PROTOCOL_VERSION } from "@spi-code/contracts";
import type { Exec } from "@spi-code/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CopilotRuntime } from "../copilot/runtime.js";
import { attachHostPort } from "../process/port.js";
import type { PrivilegedGit } from "../scopes/git.js";
import { ScopeRegistry } from "../scopes/registry.js";
import type { ScopeWorkspaces } from "../scopes/workspace.js";
import { openStore } from "../store/open.js";
import { CopilotThreadAdapter } from "./adapter.js";
import { ThreadRoutes } from "./routes.js";

let root: string;
let database: DatabaseSync;
let storePath: string;
const hosts: ThreadRoutes[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), "spi-rollout-reopen-"));
  storePath = join(root, "runs.sqlite");
  database = openStore(storePath);
});

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop();
  database.close();
  await rm(root, { recursive: true, force: true });
});

function connect() {
  const runtime = {
    stop: vi.fn(async () => {}),
  } as unknown as CopilotRuntime;
  const host = new ThreadRoutes({
    db: database,
    storePath,
    scopes: new ScopeRegistry(),
    savedSweep: () => undefined,
    git: async () => ({}) as PrivilegedGit,
    exec: {
      runJSON: async () => ({ ok: false, error: "Not available.", code: null }),
      runText: async () => ({ ok: false, error: "Not available.", code: null }),
    } as Exec,
    workspaces: () =>
      ({
        prepareThread: async () => ({ ok: false, error: "No fixture workspace." }),
      }) as unknown as ScopeWorkspaces,
    runtime: async () => runtime,
    env: {},
  });
  hosts.push(host);
  const output: Message[] = [];
  const waiters = new Set<() => void>();
  let receive: (event: { data: unknown }) => void = () => {};
  attachHostPort(
    {
      on: (_event, listener) => {
        receive = listener;
      },
      postMessage: (message) => {
        output.push(message as Message);
        for (const wake of waiters) wake();
      },
      start() {},
    },
    1,
    host.routes,
  );
  let index = 0;
  async function dispatch(
    type: Extract<Message, { kind: "request" }>["type"],
    payload: Extract<Message, { kind: "request" }>["payload"],
  ) {
    const id = String(++index);
    receive({ data: { version: PROTOCOL_VERSION, id, kind: "request", type, payload } });
    const ready = () => output.find((message) => message.id === id && message.kind === "response");
    const existing = ready();
    if (existing) return existing;
    return await new Promise<Message>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(wake);
        reject(new Error(`Timed out waiting for ${type}`));
      }, 10_000);
      const wake = () => {
        const message = ready();
        if (!message) return;
        clearTimeout(timer);
        waiters.delete(wake);
        resolve(message);
      };
      waiters.add(wake);
    });
  }
  return { host, dispatch };
}

type Port = ReturnType<typeof connect>;

async function rollout(port: Port, sha: string) {
  const reply = await port.dispatch("thread.rollout", { sha });
  if (reply.type !== "thread.rollout.result") throw new Error("Rollout did not open");
  return reply.payload;
}

async function settle(port: Port, threadId: string) {
  const reply = await port.dispatch("thread.settle", { threadId });
  if (reply.type !== "thread.settled") throw new Error("Thread did not settle");
}

async function list(port: Port) {
  const reply = await port.dispatch("threads.list", {});
  if (reply.type !== "threads.result") throw new Error("Threads did not list");
  return reply.payload.threads;
}

it.each([
  ["Unsettle", false],
  ["Undo", true],
] as const)(
  "%s refuses to reopen a settled rollout while a newer thread is open",
  async (_label, restore) => {
    const port = connect();
    const sha = "a".repeat(40);
    const first = await rollout(port, sha);
    await settle(port, first.threadId);
    const second = await rollout(port, sha);
    const reopen = vi.spyOn(CopilotThreadAdapter.prototype, "reopen");

    const reply = await port.dispatch("thread.unsettle", {
      threadId: first.threadId,
      ...(restore ? { restore: true as const } : {}),
    });

    expect(reply).toMatchObject({
      type: "error",
      payload: { message: expect.stringMatching(/rollout is already open in another thread/u) },
    });
    expect((await list(port)).find(({ id }) => id === first.threadId)?.status).toBe("Settled");
    expect(
      (await list(port)).filter(
        ({ thread, status }) =>
          thread.rollout === sha && status !== "Settled" && status !== "Can't be read",
      ),
    ).toHaveLength(1);
    expect(reopen).not.toHaveBeenCalled();
    expect(second.threadId).not.toBe(first.threadId);
  },
);

it.each([
  ["Unsettle with no newer thread", "no newer thread", false],
  ["Undo with no newer thread", "no newer thread", true],
  ["Unsettle with a newer thread settled again", "newer thread settled again", false],
  ["Undo with a newer thread settled again", "newer thread settled again", true],
] as const)("allows %s", async (_label, state, restore) => {
  const port = connect();
  const sha = "b".repeat(40);
  const first = await rollout(port, sha);
  await settle(port, first.threadId);
  if (state === "newer thread settled again") {
    const second = await rollout(port, sha);
    await settle(port, second.threadId);
  }

  const reply = await port.dispatch("thread.unsettle", {
    threadId: first.threadId,
    ...(restore ? { restore: true as const } : {}),
  });

  expect(reply.type).toBe("thread.unsettled");
  expect((await list(port)).find(({ id }) => id === first.threadId)?.status).toBe("Open");
});

it.each([
  ["Unsettle of a thread with no rollout", undefined, "c".repeat(40), false],
  ["Undo of a thread with no rollout", undefined, "c".repeat(40), true],
  ["Unsettle of a thread for another rollout", "d".repeat(40), "e".repeat(40), false],
  ["Undo of a thread for another rollout", "d".repeat(40), "e".repeat(40), true],
] as const)("leaves %s unchanged", async (_label, firstSha, otherSha, restore) => {
  const port = connect();
  const first =
    firstSha === undefined
      ? await port.dispatch("thread.start", { scope: "program" }).then((reply) => {
          if (reply.type !== "thread.started") throw new Error("Thread did not start");
          return { threadId: reply.payload.threadId };
        })
      : await rollout(port, firstSha);
  await settle(port, first.threadId);
  await rollout(port, otherSha);

  const reply = await port.dispatch("thread.unsettle", {
    threadId: first.threadId,
    ...(restore ? { restore: true as const } : {}),
  });

  expect(reply.type).toBe("thread.unsettled");
  expect((await list(port)).find(({ id }) => id === first.threadId)?.status).toBe("Open");
});

it.each([
  ["Unsettle", false],
  ["Undo", true],
] as const)(
  "%s treats a newer rollout thread that cannot be read as not open",
  async (_label, restore) => {
    const port = connect();
    const sha = "f".repeat(40);
    const first = await rollout(port, sha);
    await settle(port, first.threadId);
    const second = await rollout(port, sha);
    await port.host.stop();
    database
      .prepare(
        "UPDATE thread_engine_journal SET payload = 'not json' WHERE thread_id = ? AND sequence = 1",
      )
      .run(second.threadId);
    hosts.splice(hosts.indexOf(port.host), 1);
    const restarted = connect();

    expect((await list(restarted)).find(({ id }) => id === second.threadId)?.status).toBe(
      "Can't be read",
    );
    const reply = await restarted.dispatch("thread.unsettle", {
      threadId: first.threadId,
      ...(restore ? { restore: true as const } : {}),
    });

    expect(reply.type).toBe("thread.unsettled");
    expect((await list(restarted)).find(({ id }) => id === first.threadId)?.status).toBe("Open");
  },
);

it("refuses a message sent to a settled rollout while a newer thread is open", async () => {
  const port = connect();
  const sha = "1".repeat(40);
  const first = await rollout(port, sha);
  await settle(port, first.threadId);
  await rollout(port, sha);

  const reply = await port.dispatch("thread.send", {
    threadId: first.threadId,
    message: { prompt: "Continue" },
  });

  expect(reply).toMatchObject({
    type: "error",
    payload: { message: expect.stringMatching(/rollout is already open in another thread/u) },
  });
  expect((await list(port)).find(({ id }) => id === first.threadId)?.status).toBe("Settled");
});

it("does not open a settled rollout when the window marks it seen and opened", async () => {
  const port = connect();
  const sha = "2".repeat(40);
  const first = await rollout(port, sha);
  await settle(port, first.threadId);
  await rollout(port, sha);
  const sequence = (await list(port)).find(({ id }) => id === first.threadId)?.sequence;
  if (sequence === undefined) throw new Error("Settled rollout was not listed");

  const reply = await port.dispatch("thread.seen", {
    threadId: first.threadId,
    sequence,
    opened: true,
  });

  expect(reply.type).toBe("thread.seen.result");
  expect((await list(port)).find(({ id }) => id === first.threadId)?.status).toBe("Settled");
});

it("recovers a settled rollout beside its open replacement without opening both", async () => {
  const port = connect();
  const sha = "3".repeat(40);
  const first = await rollout(port, sha);
  await settle(port, first.threadId);
  const second = await rollout(port, sha);
  await port.host.stop();
  hosts.splice(hosts.indexOf(port.host), 1);
  const restarted = connect();
  const threads = await list(restarted);

  expect(threads.find(({ id }) => id === first.threadId)?.status).toBe("Settled");
  expect(threads.find(({ id }) => id === second.threadId)?.status).toBe("Open");
});

it("starts Continue in as a child without reopening the settled rollout", async () => {
  const port = connect();
  const sha = "4".repeat(40);
  const first = await rollout(port, sha);
  await settle(port, first.threadId);
  const second = await rollout(port, sha);

  const reply = await port.dispatch("thread.start", {
    scope: "program",
    parent: first.threadId,
  });

  if (reply.type !== "thread.started") throw new Error("Continuation did not start");
  expect(reply.payload.thread).not.toHaveProperty("rollout");
  expect((await list(port)).find(({ id }) => id === first.threadId)?.status).toBe("Settled");
  expect((await list(port)).find(({ id }) => id === second.threadId)?.status).toBe("Open");
});
