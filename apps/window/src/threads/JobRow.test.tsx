// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type JobSummary, type Message, PROTOCOL_VERSION } from "@spi-code/contracts";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { hostMessage, installSpi } from "../test-utils/harness.js";
import { JobRow } from "./JobRow.js";
import { jobsStore } from "./jobs-store.js";
import { PlanDock } from "./PlanDock.js";
import type { JobEntry } from "./types.js";

let root: Root;
let host: HTMLDivElement;
let installed: ReturnType<typeof installSpi>;

beforeEach(() => {
  installed = installSpi();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  act(() =>
    jobsStore.getState().receive(
      hostMessage({
        version: PROTOCOL_VERSION,
        id: "gone",
        kind: "response",
        type: "error",
        payload: { code: "host_unavailable", message: "Gone." },
      }),
    ),
  );
  installed.restore();
});

const posted = () => installed.spi.postMessage.mock.calls.map(([message]) => message as Message);
const reply = (type: string, payload: unknown, request = posted().at(-1)) =>
  act(() =>
    jobsStore.getState().receive(
      hostMessage({
        version: PROTOCOL_VERSION,
        id: request?.id,
        kind: "response",
        type,
        payload,
      }),
    ),
  );
const button = (name: string) => {
  const found = [...host.querySelectorAll("button")].find((b) => b.textContent === name);
  if (!found) throw new Error(`no button ${name}`);
  return found;
};

const row: JobEntry = {
  kind: "job",
  id: "call-1",
  turnId: "u1",
  threadId: "t1",
  jobId: "j1",
  argv: ["reconcile", "--all"],
};
const running: JobSummary = {
  threadId: "t1",
  jobId: "j1",
  argv: ["reconcile", "--all"],
  startedAt: Date.now() - 65_000,
  elapsedMs: 65_000,
  state: "running",
};

function Harness({ entry }: { entry: JobEntry }) {
  const [open, setOpen] = useState(false);
  return <JobRow row={entry} open={open} toggle={() => setOpen(!open)} />;
}

