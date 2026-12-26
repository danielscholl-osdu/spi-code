// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { type Message, PROTOCOL_VERSION, parseMessage, ThreadEventSchema } from "./index.js";

const envelope = { version: PROTOCOL_VERSION, id: "request-1" } as const;
const messages = [
  { ...envelope, kind: "event", type: "host.hello", payload: { pid: 123 } },
  { ...envelope, kind: "request", type: "ping", payload: {} },
  { ...envelope, kind: "response", type: "pong", payload: {} },
  { ...envelope, kind: "request", type: "models.list", payload: {} },
  {
    ...envelope,
    kind: "response",
    type: "models.result",
    payload: { models: [{ id: "model-1", name: "Model One" }] },
  },
  {
    ...envelope,
    kind: "request",
    type: "turn.start",
    payload: { modelId: "model-1", prompt: "Hello" },
  },
  { ...envelope, kind: "event", type: "turn.delta", payload: { text: "Hello back" } },
  { ...envelope, kind: "event", type: "turn.end", payload: { reason: "completed" } },
  {
    ...envelope,
    kind: "event",
    type: "tool.call",
    payload: { callId: "call-1", name: "spi_brief", arguments: { fresh: true } },
  },
  {
    ...envelope,
    kind: "response",
    type: "error",
    payload: { code: "TURN_FAILED", message: "The turn failed" },
  },
  { ...envelope, kind: "event", type: "signin.state", payload: { signedIn: true, mode: "gh" } },
  { ...envelope, kind: "event", type: "session.ended", payload: { reason: "credential_changed" } },
] satisfies Message[];

