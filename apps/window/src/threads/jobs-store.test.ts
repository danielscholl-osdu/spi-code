// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type JobSummary, type Message, PROTOCOL_VERSION } from "@spi-code/contracts";
import { expect, it } from "vitest";
import { hostMessage } from "../test-utils/harness.js";
import { createJobsStore, jobKey, logKey, POLL_MS } from "./jobs-store.js";

const running: JobSummary = {
  threadId: "t1",
  jobId: "j1",
  argv: ["reconcile"],
  startedAt: 0,
  elapsedMs: 1000,
  state: "running",
};
const stopped: JobSummary = {
  ...running,
  state: "ended",
  endedAt: 3000,
  outcome: "cancelled",
  exitCode: null,
  reason: "The spi job was stopped.",
};

function host() {
  const posted: Message[] = [];
  const timers: { run(): void; ms: number }[] = [];
  const store = createJobsStore((message) => posted.push(message), {
    setTimeout: ((run: () => void, ms: number) => timers.push({ run, ms })) as never,
    clearTimeout: (() => {}) as never,
  });
  const reply = (type: string, payload: unknown, request = posted.at(-1)) =>
    store.getState().receive(
      hostMessage({
        version: PROTOCOL_VERSION,
        id: request?.id,
        kind: "response",
        type,
        payload,
      }),
    );
  const list = (jobs: JobSummary[], request?: Message) =>
    reply("thread.jobs.result", { threadId: "t1", jobs }, request);
  return { store, posted, timers, reply, list };
}

it("reads again every two seconds while a job runs, and stops once none does", () => {
  const { store, posted, timers, list } = host();
  store.getState().read("t1");
  list([running]);
  expect(timers.map(({ ms }) => ms)).toEqual([POLL_MS]);
  timers[0]?.run();
  list([stopped]);
  expect(posted.map(({ type }) => type)).toEqual(["thread.jobs", "thread.jobs"]);
  expect(timers).toHaveLength(1);
  expect(store.getState().lists.t1).toEqual([stopped]);
});

it("sends Stop once, and says Stopping until a list read after the host answered", () => {
  const { store, posted, timers, reply, list } = host();
  const key = jobKey("t1", "j1");
  store.getState().read("t1");
  list([running]);
  store.getState().stop("t1", "j1");
  store.getState().stop("t1", "j1");
  expect(posted.filter(({ type }) => type === "thread.job.stop")).toHaveLength(1);
  const stop = posted.at(-1);
  timers[0]?.run();
  const before = posted.at(-1);
  reply("thread.job.stopped", { threadId: "t1", jobId: "j1", stopped: true }, stop);
  list([running], before);
  expect(store.getState().stopping[key]).toBe(true);
  const after = posted.at(-1);
  expect(after).not.toBe(before);
  list([stopped], after);
  expect(store.getState().stopping[key]).toBeUndefined();
  expect(store.getState().lists.t1).toEqual([stopped]);
});

it("reads a log a page at a time from where the last page ended", () => {
  const { store, posted, reply } = host();
  const page = (text: string, nextOffset: number, eof: boolean) =>
    reply("thread.job.log.result", {
      threadId: "t1",
      jobId: "j1",
      stream: "stdout",
      text,
      nextOffset,
      eof,
    });
  store.getState().readLog("t1", "j1", "stdout");
  page("one\n", 4, false);
  store.getState().readLog("t1", "j1", "stdout");
  expect(posted.at(-1)?.payload).toMatchObject({ offset: 4 });
  page("two\n", 8, true);
  expect(store.getState().logs[logKey("t1", "j1", "stdout")]).toEqual({
    text: "one\ntwo\n",
    nextOffset: 8,
    eof: true,
    reading: false,
  });
});

it("claims nothing runs once the host has gone away, and reads again when it is back", () => {
  const { store, posted, list } = host();
  store.getState().read("t1");
  list([running]);
  store.getState().stop("t1", "j1");
  store.getState().receive(
    hostMessage({
      version: PROTOCOL_VERSION,
      id: "gone",
      kind: "response",
      type: "error",
      payload: { code: "host_unavailable", message: "The host stopped." },
    }),
  );
  expect(store.getState().lists).toEqual({});
  expect(store.getState().stopping).toEqual({});
  store.getState().read("t1");
  list([running]);
  store.getState().receive(
    hostMessage({
      version: PROTOCOL_VERSION,
      id: "h",
      kind: "event",
      type: "host.hello",
      payload: { pid: 2 },
    }),
  );
  expect(posted.at(-1)?.type).toBe("thread.jobs");
  expect(store.getState().lists).toEqual({});
});

it("goes back to Running when the host answered a Stop and still lists the job running", () => {
  const { store, reply, list } = host();
  store.getState().read("t1");
  list([running]);
  store.getState().stop("t1", "j1");
  reply("thread.job.stopped", { threadId: "t1", jobId: "j1", stopped: false });
  list([running]);
  expect(store.getState().stopping).toEqual({});
});

it("reads again when the list read after a Stop fails, so the row does not stay on Stopping", () => {
  const { store, posted, timers, reply, list } = host();
  const key = jobKey("t1", "j1");
  store.getState().read("t1");
  list([running]);
  store.getState().stop("t1", "j1");
  reply("thread.job.stopped", { threadId: "t1", jobId: "j1", stopped: true });
  const polls = timers.length;
  reply("error", { code: "host_failed", message: "The ledger could not be read." });
  expect(store.getState().stopping[key]).toBe(true);
  expect(timers).toHaveLength(polls + 1);
  timers.at(-1)?.run();
  expect(posted.at(-1)?.type).toBe("thread.jobs");
  list([stopped]);
  expect(store.getState().stopping[key]).toBeUndefined();
  expect(store.getState().lists.t1).toEqual([stopped]);
});

it("tries a failed read again while the thread is followed, one timer at a time, and not once it is not", () => {
  const posted: Message[] = [];
  const timers = new Map<number, () => void>();
  let next = 0;
  const store = createJobsStore((message) => posted.push(message), {
    setTimeout: ((run: () => void) => {
      timers.set(++next, run);
      return next;
    }) as never,
    clearTimeout: ((id: number) => timers.delete(id)) as never,
  });
  const fail = () =>
    store.getState().receive(
      hostMessage({
        version: PROTOCOL_VERSION,
        id: posted.at(-1)?.id,
        kind: "response",
        type: "error",
        payload: { code: "host_failed", message: "The ledger could not be read." },
      }),
    );
  store.getState().read("t1");
  fail();
  expect(timers.size).toBe(0);
  store.getState().follow("t1", true);
  store.getState().read("t1");
  fail();
  expect(timers.size).toBe(1);
  store.getState().read("t1");
  expect(timers.size).toBe(0);
  fail();
  expect(timers.size).toBe(1);
  [...timers.values()][0]?.();
  expect(posted.filter(({ type }) => type === "thread.jobs")).toHaveLength(4);
  fail();
  expect(timers.size).toBe(1);
  store.getState().follow("t1", false);
  expect(timers.size).toBe(0);
});
