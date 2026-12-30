// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type ViewSnapshot, ViewSnapshotSchema } from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import current from "../../../../fixtures/watch/snapshot-1106.json?raw";
import { sweepSources } from "../components/evidence/words.js";
import { SidebarProvider } from "../components/sidebar/ui-sidebar.js";
import { midSweep } from "../components/sweep/test-helper.js";
import { PINS_STORAGE_KEY } from "../store/pins.js";
import { watchStore } from "../store/watch.js";
import { dropRunning } from "../test-utils/environment.test-helper.js";
import { type ThreadSummary, threadStore } from "../threads/store.js";
import type { Route } from "./navigation.js";
import { SidebarToggle } from "./PanelControls.js";

const nov6 = ViewSnapshotSchema.parse(JSON.parse(current));
let container: HTMLDivElement;
let root: Root;
let previous: ReturnType<typeof watchStore.getState>;

beforeEach(() => {
  previous = watchStore.getState();
  watchStore.setState({ snapshot: null, progress: null });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  watchStore.setState(previous, true);
  threadStore.setState({ threads: null, listed: null });
  localStorage.clear();
  window.dispatchEvent(new StorageEvent("storage", { key: PINS_STORAGE_KEY }));
});

const toggle = () => container.querySelector<HTMLButtonElement>('[aria-label="Toggle sidebar"]');
const dot = () => toggle()?.querySelector(".sidebar-toggle-dot")?.getAttribute("data-tone");
const show = (body: ViewSnapshot) =>
  act(async () => watchStore.setState({ snapshot: { cursor: body.cursor, body } }));

async function mount(presentation: "inline" | "off-canvas", route?: Route) {
  await act(async () =>
    root.render(
      <SidebarProvider presentation={presentation}>
        <SidebarToggle {...(route ? { route } : {})} />
      </SidebarProvider>,
    ),
  );
}

it.each(["inline", "off-canvas"] as const)(
  "dots the %s sidebar's toggle only while the sidebar is out of sight",
  async (presentation) => {
    await show(nov6);
    await mount(presentation);
    expect(dot()).toBe(presentation === "inline" ? undefined : "error");
    await act(async () => toggle()?.click());
    expect(dot()).toBe(presentation === "inline" ? "error" : undefined);
    await act(async () => toggle()?.click());
    expect(dot()).toBe(presentation === "inline" ? undefined : "error");
  },
);

it("dots the hidden sidebar's toggle for Today's Interrupts and the worst sweep tone", async () => {
  await mount("off-canvas");
  expect(dot()).toBeUndefined();
  await show(nov6);
  expect(dot()).toBe("error");
  const calm = structuredClone(nov6);
  calm.briefing.focus = [];
  calm.briefing.rest = [];
  calm.briefing.lines = [];
  for (const { envelope } of sweepSources(calm)) {
    envelope.state = "fresh";
    envelope.completeness = { kind: "complete" };
  }
  await show(calm);
  expect(dot()).toBeUndefined();
  const source = calm.areas[0];
  if (!source) throw new Error("Fixture needs a sweep source");
  source.envelope.state = "stale";
  await show(structuredClone(calm));
  expect(dot()).toBe("warning");
  source.envelope.state = "failed";
  await show(structuredClone(calm));
  expect(dot()).toBe("error");
  source.envelope.state = "stale";
  const interrupted = structuredClone(calm);
  interrupted.briefing.focus = nov6.briefing.focus;
  await show(interrupted);
  expect(dot()).toBe("error");
});

it("draws no dot for unread fields and sweep, but reports a stopped first sweep", async () => {
  await mount("off-canvas");
  const unread = structuredClone(nov6);
  unread.briefing.focus = [];
  unread.briefing.rest = [];
  unread.briefing.lines = [];
  delete unread.briefing.today?.fleet;
  dropRunning(unread);
  for (const { envelope } of sweepSources(unread)) {
    envelope.state = "unread";
    envelope.completeness = { kind: "complete" };
  }
  await show(unread);
  expect(dot()).toBeUndefined();
  await act(async () => watchStore.setState({ snapshot: null, progress: null }));
  expect(dot()).toBeUndefined();
  await act(async () => watchStore.setState({ progress: midSweep({ outcome: "cancelled" }) }));
  expect(dot()).toBe("error");
});

