// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { CheckRead, JobSummary, RequestChecks } from "@spi-code/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Shell } from "../app/Shell.js";
import { watchStore } from "../store/watch.js";
import { installSpi } from "../test-utils/harness.js";
import { jobsStore } from "./jobs-store.js";
import { foldRead } from "./request-line.js";
import { type ThreadSummary, threadStore } from "./store.js";
import { surfaceStore } from "./surface-store.js";

const HEAD = "a".repeat(40);
const base = { threadId: "t1", startedAt: 1000, elapsedMs: 0 };
const command: JobSummary = { ...base, jobId: "c1", argv: ["test", "legal"], state: "running" };
const wait: JobSummary = {
  ...base,
  jobId: "w1",
  argv: [],
  kind: "wait",
  wait: { forge: "github", repository: "Azure/osdu-spi-legal", number: 132, head: HEAD },
  state: "running",
};
const summary: ThreadSummary = {
  id: "t1",
  thread: { scope: "legal", title: "Run the legal tests" },
  status: "Waiting on a job",
  sequence: 1,
  updatedAt: 1,
  activeAt: 1,
  settledAt: null,
  unread: false,
  jobRunning: true,
};

const watched = watchStore.getState();
const threads = threadStore.getState();
const surfaces = surfaceStore.getState();
const jobs = jobsStore.getState();
let container: HTMLElement;
let unmount: () => Promise<void>;
let posted: () => string[];
const seen = new Map<Element, (on: boolean) => void>();

beforeEach(async () => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly tell: (seen: { isIntersecting: boolean }[]) => void) {}
      observe(element: Element) {
        seen.set(element, (isIntersecting) => this.tell([{ isIntersecting }]));
      }
      disconnect() {}
    },
  );
  window.location.hash = "#thread/t1";
  threadStore.setState({ threads: [summary] });
  surfaceStore.getState().setCard("t1", false);
  const harness = installSpi();
  posted = () => harness.spi.postMessage.mock.calls.map(([message]) => String(message.type));
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Shell />));
  unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
    harness.restore();
  };
});

afterEach(async () => {
  await unmount();
  seen.clear();
  vi.unstubAllGlobals();
  watchStore.setState(watched, true);
  threadStore.setState(threads, true);
  surfaceStore.setState(surfaces, true);
  jobsStore.setState(jobs, true);
  window.location.hash = "";
});

const list = (...listed: JobSummary[]) =>
  act(async () => jobsStore.setState({ lists: { t1: listed }, known: { t1: listed } }));
const chip = () => container.querySelector<HTMLElement>(".job-chip");
const block = () => container.querySelector<HTMLElement>(".now-block");
const lineIn = (on: boolean) =>
  act(async () => {
    for (const [element, tell] of seen) if (element.isConnected) tell(on);
  });

it("shows one chip for the running jobs that nothing on screen shows", async () => {
  await list(command, wait);
  expect(chip()?.textContent).toContain("2 running · spi test legal, PR #132's checks");
  expect(container.querySelectorAll(".job-chip")).toHaveLength(1);

  await act(async () => surfaceStore.getState().show("t1", "log:c1"));
  expect(chip()?.textContent).toContain("Waiting on PR #132's checks");
  await act(async () => surfaceStore.getState().show("t1", "log:older"));
  expect(chip()?.textContent).toContain("2 running");

  await lineIn(true);
  expect(chip()).toBeNull();
  await lineIn(false);
  expect(chip()).not.toBeNull();

  await act(async () => surfaceStore.getState().setCard("t1", true));
  expect(chip()).toBeNull();
  expect(block()).not.toBeNull();
});

it("opens the card on the now block from the chip, and gives focus back when it closes", async () => {
  await list(command);
  chip()?.focus();
  await act(async () => chip()?.click());
  expect(block()).not.toBeNull();
  expect(document.activeElement).toBe(block());
  const toggle = container.querySelector<HTMLElement>('[aria-controls="thread-card"]');
  await act(async () => toggle?.click());
  expect(block()).toBeNull();
  expect(posted()).not.toContain("thread.job.stop");
});

it("names what runs on the card's button and on the hidden sidebar's", async () => {
  await list(command);
  const button = container.querySelector('[aria-controls="thread-card"]');
  expect(button?.getAttribute("aria-label")).toBe("Show thread card · spi test legal running");
  await list({ ...command, state: "queued" });
  expect(button?.getAttribute("aria-label")).toBe("Show thread card");
});

it("keeps the card while the host is away, naming the work with no state, time or control", async () => {
  await act(async () => surfaceStore.getState().setCard("t1", true));
  await list(command);
  expect(block()?.querySelector("button")).not.toBeNull();
  await act(async () => {
    threadStore.setState({ threads: null });
    jobsStore.setState({ lists: {} });
  });
  expect(block()?.textContent).toBe("spi test legalState unknown · reconnecting");
  expect(block()?.querySelector("button")).toBeNull();
  await act(async () => threadStore.setState({ threads: [] }));
  expect(block()).toBeNull();
});

it("keeps the last good read when a later one fails, and drops nothing it did not replace", () => {
  const request = { forge: "github", repository: "Azure/osdu-spi-legal", number: 132 } as const;
  const good: CheckRead = { state: "read", at: 1, head: HEAD, settled: true, rows: [] };
  const bad: CheckRead = { state: "not_read", at: 2, reason: "rate limited" };
  const checks = (read: CheckRead | null): RequestChecks => ({ threadId: "t1", request, read });
  const first = foldRead(undefined, checks(good));
  expect(first).toEqual({ request, last: good, latest: good });
  const second = foldRead(first, checks(bad));
  expect(second).toEqual({ request, last: good, latest: bad });
  expect(foldRead(second, checks(null))).toEqual(second);
  expect(foldRead(undefined, checks(bad))).toEqual({ request, last: undefined, latest: bad });
});
