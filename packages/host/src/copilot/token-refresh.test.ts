// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import type { CopilotClientOptions, SessionEvent } from "@microsoft/copilot-sdk";
import { expect, it, vi } from "vitest";
import { copilotApi } from "../../test/copilot-api-fixture.js";
import { CopilotRuntime, type ThreadCopilotSession } from "./runtime.js";

// The shipped runtime, against GitHub and the Copilot API on this machine. An SDK upgrade that
// changes what a session does with a replaced token fails here.
const api = vi.hoisted(() => ({ url: "" }));
vi.mock("@microsoft/copilot-sdk", async (original) => {
  const sdk = await original<typeof import("@microsoft/copilot-sdk")>();
  return {
    ...sdk,
    CopilotClient: class extends sdk.CopilotClient {
      constructor(options: CopilotClientOptions) {
        const { runtime } = options;
        if (runtime?.kind !== "spawned-stdio" || !api.url) throw new Error("No local GitHub.");
        super({
          ...options,
          runtime: {
            ...runtime,
            env: {
              ...runtime.env,
              COPILOT_API_URL: api.url,
              COPILOT_DEBUG_GITHUB_API_URL: api.url,
              HTTP_PROXY: "http://127.0.0.1:9",
              HTTPS_PROXY: "http://127.0.0.1:9",
              NO_PROXY: "127.0.0.1",
            },
          },
        });
      }
    },
  };
});

const OLD = "made-up-old-token";
const NEW = "made-up-new-token";
const OTHER = "made-up-other-token";
const NOT_CHECKED =
  "GitHub did not say which account the new token belongs to, so nothing was sent. Send again.";

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