describe("M0 message contract", () => {
  it.each(messages)("round-trips $type", (message) => {
    expect(parseMessage(JSON.parse(JSON.stringify(message)))).toEqual({
      ok: true,
      message,
    });
  });

  describe("thread summary compatibility", () => {
    const result = (done: boolean) => ({
      ...envelope,
      kind: "response" as const,
      type: "threads.result" as const,
      payload: {
        threads: [
          {
            id: "thread-1",
            thread: { scope: "program" },
            status: "Open" as const,
            sequence: 4,
            updatedAt: 1700000000000,
            settledAt: null,
            done,
          },
        ],
      },
    });

    it("normalizes a legacy completed unread mark", () => {
      const parsed = parseMessage(result(true));
      expect(parsed).toEqual({
        ok: true,
        message: {
          ...result(true),
          payload: {
            threads: [
              {
                id: "thread-1",
                thread: { scope: "program" },
                status: "Open",
                sequence: 4,
                updatedAt: 1700000000000,
                settledAt: null,
                activeAt: 1700000000000,
                lastOutcome: "completed",
                unread: true,
              },
            ],
          },
        },
      });
    });

    it("normalizes a legacy false mark without guessing an outcome", () => {
      const parsed = parseMessage(result(false));
      expect(parsed).toMatchObject({
        ok: true,
        message: {
          payload: {
            threads: [
              {
                activeAt: 1700000000000,
                unread: false,
              },
            ],
          },
        },
      });
      if (parsed.ok && parsed.message.type === "threads.result")
        expect(parsed.message.payload.threads[0]).not.toHaveProperty("lastOutcome");
    });
  });

  it("trims thread note text and rejects whitespace-only text", () => {
    const note = {
      threadId: "thread-1",
      sequence: 2,
      at: 1700000000000,
      type: "thread.note",
      kind: "done",
    };
    expect(ThreadEventSchema.parse({ ...note, text: " \n Finished. \t " })).toMatchObject({
      text: "Finished.",
    });
    expect(ThreadEventSchema.safeParse({ ...note, text: " \n\t " }).success).toBe(false);
  });

  it.each([
    null,
    [],
    {},
    { ...messages[0], version: 1 },
    { ...messages[0], id: "" },
    { ...messages[0], kind: "request" },
    { ...messages[0], unexpected: true },
    { ...messages[0], type: "unknown.message" },
    { ...messages[0], payload: { pid: "123" } },
    { ...messages[0], payload: { pid: 1.5 } },
    { ...messages[0], payload: { pid: 0 } },
  ])("rejects malformed input with a structured reason: %j", (input) => {
    const result = parseMessage(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.rejection.reason).toBe("invalid_message");
      expect(result.rejection.issues.length).toBeGreaterThan(0);
      expect(result.rejection.issues[0]).toEqual({
        code: expect.any(String),
        path: expect.any(Array),
        message: expect.any(String),
      });
    }
  });

  it.each(messages)("rejects extra payload fields in $type", (message) => {
    expect(
      parseMessage({
        ...message,
        payload: { ...message.payload, unexpected: true },
      }).ok,
    ).toBe(false);
  });

  it.each(messages)("rejects missing payload fields in $type", (message) => {
    expect(parseMessage({ ...message, payload: null }).ok).toBe(false);
    for (const field of Object.keys(message.payload)) {
      const payload = { ...message.payload };
      Reflect.deleteProperty(payload, field);
      expect(parseMessage({ ...message, payload }).ok).toBe(false);
    }
  });

  const model = {
    id: "model-1",
    name: "Model One",
    multiplier: 1,
    reasoning: { supported: true, levels: ["low", "high"], defaultLevel: "low" },
    policy: { state: "enabled", reason: "not known" },
  };
  const usage = { used: 10, entitlement: "unlimited", resetAt: "2026-12-01T00:00:00Z" };
  const catalog = { models: [model], account: { login: "octocat" }, usage };

  it.each([
    ["models.result", "response", catalog],
    ["models.result", "response", { models: [], account: "not known", usage: "not known" }],
    ["signin.state", "event", { signedIn: false, mode: "stub" }],
    ["error", "response", { code: "refused", message: "Not sent", recorded: true }],
    ["tool.call", "event", { callId: "c", name: "brief", arguments: {}, outcome: "refused" }],
  ])("round-trips %s with its optional fields: %#", (type, kind, payload) => {
    const message = { ...envelope, kind, type, payload };
    expect(parseMessage(message)).toEqual({ ok: true, message });
  });

  it.each([
    ["a stub that claims a gh sign-in", "signin.state", { signedIn: true, mode: "stub" }],
    ["a sign-in token", "signin.state", { signedIn: true, mode: "gh", token: "x" }],
    ["a token at a session's end", "session.ended", { reason: "credential_changed", token: "x" }],
    [
      "a token on a tool call",
      "tool.call",
      { callId: "c", name: "brief", arguments: {}, token: "x" },
    ],
    ["an unknown sign-in mode", "signin.state", { signedIn: true, mode: "token" }],
    ["an unknown session ending", "session.ended", { reason: "expired" }],
    ["an unknown turn ending", "turn.end", { reason: "stopped" }],
    ["a turn with no prompt", "turn.start", { modelId: "model-1", prompt: "" }],
    ["a turn with no model", "turn.start", { modelId: "", prompt: "Hello" }],
    ["an error with no code", "error", { code: "", message: "Not sent" }],
    ["an error with no message", "error", { code: "refused", message: "" }],
    [
      "an unknown tool outcome",
      "tool.call",
      { callId: "c", name: "brief", arguments: {}, outcome: "cancelled" },
    ],
    [
      "more of the account than its login",
      "models.result",
      { ...catalog, account: { login: "octocat", email: "x" } },
    ],
    ["an account with no login", "models.result", { ...catalog, account: { login: "" } }],
    ["an extra usage field", "models.result", { ...catalog, usage: { ...usage, plan: "pro" } }],
    ["usage below zero", "models.result", { ...catalog, usage: { ...usage, used: -1 } }],
    [
      "a reset time without a zone",
      "models.result",
      { ...catalog, usage: { ...usage, resetAt: "2026-12-01T00:00:00" } },
    ],
    [
      "an extra reasoning field",
      "models.result",
      { models: [{ ...model, reasoning: { ...model.reasoning, effort: "low" } }] },
    ],
    [
      "an extra policy field",
      "models.result",
      { models: [{ ...model, policy: { ...model.policy, terms: "x" } }] },
    ],
    [
      "an unknown policy state",
      "models.result",
      { models: [{ ...model, policy: { ...model.policy, state: "blocked" } }] },
    ],
    ["a multiplier below zero", "models.result", { models: [{ ...model, multiplier: -1 }] }],
  ])("rejects %s", (_name, type, payload) => {
    const kind = { "turn.start": "request", error: "response", "models.result": "response" }[type];
    expect(parseMessage({ ...envelope, kind: kind ?? "event", type, payload })).toMatchObject({
      ok: false,
      rejection: {
        issues: expect.arrayContaining([
          {
            code: expect.any(String),
            path: expect.arrayContaining(["payload"]),
            message: expect.any(String),
          },
        ]),
      },
    });
  });

  it("rejects invalid nested model fields and non-JSON tool arguments", () => {
    expect(
      parseMessage({
        ...messages[4],
        payload: { models: [{ id: "model-1", name: 123 }] },
      }).ok,
    ).toBe(false);
    expect(
      parseMessage({
        ...messages[4],
        payload: { models: [{ id: "model-1", name: "One", secret: true }] },
      }).ok,
    ).toBe(false);
    expect(
      parseMessage({
        ...messages[8],
        payload: { callId: "call-1", name: "spi_brief", arguments: { fn() {} } },
      }).ok,
    ).toBe(false);
  });
});
