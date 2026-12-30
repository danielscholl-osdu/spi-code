// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type CheckGroup,
  type CheckRead,
  type Message,
  PROTOCOL_VERSION,
  type RequestChecks,
} from "@spi-code/contracts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hostMessage, installSpi } from "../test-utils/harness.js";
import {
  CHECKS_POLL_MS,
  createRequestChecksStore,
  requestChecksStore,
  useRequestChecks,
} from "./request-checks.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const request = { forge: "github", repository: "Azure/osdu-spi-legal", number: 132 } as const;
const checks = (head: string, at: number, ...groups: CheckGroup[]): CheckRead => ({
  state: "read",
  at,
  head,
  settled: !groups.includes("running"),
  rows: groups.map((group, id) => ({ name: `check ${id}`, group, link: null })),
});
const unread = (at: number, head?: string): CheckRead => ({
  state: "not_read",
  at,
  ...(head ? { head } : {}),
  reason: "GitHub said: rate limited",
});

function host() {
  const posted: Message[] = [];
  const store = createRequestChecksStore((message) => posted.push(message));
  const send = (message: object) =>
    store.getState().receive(hostMessage({ version: PROTOCOL_VERSION, ...message }));
  const reply = (type: string, payload: object, id = posted.at(-1)?.id) =>
    send({ id, kind: "response", type, payload });
  const answer = (read: CheckRead | null, asked: RequestChecks["request"] = request) =>
    reply("thread.request.checks.result", { threadId: "t1", request: asked, read });
  const { open, close } = store.getState();
  return {
    posted,
    reply,
    answer,
    send,
    open: () => open("t1"),
    close: () => close("t1"),
    view: () => store.getState().views.t1,
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("reads about once a minute only while a check is unfinished and the thread is open", () => {
  const { posted, open, close, answer } = host();
  open();
  vi.advanceTimersByTime(CHECKS_POLL_MS * 2);
  expect(posted).toHaveLength(1);
  answer(checks(A, 1, "failed", "running"));
  vi.advanceTimersByTime(CHECKS_POLL_MS - 1);
  expect(posted).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(posted).toHaveLength(2);
  answer(checks(A, 2, "failed", "passed"));
  vi.advanceTimersByTime(CHECKS_POLL_MS * 5);
  expect(posted).toHaveLength(2);

  open();
  answer(checks(A, 3, "running", "passed"));
  vi.advanceTimersByTime(CHECKS_POLL_MS);
  expect(posted).toHaveLength(4);
  answer(checks(A, 4, "running", "passed"));
  close();
  vi.advanceTimersByTime(CHECKS_POLL_MS * 5);
  expect(posted).toHaveLength(4);
});

it("keeps reading between stages, when every check shown has ended but the head is not settled", () => {
  const { posted, open, answer } = host();
  open();
  answer({ state: "read", at: 1, head: A, settled: false, rows: [] });
  vi.advanceTimersByTime(CHECKS_POLL_MS);
  expect(posted).toHaveLength(2);
});

it("starts no minute reads for a read that lands after the thread closed", () => {
  const { posted, open, close, answer } = host();
  open();
  close();
  answer(checks(A, 1, "running"));
  vi.advanceTimersByTime(CHECKS_POLL_MS * 3);
  expect(posted).toHaveLength(1);
});

it("keeps the last good read with its time when a later read fails, and goes on reading", () => {
  const { posted, open, answer, reply, view } = host();
  const good = checks(A, 1, "running");
  open();
  answer(good, { ...request, state: "open", base: "main" });
  vi.advanceTimersByTime(CHECKS_POLL_MS);
  answer(unread(2));
  const kept = {
    request: { ...request, state: "open", base: "main" },
    head: A,
    headAt: 1,
    read: good,
  };
  expect(view()).toEqual({
    ...kept,
    unread: { at: 2, reason: "GitHub said: rate limited" },
  });
  vi.advanceTimersByTime(CHECKS_POLL_MS);
  expect(posted).toHaveLength(3);
  reply("error", { code: "host_failed", message: "The host failed." });
  expect(view()).toMatchObject({ ...kept, unread: { reason: "The host failed." } });
  vi.advanceTimersByTime(CHECKS_POLL_MS);
  answer(checks(A, 4, "passed"));
  expect(view()).not.toHaveProperty("unread");
});

it("says a first read failed without inventing a request or a count", () => {
  const { open, reply, view } = host();
  open();
  reply("error", { code: "host_failed", message: "The host failed." });
  expect(view()).toEqual({ unread: { at: expect.any(Number), reason: "The host failed." } });
});

it("clears the old head's read for a new head, even one whose checks were not read", () => {
  const { open, answer, view } = host();
  open();
  answer(checks(A, 1, "passed"));
  open();
  answer(unread(2, B));
  expect(view()).toEqual({
    request,
    head: B,
    headAt: 2,
    unread: { at: 2, reason: "GitHub said: rate limited" },
  });
  open();
  answer(checks(B, 3, "running"));
  expect(view()).toEqual({ request, head: B, headAt: 3, read: checks(B, 3, "running") });
});

it("drops an answer for a head a newer one replaced, unless the next read says it again", () => {
  const { posted, open, answer, view } = host();
  open();
  answer(checks(A, 1, "passed"));
  open();
  answer(checks(B, 2, "passed"));
  open();
  answer(checks(A, 3, "passed"));
  expect(view()).toMatchObject({ head: B, read: { at: 2 } });
  vi.advanceTimersByTime(CHECKS_POLL_MS);
  expect(posted).toHaveLength(4);
  answer(checks(A, 4, "passed"));
  expect(view()).toMatchObject({ head: A, read: { at: 4 } });
});

it("never lets a repeat of an older answer replace a newer one", () => {
  const { open, answer, view } = host();
  const next = (...args: Parameters<typeof answer>) => {
    open();
    answer(...args);
  };
  next(checks(A, 10, "passed"));
  next(checks(B, 20, "failed"));
  const newest = view();
  next(checks(A, 10, "passed"));
  next(checks(A, 10, "passed"));
  expect(view()).toEqual(newest);
  next(checks("c".repeat(40), 15, "passed"));
  expect(view()).toEqual(newest);
  next(checks(B, 20, "passed"));
  next(unread(19));
  next(checks(A, 10, "passed"), { ...request, number: 133 });
  expect(view()).toEqual(newest);

  next(checks(A, 30, "passed"));
  next(checks(A, 30, "passed"));
  expect(view()).toEqual(newest);
  next(checks(A, 31, "passed"));
  expect(view()).toMatchObject({ head: A, read: { at: 31 } });
});

it("keeps an older green out after a newer head's checks were not read", () => {
  const { open, answer, view } = host();
  open();
  answer(checks(A, 10, "passed"));
  open();
  answer(unread(20, B));
  for (const _ of [1, 2]) {
    open();
    answer(checks(A, 10, "passed"));
    expect(view()).toEqual({
      request,
      head: B,
      headAt: 20,
      unread: { at: 20, reason: "GitHub said: rate limited" },
    });
  }
});

it.each([
  ["a new head's checks", checks(B, 2, "failed")],
  ["a new head whose checks were not read", unread(2, B)],
  ["the same head's checks", checks(A, 2, "passed")],
])("knows no state or base that %s did not carry", (_name, read) => {
  const { open, answer, view } = host();
  open();
  answer(checks(A, 1, "passed"), { ...request, state: "draft", base: "old-base" });
  open();
  answer(read);
  expect(view()).toMatchObject({ head: read.head });
  expect(view()?.request).toEqual(request);
});

it("starts afresh for another request, and does not poll a GitLab one or none", () => {
  const { posted, open, answer, view } = host();
  open();
  answer(checks(A, 1, "running"));
  open();
  answer(unread(2), { ...request, number: 133 });
  expect(view()).toMatchObject({ request: { number: 133 }, unread: { at: 2 } });
  expect(view()).not.toHaveProperty("read");
  open();
  const gitlab = { forge: "gitlab", repository: "osdu/legal", number: 87 } as const;
  answer(null, gitlab);
  expect(view()).toEqual({ request: gitlab });
  open();
  answer(null, null);
  expect(view()).toEqual({ request: null });
  vi.advanceTimersByTime(CHECKS_POLL_MS * 3);
  expect(posted).toHaveLength(4);
});

it("has one read in flight, and reads once more for what was asked meanwhile", () => {
  const { posted, open, answer } = host();
  open();
  open();
  open();
  expect(posted).toHaveLength(1);
  answer(checks(A, 1, "passed"));
  expect(posted).toHaveLength(2);
  answer(checks(A, 2, "passed"));
  expect(posted).toHaveLength(2);
});

it("reads open threads again from a restarted host, and ignores the old host's answer", () => {
  const { posted, open, reply, answer, send, view } = host();
  open();
  const lost = posted.at(-1)?.id;
  send({ id: "h", kind: "event", type: "host.hello", payload: { pid: 2 } });
  expect(posted).toHaveLength(2);
  reply(
    "thread.request.checks.result",
    { threadId: "t1", request, read: checks(B, 1, "passed") },
    lost,
  );
  expect(view()).toBeUndefined();
  answer(checks(A, 2, "passed"));
  open();
  reply("error", { code: "host_unavailable", message: "The host is not connected." });
  expect(view()).toMatchObject({
    read: { at: 2 },
    unread: { reason: "The host is not connected." },
  });
});

function Probe({ ends }: { ends: number }) {
  useRequestChecks("probe", ends);
  return null;
}

it("reads when its thread opens, when a turn or a wait ends and on focus, not after it closes", () => {
  const { spi, restore } = installSpi();
  const container = document.createElement("div");
  const root = createRoot(container);
  const reads = () =>
    spi.postMessage.mock.calls.filter(
      ([message]) => (message as Message).type === "thread.request.checks",
    ).length;
  const answered = () =>
    act(() => {
      const [message] = spi.postMessage.mock.lastCall ?? [];
      requestChecksStore.getState().receive(
        hostMessage({
          version: PROTOCOL_VERSION,
          id: (message as Message).id,
          kind: "response",
          type: "thread.request.checks.result",
          payload: { threadId: "probe", request: null, read: null },
        }),
      );
    });
  try {
    act(() => root.render(createElement(Probe, { ends: 0 })));
    expect(reads()).toBe(1);
    answered();
    act(() => root.render(createElement(Probe, { ends: 1 })));
    expect(reads()).toBe(2);
    answered();
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(reads()).toBe(3);
    answered();
  } finally {
    act(() => root.unmount());
    restore();
  }
  window.dispatchEvent(new Event("focus"));
  expect(reads()).toBe(3);
});
