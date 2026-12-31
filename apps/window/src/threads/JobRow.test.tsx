// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type JobSummary, type Message, PROTOCOL_VERSION } from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hostMessage, installSpi } from "../test-utils/harness.js";
import { JobRow } from "./JobRow.js";
import { startedJob } from "./jobs.js";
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
const replyLog = (page: { text: string; available?: boolean }) =>
  reply("thread.job.log.result", {
    threadId: "t1",
    jobId: "j1",
    stream: "stdout",
    nextOffset: page.text.length,
    eof: true,
    ...page,
  });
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

const onJobCard = vi.fn();
const onJobTab = vi.fn();
const draw = (entry: JobEntry, working = false) =>
  act(() =>
    root.render(<JobRow row={entry} working={working} actions={{ onJobCard, onJobTab }} />),
  );
const list = (jobs: unknown[]) => {
  act(() => jobsStore.getState().read("t1"));
  reply("thread.jobs.result", { threadId: "t1", jobs });
};
const words = () => host.querySelector(".job-words")?.textContent;
const ended = {
  ...running,
  state: "ended",
  endedAt: running.startedAt + 65_000,
  outcome: "cancelled",
  exitCode: null,
  ending: "stopped",
  delivery: "reported",
};

it("claims no state before the host lists the job, then opens the card while it runs", () => {
  draw(row);
  expect(words()).toBe("spi reconcile --all");
  expect(host.querySelector("button")).toBeNull();
  expect(posted().map(({ type }) => type)).toEqual(["thread.jobs"]);
  reply("thread.jobs.result", { threadId: "t1", jobs: [running] });
  expect(words()).toMatch(/^Running spi reconcile --all · .+ · 1m 05s$/u);
  const line = host.querySelector("button");
  expect(line?.getAttribute("aria-label")).toBe("spi reconcile --all running · 1m 05s · show card");
  act(() => line?.click());
  expect(onJobCard).toHaveBeenCalledOnce();
  act(() => jobsStore.getState().stop("t1", "j1"));
  expect(words()).toMatch(/^Stopping spi reconcile --all · /u);
  reply("thread.job.stopped", { threadId: "t1", jobId: "j1", stopped: true });
  reply("thread.jobs.result", { threadId: "t1", jobs: [ended] });
  expect(words()).toMatch(/^Ran spi reconcile --all · .+ · stopped after 1m 05s$/u);
  // The host has not said that it holds the log.
  expect(host.querySelector("button")).toBeNull();
  replyLog({ text: "done\n" });
  act(() => button("Log").click());
  expect(onJobTab).toHaveBeenCalledWith("log:j1");
});

it("says which work it last saw once the host is away, with no time and nothing to press", () => {
  draw(row);
  list([running]);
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
  expect(words()).toMatch(/^spi reconcile --all · .+ · state unknown · reconnecting$/u);
  expect(host.querySelector("button")).toBeNull();
});

it("says a command's log was not kept, with nothing to open", () => {
  draw(row);
  list([{ ...ended, outcome: "succeeded", exitCode: 0, ending: "exited" }]);
  replyLog({ text: "", available: false });
  expect(host.querySelector(".job-gone")?.textContent).toBe("Output not kept");
  expect(host.querySelector("button")).toBeNull();
  const asked = () => posted().filter(({ type }) => type === "thread.job.log");
  draw(row, true);
  expect(asked()).toHaveLength(1);
});

it.each(["printf '%s' 'a  b'", "cat <<'EOF'\n  two  spaces\n\n\ttab\nEOF\n"])(
  "shows %j as it was written, before and after the host lists it",
  (command) => {
    const started = startedJob({ command }, { jobId: command, state: "running" });
    draw({ ...row, argv: [], ...started });
    expect(words()).toBe(command);
    list([{ ...running, jobId: command, argv: [command], label: command }]);
    expect(host.querySelector(".job-code")?.textContent).toBe(command);
  },
);

it("stops offering a log the host has since dropped", () => {
  const ran = { ...ended, outcome: "succeeded", exitCode: 0, ending: "exited" } as const;
  draw(row);
  list([{ ...ran, lastLine: "done" }]);
  replyLog({ text: "done\n" });
  expect(button("Log")).toBeTruthy();
  list([ran]);
  replyLog({ text: "", available: false });
  expect(host.querySelector(".job-gone")?.textContent).toBe("Output not kept");
  expect(host.querySelector("button")).toBeNull();
});

it("says when Copilot reads an ending no turn was given, and stops once a turn runs", () => {
  draw(row);
  list([{ ...ended, endedAt: Date.now() - 60_000, delivery: "held" }]);
  expect(host.querySelector(".job-note")?.textContent).toBe(
    "Copilot reads this when you next send",
  );
  draw(row, true);
  expect(host.querySelector(".job-note")).toBeNull();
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