it("claims no state before the host lists the job, then runs with Stop, Stopping and Stopped", () => {
  act(() => root.render(<Harness entry={row} />));
  expect(host.querySelector(".job-command")?.textContent).toBe("spi reconcile --all");
  expect(host.querySelector(".job-state")).toBeNull();
  expect(host.textContent).not.toContain("Stop");
  expect(posted().map(({ type }) => type)).toEqual(["thread.jobs"]);
  reply("thread.jobs.result", { threadId: "t1", jobs: [running] });
  expect(host.querySelector(".job-state")?.textContent).toBe("Running");
  act(() => button("Stop").click());
  const stop = posted().at(-1);
  expect(stop).toMatchObject({ type: "thread.job.stop", payload: { threadId: "t1", jobId: "j1" } });
  expect(host.querySelector(".job-state")?.textContent).toBe("Stopping");
  expect([...host.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Stop");
  reply("thread.job.stopped", { threadId: "t1", jobId: "j1", stopped: true }, stop);
  const ended = { ...running, state: "ended", endedAt: Date.now(), outcome: "cancelled" };
  reply("thread.jobs.result", { threadId: "t1", jobs: [{ ...ended, exitCode: null }] });
  expect(host.querySelector(".job-state")?.textContent).toBe("Stopped");
  expect(host.querySelector(".job-time")?.textContent).toBe("1m 05s");
  expect(posted().filter(({ type }) => type === "thread.job.stop")).toHaveLength(1);
});

it("opens the job's full log in place, both streams, a page at a time", () => {
  act(() => root.render(<Harness entry={row} />));
  reply("thread.jobs.result", { threadId: "t1", jobs: [running] });
  act(() => button("Log").click());
  const [stdout, stderr] = posted().slice(-2);
  expect([stdout?.payload, stderr?.payload]).toMatchObject([
    { stream: "stdout", offset: 0 },
    { stream: "stderr", offset: 0 },
  ]);
  const page = (request: Message | undefined, text: string) =>
    reply(
      "thread.job.log.result",
      {
        threadId: "t1",
        jobId: "j1",
        stream: (request?.payload as { stream?: string } | undefined)?.stream,
        text,
        nextOffset: text.length,
        eof: request === stderr,
      },
      request,
    );
  page(stdout, "Reconciled 3 of 9\n");
  page(stderr, "");
  expect(host.querySelector(".job-log pre")?.textContent).toBe("Reconciled 3 of 9\n");
  expect(host.querySelector("section[aria-label='Errors']")).toBeNull();
  act(() => button("More").click());
  expect(posted().at(-1)?.payload).toMatchObject({ stream: "stdout", offset: 18 });
});

it("reads a running job's end of output again on reopening and once the job ends", () => {
  act(() => root.render(<Harness entry={row} />));
  reply("thread.jobs.result", { threadId: "t1", jobs: [running] });
  const logReads = () => posted().filter(({ type }) => type === "thread.job.log");
  const page = (request: Message | undefined, text: string, nextOffset: number) =>
    reply(
      "thread.job.log.result",
      {
        threadId: "t1",
        jobId: "j1",
        stream: (request?.payload as { stream?: string } | undefined)?.stream,
        text,
        nextOffset,
        eof: true,
      },
      request,
    );
  const answer = (texts: [string, string], offsets: [number, number]) => {
    const [stdout, stderr] = logReads().slice(-2);
    page(stdout, texts[0], offsets[0]);
    page(stderr, texts[1], offsets[1]);
  };
  act(() => button("Log").click());
  answer(["Reconciled 3 of 9\n", ""], [18, 0]);
  act(() => button("Log").click());
  act(() => button("Log").click());
  expect(
    logReads()
      .slice(-2)
      .map(({ payload }) => payload),
  ).toMatchObject([
    { stream: "stdout", offset: 18 },
    { stream: "stderr", offset: 0 },
  ]);
  expect(logReads()).toHaveLength(4);
  answer(["", ""], [18, 0]);
  act(() => jobsStore.getState().read("t1"));
  const ended = { ...running, state: "ended", endedAt: Date.now(), outcome: "failed", exitCode: 1 };
  reply("thread.jobs.result", { threadId: "t1", jobs: [ended] });
  expect(logReads()).toHaveLength(6);
  answer(["Reconciled 9 of 9\n", "partition missing\n"], [36, 18]);
  expect(host.querySelector(".job-log pre")?.textContent).toBe(
    "Reconciled 3 of 9\nReconciled 9 of 9\n",
  );
  expect(host.querySelector("section[aria-label='Errors'] pre")?.textContent).toBe(
    "partition missing\n",
  );
  act(() => button("Log").click());
  act(() => button("Log").click());
  expect(logReads()).toHaveLength(6);
});

it("draws no plan until Copilot sets one, and each step's state by mark and name", () => {
  act(() => root.render(<PlanDock events={[]} />));
  expect(host.innerHTML).toBe("");
  const steps = [
    { step: "Read the stack", state: "done" },
    { step: "Run spi reconcile", state: "doing" },
    { step: "Check the pods", state: "todo" },
    { step: "Reset the environment", state: "stopped" },
  ];
  const call = { threadId: "t1", turnId: "u1", callId: "p1" };
  act(() =>
    root.render(
      <PlanDock
        events={[
          {
            ...call,
            sequence: 1,
            at: 1,
            type: "tool.started",
            name: "update_plan",
            kind: "tool",
            arguments: { steps },
          },
          {
            ...call,
            sequence: 2,
            at: 2,
            type: "tool.finished",
            outcome: "completed",
            result: JSON.stringify({ steps }),
            resultBytes: 1,
            durationMs: 1,
          },
        ]}
      />,
    ),
  );
  expect(host.querySelector(".plan-head")?.textContent).toBe("Plan1 of 4 done");
  expect(
    [...host.querySelectorAll(".plan-step")].map((step) => [
      step.querySelector("[role=img]")?.getAttribute("aria-label"),
      step.textContent,
    ]),
  ).toEqual([
    ["Done", "Read the stack"],
    ["Doing", "Run spi reconcile"],
    ["To do", "Check the pods"],
    ["Stopped", "Reset the environment"],
  ]);
});
