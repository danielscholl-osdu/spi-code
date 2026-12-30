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
  const timers = new Map<number, { run(): void; ms: number }>();
  let next = 0;
  const store = createJobsStore((message) => posted.push(message), {
    setTimeout: ((run: () => void, ms: number) => {
      timers.set(++next, { run, ms });
      return next;
    }) as never,
    clearTimeout: ((id: number) => timers.delete(id)) as never,
  });
  const tick = () => {
    const due = [...timers.values()];
    timers.clear();
    for (const { run } of due) run();
  };
  const reads = () => posted.filter(({ type }) => type === "thread.jobs").length;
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
  const fail = () =>
    reply("error", { code: "host_failed", message: "The ledger could not be read." });
  return { store, posted, timers, tick, reads, reply, list, fail };
}

it("reads a followed thread at once and every two seconds, one read at a time, whatever the last read returned", () => {
  const { store, timers, tick, reads, list, fail } = host();
  store.getState().read("t1");
  fail();
  expect(timers.size).toBe(0);
  store.getState().follow("t1", true);
  expect(reads()).toBe(2);
  expect([...timers.values()].map(({ ms }) => ms)).toEqual([POLL_MS]);
  tick();
  expect(reads()).toBe(2);
  fail();
  expect(timers.size).toBe(1);
  tick();
  expect(reads()).toBe(3);
  list([]);
  tick();
  expect(reads()).toBe(4);
  list([running]);
  store.getState().follow("t1", true);
  expect(reads()).toBe(4);
  expect(timers.size).toBe(1);
  store.getState().follow("t1", false);
  expect(timers.size).toBe(0);
  store.getState().read("t1");
  fail();
  expect(timers.size).toBe(0);
});

it("keeps reading while a Stop is pending after following stops, until the page closes", () => {
  const { store, timers, tick, reads, list } = host();
  store.getState().follow("t1", true);
  list([running]);
  store.getState().stop("t1", "j1");
  store.getState().follow("t1", false);
  expect(timers.size).toBe(1);
  tick();
  expect(reads()).toBe(2);
  store.getState().leave("t1");
  expect(timers.size).toBe(0);
});

it("sends Stop once, and says Stopping until a list read after the host answered", () => {
  const { store, posted, tick, reply, list } = host();
  const key = jobKey("t1", "j1");
  store.getState().read("t1");
  list([running]);
  store.getState().stop("t1", "j1");
  store.getState().stop("t1", "j1");
  expect(posted.filter(({ type }) => type === "thread.job.stop")).toHaveLength(1);
  const stop = posted.at(-1);
  tick();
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

it("reads a log again from its start when the host's end of it moves back", () => {
  const { store, posted, reply } = host();
  const page = (text: string, nextOffset: number, eof: boolean, available?: boolean) =>
    reply("thread.job.log.result", {
      ...{ threadId: "t1", jobId: "j1", stream: "stdout" },
      ...{ text, nextOffset, eof, available },
    });
  const log = () => store.getState().logs[logKey("t1", "j1", "stdout")];
  const read = () => store.getState().readLog("t1", "j1", "stdout", true);
  const asked = () => posted.at(-1)?.payload;
  read();
  page("x".repeat(65_536), 65_536, false);
  read();
  expect(asked()).toMatchObject({ offset: 65_536 });
  // Of 66,005 bytes the host now holds the last 16,409.
  page("", 16_409, true);
  expect(asked()).toMatchObject({ offset: 0 });
  expect(log()).toMatchObject({ text: "", reading: true });
  page("y".repeat(16_409), 16_409, true);
  expect(log()).toEqual({
    text: "y".repeat(16_409),
    nextOffset: 16_409,
    eof: true,
    final: true,
    reading: false,
  });
});

it("keeps no page of a log the host has dropped", () => {
  const { store, reply } = host();
  const page = (more: object) =>
    reply("thread.job.log.result", {
      ...{ threadId: "t1", jobId: "j1", stream: "stdout", text: "", nextOffset: 65_536 },
      ...more,
    });
  store.getState().readLog("t1", "j1", "stdout", true);
  page({ text: "x".repeat(65_536), eof: false });
  store.getState().readLog("t1", "j1", "stdout", true);
  page({ eof: true, available: false });
  expect(store.getState().logs[logKey("t1", "j1", "stdout")]).toMatchObject({
    text: "",
    gone: true,
    final: true,
  });
});

it("claims nothing runs once the host has gone away, and reads again when it is back", () => {
  const { store, posted, list, reads } = host();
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
  expect(store.getState().known).toEqual({ t1: [running] });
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
  expect(reads()).toBe(3);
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

it("keeps Stopping on a queued job, which has not ended", () => {
  const { store, list } = host();
  store.getState().read("t1");
  list([{ ...running, state: "queued" }]);
  store.getState().stop("t1", "j1");
  store.getState().read("t1");
  list([{ ...running, state: "queued" }]);
  expect(store.getState().stopping[jobKey("t1", "j1")]).toBe(true);
});

it("reads again when the list read after a Stop fails, so the row does not stay on Stopping", () => {
  const { store, posted, timers, tick, reply, list, fail } = host();
  const key = jobKey("t1", "j1");
  store.getState().read("t1");
  list([running]);
  store.getState().stop("t1", "j1");
  reply("thread.job.stopped", { threadId: "t1", jobId: "j1", stopped: true });
  fail();
  expect(store.getState().stopping[key]).toBe(true);
  expect(timers.size).toBe(1);
  tick();
  expect(posted.at(-1)?.type).toBe("thread.jobs");
  list([stopped]);
  expect(store.getState().stopping[key]).toBeUndefined();
  expect(store.getState().lists.t1).toEqual([stopped]);
  tick();
  expect(timers.size).toBe(0);
});