it("dots the hidden toggle for running work and counts it, below what is wrong", async () => {
  const thread = (id: string, ...labels: string[]): ThreadSummary => ({
    id,
    thread: { scope: "legal", title: id },
    status: labels.length ? "Waiting on a job" : "Open",
    sequence: 1,
    updatedAt: Date.now(),
    activeAt: Date.now(),
    settledAt: null,
    unread: false,
    ...(labels.length
      ? {
          jobRunning: true,
          work: labels.map((label) => ({ jobId: label, kind: "command" as const, label })),
        }
      : {}),
  });
  const button = () => container.querySelector('[aria-controls="app-sidebar"]');
  const mark = () => button()?.querySelector(".sidebar-toggle-dot")?.getAttribute("data-tone");
  threadStore.setState({ threads: [thread("t1", "spi test legal"), thread("t2")] });
  await mount("off-canvas");
  expect(button()?.getAttribute("aria-label")).toBe("Show sidebar · 1 job running");
  expect(mark()).toBe("work");
  await act(async () =>
    threadStore.setState({
      threads: [thread("t1", "spi test legal", "PR #132"), thread("t2", "spi test storage")],
    }),
  );
  expect(button()?.getAttribute("aria-label")).toBe("Show sidebar · 3 jobs running");
  await show(nov6);
  expect(mark()).toBe("error");
  await act(async () => threadStore.setState({ threads: [thread("t1")] }));
  expect(button()?.getAttribute("aria-label")).toBe("Toggle sidebar");
});

type Prepare = (body: ViewSnapshot) => void;
type Case = {
  body?: Prepare;
  pins?: string[];
  thread?: Partial<ThreadSummary> & { scope?: string };
  route?: Route;
};
const linesIn =
  (...sections: string[]): Prepare =>
  (body) => {
    body.briefing.lines = structuredClone(
      nov6.briefing.lines?.filter(({ section }) => sections.includes(section)),
    );
  };
const partition =
  (blocked: number): Prepare =>
  (body) => {
    const view = body.services?.find(({ service }) => service === "partition")?.view;
    if (!view) throw new Error("Fixture needs partition's view");
    view.chips = { blocked: { n: blocked, atLeast: false }, todo: { n: 0, atLeast: false } };
  };

it.each<[string, Case, "error" | "warning" | undefined]>([
  ["no count to do on Today", { body: linesIn("waiting") }, undefined],
  ["no blocked count on Today", { body: linesIn("blocked", "waiting") }, undefined],
  [
    "an Interrupt on Today",
    {
      body: (body) => {
        body.briefing.focus = nov6.briefing.focus.filter(
          ({ attention }) => attention === "interrupt",
        );
      },
    },
    "error",
  ],
  [
    "what is to do on Upstream",
    {
      body: (body) => {
        const chips = body.upstreamPlace?.stages.queued.chips;
        if (chips) chips.todo = { n: 1, atLeast: false };
      },
    },
    "warning",
  ],
  ["a pinned service's blocked count", { body: partition(1), pins: ["partition"] }, "error"],
  [
    "the blocked count of a service a thread holds",
    { body: partition(1), thread: { scope: "partition" } },
    "error",
  ],
  [
    "the blocked count of the open service",
    { body: partition(1), route: { kind: "service", id: "partition" } },
    "error",
  ],
  ["no service without a row", { body: partition(1) }, undefined],
  [
    "a pinned service that was only not read",
    { body: partition(0), pins: ["partition"] },
    "warning",
  ],
  ["a thread waiting for approval", { thread: { status: "Waiting on you" } }, "warning"],
  ["a thread that failed", { thread: { lastOutcome: "failed" } }, "error"],
  ["no settled thread", { thread: { status: "Settled", lastOutcome: "failed" } }, undefined],
  [
    "no maintenance on Environment",
    {
      body: (body) => {
        const fleet = body.briefing.today?.fleet;
        if (fleet) fleet.environment = { state: "maintenance" };
      },
    },
    undefined,
  ],
  [
    "no forks to dispatch on Template",
    {
      body: (body) => {
        const door = body.briefing.today?.fleet?.doors.find(({ id }) => id === "template");
        if (door) door.owed = { dispatch: 7, review: 0 };
      },
    },
    undefined,
  ],
])("dots the hidden sidebar's toggle for %s", async (_, { body, pins, thread, route }, tone) => {
  const calm = structuredClone(nov6);
  Object.assign(calm.briefing, { focus: [], rest: [], lines: [] });
  for (const { envelope } of sweepSources(calm)) {
    envelope.state = "fresh";
    envelope.completeness = { kind: "complete" };
  }
  body?.(calm);
  localStorage.setItem(PINS_STORAGE_KEY, JSON.stringify(pins ?? []));
  if (thread) {
    const { scope = "program", ...summary } = thread;
    const held: ThreadSummary = {
      id: "t1",
      thread: { scope, title: "t1" },
      status: "Open",
      sequence: 1,
      updatedAt: 1,
      activeAt: 1,
      settledAt: null,
      unread: false,
      ...summary,
    };
    threadStore.setState({ threads: [held], listed: [held] });
  }
  await show(calm);
  await mount("off-canvas", route);
  expect(dot()).toBe(tone);
});
