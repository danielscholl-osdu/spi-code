// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import type { CopilotClientOptions, SessionEvent } from "@microsoft/copilot-sdk";
import { journalOutputRedactor } from "@spi-code/threads";
import { expect, it, vi } from "vitest";
import { BACKGROUND, copilotApi } from "../../test/copilot-api-fixture.js";
import { CopilotThreadAdapter } from "../threads/adapter.js";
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
const THIRD = "made-up-third-token";
const OTHER = "made-up-other-token";
const NOT_CHECKED =
  "GitHub did not say which account the new token belongs to, so nothing was sent. Send again.";
const REPLACED = "GitHub replaced the token while Copilot was working. Send again.";

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** Holds what sessions ask in the background until the token is replaced, then lets it all arrive. */
function lateBackground(github: Awaited<ReturnType<typeof copilotApi>>) {
  const held = gate();
  github.background = () => held.opened;
  return async () => {
    held.open();
    const late = { token: OLD, path: BACKGROUND, status: 401 };
    await vi.waitFor(() => expect(github.calls).toContainEqual(late), 15_000);
  };
}

const asked = (calls: readonly { token: string; path: string; status: number }[]) =>
  calls.filter(({ path }) => path !== BACKGROUND);

async function setup() {
  const github = await copilotApi({
    [OLD]: "octo",
    [NEW]: "octo",
    [THIRD]: "octo",
    [OTHER]: "someone-else",
  });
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
  const adapter = new CopilotThreadAdapter(runtime, new Map(), journalOutputRedactor, () => {});
  const tempPath = join(root, "asked");
  await mkdir(tempPath);
  /** One turn as a thread runs it: Copilot's reply, or the words the turn failed with. */
  const ask = async (
    threadId: string,
    model = "fake-model",
    { signal } = new AbortController(),
    report = false,
  ): Promise<string> => {
    let text = "";
    const ignore = () => {};
    const events = { toolStarted: ignore, toolFinished: ignore, thinking: ignore };
    const input = {
      threadId,
      turnId: `turn-${threadId}`,
      message: { model, prompt: `Question ${threadId}` },
      workspace: { sandbox: { tempPath } },
      context: {},
      tools: [],
      signal,
      ...(report ? { host: true } : {}),
    };
    try {
      await adapter.run(
        input as unknown as Parameters<typeof adapter.run>[0],
        {
          ...events,
          delta: (part: string) => {
            text += part;
          },
        } as unknown as Parameters<typeof adapter.run>[1],
      );
      return text;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  return {
    github,
    runtime,
    adapter,
    ask,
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
    const arrive = lateBackground(github);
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
    await arrive();

    expect(await turn(thread, "After")).toEqual({ text: "Done.", failure: undefined });
    expect(github.modelCalls()).toEqual([NEW]);
    expect(asked(github.calls).filter(({ token }) => token === OLD)).toEqual([]);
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
  const arrive = lateBackground(github);
  const first = await open();
  await turn(first, "First");
  await first.release();
  await host.runtime.reset();
  const thread = await open({ resumeId: first.sessionId });
  refresh();
  await arrive();
  await expect(thread.setModel("auto", undefined)).resolves.toBe("confirmed");
  expect(asked(github.calls).filter(({ status }) => status === 401)).toEqual([]);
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
  for (const options of [{}, { resumeId: thread.sessionId }]) {
    const refused = await open(options).catch((error: unknown) => error);
    expect(refused).toMatchObject({
      message: expect.stringMatching(/503 Service Unavailable: .*Unavailable \[redacted\]/u),
    });
    expect(inspect(refused, { depth: null })).not.toContain(NEW);
  }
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

it.each(["stop", "stop before a model change", "settle"] as const)(
  "keeps another thread's turn on %s while GitHub has not said whose token it is",
  async (leave) => {
    await using host = await setup();
    const { github, runtime, adapter, ask } = host;
    expect([await ask("1"), await ask("2")]).toEqual(["Done.", "Done."]);
    const generation = runtime.clientGeneration;
    const sent = gate();
    const reply = gate();
    github.reply = async (body) => {
      if (!body.includes("Question 2")) return { text: "Done." };
      sent.open();
      await reply.opened;
      return { text: "Still here." };
    };
    const running = ask("2");
    await sent.opened;
    host.refresh();
    const asked = gate();
    const answer = gate();
    let answered = false;
    github.account = async () => {
      asked.open();
      await answer.opened;
      return 200;
    };
    const stop = new AbortController();
    const started = performance.now();
    const left = ask("1", leave === "stop before a model change" ? "auto" : "fake-model", stop);
    await asked.opened;
    if (leave === "settle") await adapter.settle("1");
    else stop.abort("operator");
    await left;
    // Copilot gives an unanswered check 15 seconds; a stopped thread does not wait for it.
    expect(performance.now() - started).toBeLessThan(10_000);

    const again = ask("1").finally(() => {
      expect(answered).toBe(true);
    });
    reply.open();
    expect(await running).toBe("Still here.");
    answered = true;
    answer.open();
    expect(await again).toBe("Done.");
    expect(await ask("2")).toBe("Still here.");
    expect(runtime.clientGeneration).toBe(generation);
    expect(github.modelCalls().slice(-2)).toEqual([NEW, NEW]);
  },
);

it.each(["an idle thread", "another thread's turn", "a rollout's report"] as const)(
  "recovers a thread whose token check is never answered, beside %s",
  async (beside) => {
    await using host = await setup();
    const { github, runtime, ask } = host;
    const report = beside === "a rollout's report";
    expect(await ask("1")).toBe("Done.");
    // A warm session of the operator's would hide a report counted under the wrong lease.
    if (!report) expect(await ask("2")).toBe("Done.");
    const generation = runtime.clientGeneration;
    const idle = beside === "an idle thread";
    const sent = gate();
    const reply = gate();
    github.reply = async (body) => {
      if (idle || !body.includes("Question 2")) return { text: "Done." };
      sent.open();
      await reply.opened;
      return { text: "Still here." };
    };
    const running = idle ? undefined : ask("2", "fake-model", undefined, report);
    if (running) await sent.opened;
    host.refresh();
    const asked = gate();
    let checks = 0;
    github.account = async () => {
      if (++checks > 1) return 200;
      asked.open();
      return new Promise<never>(() => {});
    };
    using _ = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = ask("1");
    await asked.opened;
    await vi.advanceTimersByTimeAsync(16_500);
    expect(await first).toBe(NOT_CHECKED);

    if (running) {
      const early = ask("1");
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await early).toContain("Copilot session resume timed out");
      expect(runtime.clientGeneration).toBe(generation);
      reply.open();
      expect(await running).toBe("Still here.");
    }
    vi.useRealTimers();
    expect(await ask("1")).toBe("Done.");
    expect(runtime.clientGeneration).toBe(generation + 1);
    expect(await ask("2")).toBe(idle ? "Done." : "Still here.");
  },
);

it.each([
  [403, "fake-model", "Authorization error. Your credentials may be expired or invalid."],
  [403, "auto", "Authorization error. Your credentials may be expired or invalid."],
  [400, "auto", "Execution failed: 400 Bad prompt: Auto couldn't pick a model: no"],
] as const)(
  "keeps Copilot's words for a %s that arrives after the token was replaced, on %s",
  async (status, model, words) => {
    await using host = await setup();
    const { github, ask } = host;
    expect(await ask("1", model)).toBe("Done.");
    const message = "Bad prompt: Auto couldn't pick a model: no (the request was not authorized)";
    github.reply = async () => {
      host.refresh();
      return { status, message };
    };
    expect(await ask("1", model)).toContain(words);
  },
);

it.each([
  ["a turn", "fake-model", "fake-model", "/copilot_internal/user"],
  ["Auto reading the models", "auto", "auto", "/copilot_internal/user"],
  ["Auto picking a model", "auto", "auto", "/meta"],
  ["a model change", "fake-model", "auto", "/copilot_internal/user"],
] as const)(
  "says a token was replaced again after its check, in %s",
  async (_case, first, model, last) => {
    await using host = await setup();
    const { github, runtime, ask } = host;
    expect(await ask("1", first)).toBe("Done.");
    const generation = runtime.clientGeneration;
    github.calls.length = 0;
    host.refresh();
    github.answered = ({ token, path }) => {
      if (token !== NEW || path !== last) return;
      github.revoked.add(NEW);
      host.refresh(THIRD);
    };
    expect(await ask("1", model)).toBe(REPLACED);
    expect(github.calls).toContainEqual(expect.objectContaining({ token: NEW, status: 401 }));
    expect(await ask("1", model)).toBe("Done.");
    expect(github.modelCalls().at(-1)).toBe(THIRD);
    expect(runtime.clientGeneration).toBe(generation);
  },
);

it("keeps Copilot's own words when GitHub refuses the token gh still holds", async () => {
  await using host = await setup();
  const { github, ask } = host;
  expect(await ask("1")).toBe("Done.");
  host.refresh();
  github.answered = ({ token }) => {
    if (token === NEW) github.revoked.add(NEW);
  };
  expect(await ask("1", "auto")).toMatch(/model resolution leaf failed.*"status":401.*Bad cred/u);
});

it("says GitHub refused a new token on the send after the one that could not check it", async () => {
  await using host = await setup();
  const { github, ask } = host;
  expect([await ask("1"), await ask("2")]).toEqual(["Done.", "Done."]);
  github.calls.length = 0;
  host.refresh();
  github.revoked.add(NEW);
  expect(await ask("1")).toBe(NOT_CHECKED);
  expect(await ask("1")).toContain("Failed to fetch Copilot user info: 401 Unauthorized");
  expect(github.modelCalls()).toEqual([]);
});