async function setup() {
  const github = await copilotApi({ [OLD]: "octo", [NEW]: "octo", [OTHER]: "someone-else" });
  api.url = github.url;
  const root = await mkdtemp(join(tmpdir(), "spicode-token-refresh-"));
  const remembered: string[] = [];
  const gh = { token: OLD };
  const runtime = new CopilotRuntime(
    {
      appDataDir: join(root, "app"),
      capturedPath: "",
      env: {},
      onCredential: (token) => {
        if (!remembered.includes(token)) remembered.push(token);
      },
    },
    async () => gh.token,
  );
  const unregistered: string[] = [];
  github.account = async (token) => {
    if (!remembered.includes(token)) unregistered.push(token);
    return 200;
  };
  let folders = 0;
  const open = async (
    options: { model?: string; resumeId?: string; tool?: () => unknown } = {},
  ) => {
    const { tool, ...rest } = options;
    const tempPath = join(root, `thread-${++folders}`);
    await mkdir(tempPath);
    return runtime.openThreadSession(
      { tempPath },
      {
        model: "fake-model",
        ...rest,
        tools: [
          {
            name: "spi_wait",
            description: "Waits",
            parameters: { type: "object", properties: {} },
            handler: async () => {
              await tool?.();
              return "Waited.";
            },
          },
        ],
        onPermissionRequest: () => ({ kind: "approve-once" }),
      },
    );
  };
  return {
    github,
    runtime,
    open,
    remembered,
    unregistered,
    refresh: (token = NEW) => {
      gh.token = token;
      if (token === NEW) github.revoked.add(OLD);
    },
    /** What the runtime left on disk. Windows cannot read its lock files while it runs. */
    async filesAfterStop() {
      await runtime.stop();
      const names = await readdir(root, { recursive: true, withFileTypes: true });
      const files = names.filter((entry) => entry.isFile());
      return Promise.all(files.map((file) => readFile(join(file.parentPath, file.name), "latin1")));
    },
    async [Symbol.asyncDispose]() {
      await runtime.stop();
      await github[Symbol.asyncDispose]();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** Sends one prompt and waits for its turn to end. */
async function turn(thread: ThreadCopilotSession, prompt: string) {
  type Failure = Extract<SessionEvent, { type: "session.error" }>["data"];
  let text = "";
  let failure: Failure | undefined;
  let finish = () => {};
  const idle = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const stop = thread.on((event) => {
    if (event.type === "assistant.message") text += event.data.content;
    if (event.type === "session.error") failure = event.data;
    if (event.type === "session.idle") finish();
  });
  try {
    await thread.send({ prompt });
    await idle;
    return { text, failure };
  } finally {
    stop();
  }
}

it.each([
  ["open", "fake-model", false],
  ["resumed", "fake-model", false],
  ["resumed", "fake-model", true],
  ["open", "auto", false],
  ["resumed", "auto", true],
] as const)(
  "gives a session the refreshed token before its next turn: %s, %s, WebSocket %s",
  async (kind, model, socket) => {
    await using host = await setup();
    const { github, runtime, open, refresh } = host;
    github.socket = socket;
    let thread = await open({ model });
    expect(await turn(thread, "First")).toEqual({ text: "Done.", failure: undefined });
    if (kind === "resumed") {
      await thread.release();
      thread = await open({ model, resumeId: thread.sessionId });
      expect(await turn(thread, "Second")).toEqual({ text: "Done.", failure: undefined });
    }
    const generation = runtime.clientGeneration;
    github.calls.length = 0;
    refresh();

    expect(await turn(thread, "After")).toEqual({ text: "Done.", failure: undefined });
    expect(github.modelCalls()).toEqual([NEW]);
    expect(github.calls.filter(({ token }) => token === OLD)).toEqual([]);
    expect(runtime.clientGeneration).toBe(generation);
    expect(host.remembered).toEqual([OLD, NEW]);
    expect(host.unregistered).toEqual([]);
    for (const file of await host.filesAfterStop()) {
      expect(file).not.toContain(OLD);
      expect(file).not.toContain(NEW);
    }
  },
);

it("changes the model on the refreshed token, before any turn has read the models", async () => {
  await using host = await setup();
  const { github, open, refresh } = host;
  const first = await open();
  await turn(first, "First");
  await first.release();
  await host.runtime.reset();
  const thread = await open({ resumeId: first.sessionId });
  refresh();
  await expect(thread.setModel("auto", undefined)).resolves.toBe("confirmed");
  expect(github.calls.filter(({ status }) => status === 401)).toEqual([]);
});

it("keeps one thread's running turn while another takes the refreshed token", async () => {
  await using host = await setup();
  const { github, runtime, open } = host;
  const waiting = gate();
  const inTool = gate();
  const running = await open({
    tool: () => {
      inTool.open();
      return waiting.opened;
    },
  });
  const other = await open();
  const generation = runtime.clientGeneration;
  github.reply = async (body) =>
    body.includes("Use the tool") && !body.includes("Waited.")
      ? { tool: "spi_wait" }
      : { text: "Done." };
  const first = turn(running, "Use the tool");
  await inTool.opened;
  // GitHub still takes the old token, so what the running turn uses shows.
  host.refresh(NEW);
  github.revoked.clear();

  expect(await turn(other, "Meanwhile")).toEqual({ text: "Done.", failure: undefined });
  expect(running.connected).toBe(true);
  waiting.open();
  expect(await first).toEqual({ text: "Done.", failure: undefined });
  expect(github.modelCalls()).toEqual([OLD, NEW, OLD]);

  expect(await turn(running, "Next")).toEqual({ text: "Done.", failure: undefined });
  expect(github.modelCalls().at(-1)).toBe(NEW);
  expect(runtime.clientGeneration).toBe(generation);
});

it.each([false, true])(
  "says a token was replaced under a running turn, and sends the next one (WebSocket: %s)",
  async (socket) => {
    await using host = await setup();
    const { github, open, refresh } = host;
    github.socket = socket;
    const thread = await open({ tool: () => refresh() });
    github.reply = async () => ({ tool: "spi_wait" });
    const { failure } = await turn(thread, "Use the tool");
    expect(failure).toMatchObject({ errorType: "authorization", statusCode: 401 });
    await expect(thread.tokenReplaced?.()).resolves.toBe(true);
    expect(github.modelCalls()).not.toContain(NEW);

    github.reply = async () => ({ text: "Done." });
    expect(await turn(thread, "Again")).toEqual({ text: "Done.", failure: undefined });
    await expect(thread.tokenReplaced?.()).resolves.toBe(false);
  },
);

it("sends nothing on another account's token, and opens the next session as that account", async () => {
  await using host = await setup();
  const { github, open, refresh, runtime } = host;
  const thread = await open();
  const other = await open();
  await turn(thread, "First");
  github.calls.length = 0;
  refresh(OTHER);

  await expect(thread.send({ prompt: "Ask" })).rejects.toThrow("Reopen the Copilot session");
  expect(github.modelCalls()).toEqual([]);
  expect([thread.connected, other.connected]).toEqual([false, false]);

  const generation = runtime.clientGeneration;
  const reopened = await open({ resumeId: thread.sessionId });
  expect(await turn(reopened, "Again")).toEqual({ text: "Done.", failure: undefined });
  expect(github.modelCalls()).toEqual([OTHER]);
  expect(runtime.clientGeneration).toBe(generation + 1);
});

it("retires every session when a thread opens on another account's token", async () => {
  await using host = await setup();
  const { github, open, refresh, runtime } = host;
  const first = await open();
  const generation = runtime.clientGeneration;
  refresh(OTHER);
  const second = await open();
  expect([first.connected, second.connected]).toEqual([false, true]);
  expect(runtime.clientGeneration).toBe(generation + 1);
  expect(await turn(second, "Ask")).toEqual({ text: "Done.", failure: undefined });
  expect(github.modelCalls()).toEqual([OTHER]);
});

it("sends nothing on a token GitHub cannot check, and leaves the other threads open", async () => {
  await using host = await setup();
  const { github, open, refresh } = host;
  const thread = await open();
  const other = await open();
  github.account = async (token) => (token === NEW ? 503 : 200);
  refresh();
  await expect(thread.send({ prompt: "Ask" })).rejects.toThrow(NOT_CHECKED);
  await expect(thread.send({ prompt: "Ask" })).rejects.toThrow(NOT_CHECKED);
  expect(github.modelCalls()).toEqual([]);
  expect(other.connected).toBe(true);

  github.account = async () => 200;
  expect(await turn(thread, "Again")).toEqual({ text: "Done.", failure: undefined });
  expect(github.modelCalls()).toEqual([NEW]);
});

it("opens no thread on a token GitHub cannot check, and leaves the other threads open", async () => {
  await using host = await setup();
  const { github, open, refresh, runtime } = host;
  const other = await open();
  const thread = await open();
  await turn(thread, "First");
  await thread.release();
  const generation = runtime.clientGeneration;
  github.account = async (token) => (token === NEW ? 503 : 200);
  refresh();
  await expect(open()).rejects.toThrow("503");
  await expect(open({ resumeId: thread.sessionId })).rejects.toThrow("503");
  expect(other.connected).toBe(true);

  github.account = async () => 200;
  const reopened = await open({ resumeId: thread.sessionId });
  expect(await turn(reopened, "Again")).toEqual({ text: "Done.", failure: undefined });
  expect(github.modelCalls()).toEqual([OLD, NEW]);
  expect(other.connected).toBe(true);
  expect(runtime.clientGeneration).toBe(generation);
});

it("throws away an answer for the old account that arrives after the account changed", async () => {
  await using host = await setup();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  using _ = { [Symbol.dispose]: () => warning.mockRestore() };
  const { github, open, refresh } = host;
  const late = await open();
  const switching = await open();
  const answer = gate();
  const asked = gate();
  github.account = async (token) => {
    if (token === NEW) {
      asked.open();
      await answer.opened;
    }
    return 200;
  };
  refresh(NEW);
  const stale = late.send({ prompt: "Stale" }).catch((error: unknown) => error);
  await asked.opened;
  refresh(OTHER);
  await expect(switching.send({ prompt: "Ask" })).rejects.toThrow("Reopen the Copilot session");
  const reopened = await open();
  answer.open();
  const refused = await stale;
  expect(refused).toMatchObject({ message: expect.stringContaining("Reopen") });
  expect(inspect(refused, { depth: null })).not.toContain(NEW);
  expect(reopened.connected).toBe(true);
  expect(await turn(reopened, "Again")).toEqual({ text: "Done.", failure: undefined });
  expect(github.modelCalls()).toEqual([OTHER]);
});
