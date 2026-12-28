// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type Message,
  type PhaseReadResult,
  type PhaseStartCard,
  type PhaseWords,
  PROTOCOL_VERSION,
  type ThreadWireEvent,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { Shell } from "../app/Shell.js";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, installSpi } from "../test-utils/harness.js";
import { dayClock } from "../time.js";
import { orderLine } from "./PhaseCards.js";
import {
  type NewerCard,
  type PhaseState,
  phaseActions,
  type RaisedPhaseCard,
  type StopCard,
} from "./phases.js";
import { createThreadStore, type ThreadSummary, threadStore } from "./store.js";

type Request = Extract<Message, { kind: "request" }>;
type Phase = PhaseReadResult["phase"];

const sha = (c: string) => c.repeat(40);
const commit = { sha: sha("3"), at: "2026-12-20T09:00:00.000Z", label: "3fa9c21" };
const newer = { sha: sha("8"), at: "2026-12-21T09:00:00.000Z", label: "8be41d0" };
const forks = ["partition", "storage", "indexer", "search"];
const deliver: PhaseStartCard = {
  id: "p1",
  threadId: "t1",
  commit,
  kind: "deliver",
  leftOut: [{ repo: "o/unit", service: "unit", reason: "current" }],
  targets: forks.map((service) => ({ repo: `o/${service}`, service })),
};
const merge: PhaseStartCard = {
  id: "p2",
  threadId: "t1",
  commit,
  kind: "merge",
  leftOut: [{ repo: "o/legal", service: "legal", reason: "needs review" }],
  targets: [
    { repo: "o/partition", service: "partition", number: 274, headSha: sha("a") },
    { repo: "o/storage", service: "storage", number: 118, headSha: sha("b") },
  ],
  confirmation: "merge 2",
};
const sync = { at: "2026-12-23T02:00:00.000Z", quietFrom: "2026-12-23T01:30:00.000Z" };
const words: PhaseWords = {
  order: {
    deploys: true,
    first: "partition",
    cap: 5,
    after: [{ service: "search", after: ["storage", "indexer"] }],
    outside: [],
  },
  now: 1,
  wait: 3,
  sync,
  leftOut: [
    {
      service: "unit",
      reason:
        "its main is already on 3fa9c21, and Sync Template refuses a current fork even when the next sync would stage it",
    },
  ],
  revision: "r1",
};
const mergeWords: PhaseWords = {
  ...words,
  leftOut: [{ service: "legal", reason: "review required" }],
};
const unread: PhaseWords = {
  order: "not-read",
  now: "not-read",
  wait: "not-read",
  sync: "not-read",
  leftOut: [],
  revision: "r0",
};
const phase = (card: PhaseStartCard, state: Phase["state"] = "not-approved"): Phase => ({
  card,
  state,
  targets: card.targets.map(({ repo, service }) => ({ repo, service, state: "pending" })),
  held: [],
  stops: [],
});
const result = (value: Phase, w: PhaseWords | undefined = words): PhaseReadResult => ({
  threadId: "t1",
  phaseId: value.card.id,
  phase: value,
  ...(w ? { words: w } : {}),
});
const changed = (sequence: number, phaseId: string, action = "raised"): ThreadWireEvent =>
  ({
    threadId: "t1",
    sequence,
    at: sequence,
    type: "phase.changed",
    phaseId,
    action,
    by: "SPI Code",
  }) as ThreadWireEvent;
const stopCard: StopCard = {
  id: "stop1",
  phaseId: "p2",
  threadId: "t1",
  commit,
  kind: "stop",
  stop: {
    id: "stop1",
    at: commit.at,
    repo: "o/storage",
    service: "storage",
    code: "main-failed",
    run: 9,
    url: "https://github.com/o/storage/actions/runs/9",
  },
  failedJob: "Deploy, timed out after 30 min waiting for the environment",
  ways: ["hold", "end"],
  rerunUrl: "https://github.com/o/storage/actions/runs/9",
  revertUrl: "https://github.com/o/storage/pull/118",
};
const newerCard: NewerCard = {
  id: "n1",
  phaseId: "p2",
  threadId: "t1",
  commit,
  kind: "newer-commit",
  newer,
  ways: ["move-to", "finish-first", "end"],
};
const raisedCards: RaisedPhaseCard[] = [
  { card: stopCard, stop: { waiting: 8, others: 7, after: ["search"] } },
  { card: newerCard, openPrs: 6 },
];

/** A host for one rollout thread that answers phase requests as the test says. */
function phaseHost() {
  let deliverTo: (message: unknown) => void = () => {};
  let subscription = "";
  const posted: Request[] = [];
  const answers: Partial<
    Record<Request["type"], (request: Request) => [string, unknown] | undefined>
  > = {};
  const held: (() => void)[] = [];
  let later = false;
  let phases = true;
  const send = (type: string, id: string, payload: unknown, kind = "response") =>
    deliverTo({ version: PROTOCOL_VERSION, id, kind, type, payload });
  const thread: ThreadSummary = {
    id: "t1",
    thread: {
      scope: "template",
      title: "Rollout 3fa9c21",
      rollout: commit.sha,
      landsIn: { target: "asking" },
    },
    status: "Open",
    sequence: 1,
    updatedAt: 1,
    activeAt: 1,
    settledAt: null,
    unread: false,
  };
  return {
    posted,
    sent: (type: Request["type"]) => posted.filter((request) => request.type === type),
    on(type: Request["type"], answer: (request: Request) => [string, unknown] | undefined) {
      answers[type] = answer;
    },
    /** Answers a request whose reply the test held back. */
    reply: (request: Request | undefined, [type, payload]: [string, unknown]) =>
      act(async () => send(type, request?.id ?? "", payload)),
    /** Whether the thread list says the host has rollout phases. */
    flag(on: boolean) {
      phases = on;
    },
    /** Hold each reply but a read until flush, as a host that answers later. */
    later() {
      later = true;
    },
    flush: () =>
      act(async () => {
        later = false;
        for (const reply of held.splice(0)) reply();
      }),
    connect(listener: (message: unknown) => void) {
      deliverTo = listener;
      return () => {};
    },
    events: (events: ThreadWireEvent[]) =>
      send("thread.events", subscription, { threadId: "t1", events }, "event"),
    answer(request: Request) {
      posted.push(request);
      const custom = answers[request.type];
      if (custom) {
        const answer = custom(request);
        if (!answer) return;
        const [type, payload] = answer;
        if (later && request.type !== "thread.phase.read") {
          held.push(() => send(type, request.id, payload));
          return;
        }
        return send(type, request.id, payload);
      }
      switch (request.type) {
        case "threads.list":
          return send("threads.result", request.id, {
            threads: [thread],
            ...(phases ? { phases: true } : {}),
          });
        case "thread.subscribe":
          subscription = request.id;
          return;
        case "thread.seen":
          return send("thread.seen.result", request.id, { threadId: "t1" });
        default:
          return;
      }
    },
  };
}
const refuse = (message: string, code = "phase_refused"): [string, unknown] => [
  "error",
  { code, message },
];

/** Phases as the real host keeps them: a read without an id answers the latest phase that is not void. */
function phaseBook(first: PhaseStartCard, firstWords: PhaseWords = words) {
  const kept: { card: PhaseStartCard; state: Phase["state"]; words: PhaseWords }[] = [
    { card: first, state: "not-approved", words: firstWords },
  ];
  const latest = () => kept.filter(({ state }) => state !== "void").at(-1);
  const find = (request: Request) =>
    kept.find(({ card }) => card.id === (request.payload as { phaseId: string }).phaseId);
  return {
    kept,
    latest,
    read(request: Request): [string, unknown] {
      if ((request.payload as { phaseId?: string }).phaseId) throw new Error("Read by id");
      const at = latest();
      if (!at) return refuse("No rollout phase in this thread.");
      const live = ["not-approved", "active", "paused"].includes(at.state);
      return [
        "thread.phase.read-result",
        result(phase(at.card, at.state), live ? at.words : undefined),
      ];
    },
    find,
    void(request: Request) {
      const at = find(request);
      if (at) at.state = "void";
    },
    raise(card: PhaseStartCard, w: PhaseWords = words): [string, unknown] {
      kept.push({ card, state: "not-approved", words: w });
      return ["thread.phase.changed", { threadId: "t1", phaseId: card.id, card }];
    },
  };
}

const loadFixture = fixtureLoader(readFixture);
const initialThreads = threadStore.getState();
let host: ReturnType<typeof phaseHost>;
let harness: ReturnType<typeof installSpi> | undefined;
let root: Root | undefined;
let container: HTMLDivElement;
const opened: string[] = [];

async function mount(start: (h: ReturnType<typeof phaseHost>) => void = () => {}) {
  host = phaseHost();
  start(host);
  opened.length = 0;
  harness = installSpi({
    onMessage: host.connect,
    postMessage: (message) => host.answer(message as Request),
    openExternal: async (url: string) => {
      opened.push(url);
      return true;
    },
  });
  threadStore.setState(initialThreads, true);
  const body = loadFixture("snapshot-1106.json");
  watchStore.setState({ snapshot: { cursor: body.cursor, body }, setup: null });
  window.location.hash = "#thread/t1";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<Shell />));
  await hello();
}
const hello = () =>
  act(async () =>
    threadStore.getState().receive({
      version: PROTOCOL_VERSION,
      id: "hello",
      kind: "event",
      type: "host.hello",
      payload: { pid: 1 },
    }),
  );

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  harness?.restore();
  harness = undefined;
});

const all = (selector: string, within: ParentNode = container) => [
  ...within.querySelectorAll<HTMLElement>(selector),
];
const button = (name: string, within: ParentNode = container) =>
  all("button", within).find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name) as
    | HTMLButtonElement
    | undefined;
const click = (element: HTMLElement | undefined, times = 1) =>
  act(async () => {
    if (!element) throw new Error("Nothing to click");
    for (let i = 0; i < times; i++) element.click();
  });
const strip = () => container.querySelector<HTMLElement>('[aria-label="Rollout cards"]');
const lines = (within: ParentNode | null) =>
  all(".thread-card-title, .thread-card-line, .thread-card-binds, label", within ?? container).map(
    (line) => line.textContent,
  );
const type = (input: HTMLInputElement, value: string) =>
  act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

/** A thread store on a port the test can drop, answering nothing until told. */
function storeOnPort() {
  const posted: Request[] = [];
  let connected = true;
  const store = createThreadStore((message) => {
    if (!connected) throw new Error("No port");
    posted.push(message as Request);
  });
  const receive = (message: Omit<Message, "version">) =>
    store.getState().receive({ ...message, version: PROTOCOL_VERSION } as Message);
  const listed = () =>
    receive({
      id: "list",
      kind: "response",
      type: "threads.result",
      payload: { threads: [], phases: true },
    } as Omit<Message, "version">);
  listed();
  return {
    posted,
    store,
    receive,
    connect: (on: boolean) => {
      connected = on;
    },
    reads: () => posted.filter(({ type }) => type === "thread.phase.read"),
    answer: (request: Request | undefined, payload: PhaseReadResult) =>
      receive({
        id: request?.id ?? "",
        kind: "response",
        type: "thread.phase.read-result",
        payload,
      } as Omit<Message, "version">),
    events: (events: ThreadWireEvent[]) =>
      receive({
        id: "sub",
        kind: "event",
        type: "thread.events",
        payload: { threadId: "t1", events },
      } as Omit<Message, "version">),
    hello: () => {
      receive({ id: "h", kind: "event", type: "host.hello", payload: { pid: 2 } } as Omit<
        Message,
        "version"
      >);
      listed();
    },
  };
}

it("asks the host for the thread's latest phase on entering, on hello, on any phase change and on a sweep", () => {
  const port = storeOnPort();
  port.store.getState().readPhase("t1");
  port.events([changed(1, "p0"), changed(2, "p0", "invalidated")]);
  port.hello();
  port.receive({
    id: "r",
    kind: "event",
    type: "thread.rollouts",
    payload: { threadId: "t1", merge: false, sync: false, boards: [] },
  } as Omit<Message, "version">);
  expect(port.reads().map(({ payload }) => payload)).toEqual([
    { threadId: "t1" },
    { threadId: "t1" },
    { threadId: "t1" },
    { threadId: "t1" },
  ]);
  port.answer(port.reads().at(-1), result(phase(deliver)));
  expect(port.store.getState().phases.t1?.read?.phaseId).toBe("p1");

  const other = storeOnPort();
  other.receive({
    id: "r",
    kind: "event",
    type: "thread.rollouts",
    payload: { threadId: "t1", merge: false, sync: false, boards: [] },
  } as Omit<Message, "version">);
  other.hello();
  expect(other.reads()).toEqual([]);
});

it("never lets an older read draw over a newer one, even of the same phase", () => {
  const port = storeOnPort();
  port.store.getState().readPhase("t1");
  port.events([changed(1, "p1")]);
  const [first, second] = port.reads();
  port.answer(second, result(phase(deliver, "active")));
  port.answer(first, result(phase(deliver)));
  expect(port.store.getState().phases.t1?.read?.phase.state).toBe("active");

  port.events([changed(2, "p1", "invalidated")]);
  port.answer(port.reads().at(-1), result(phase({ ...merge, id: "p3" })));
  port.answer(second, result(phase(deliver)));
  expect(port.store.getState().phases.t1?.read?.phaseId).toBe("p3");
});

it("takes a stop card away with the read it came from, and draws it again when a read brings it back", () => {
  const port = storeOnPort();
  const raised = { ...result(phase(merge, "paused"), mergeWords), raised: { card: stopCard } };
  const cards = () => port.store.getState().phaseCards.t1?.map(({ card }) => card.id);
  port.store.getState().readPhase("t1");
  port.answer(port.reads()[0], raised);
  expect(cards()).toEqual(["stop1"]);

  port.events([changed(1, "p2")]);
  port.receive({
    id: port.reads().at(-1)?.id ?? "",
    kind: "response",
    type: "error",
    payload: { code: "host_failed", message: "Host request failed" },
  } as Omit<Message, "version">);
  expect(cards()).toEqual([]);

  port.events([changed(2, "p2")]);
  port.answer(port.reads().at(-1), raised);
  expect(cards()).toEqual(["stop1"]);
  port.store.getState().takePhaseWay("t1", stopCard, "hold");
  expect(port.posted.at(-1)?.type).toBe("thread.phase.hold");
});

it("drops a decision a lost port could not post, and gives the control back after the next read", () => {
  const port = storeOnPort();
  port.store.getState().readPhase("t1");
  port.answer(port.reads()[0], result(phase(deliver)));
  port.connect(false);
  port.store.getState().decidePhase("t1", "p1", "approve", "", "r1");
  expect(port.store.getState().phases.t1?.sending).toBeDefined();
  port.connect(true);
  port.hello();
  expect(port.posted.filter(({ type }) => type.startsWith("thread.phase.d"))).toEqual([]);
  expect(port.store.getState().phases.t1?.sending).toBeDefined();
  port.answer(port.reads().at(-1), result(phase(deliver)));
  expect(port.store.getState().phases.t1?.sending).toBeUndefined();
  expect(port.posted.filter(({ type }) => type.startsWith("thread.phase.d"))).toEqual([]);
});

it("gives the control back when the host is unavailable, without sending anything", () => {
  const port = storeOnPort();
  port.store.getState().readPhase("t1");
  port.answer(port.reads()[0], result(phase(deliver)));
  port.store.getState().decidePhase("t1", "p1", "approve", "", "r1");
  expect(port.store.getState().phases.t1?.sending).toBeDefined();
  port.receive({
    id: "lost",
    kind: "response",
    type: "error",
    payload: { code: "host_unavailable", message: "The host stopped." },
  } as Omit<Message, "version">);
  expect(port.store.getState().phases.t1?.sending).toBeUndefined();
  expect(port.posted.filter(({ type }) => type === "thread.phase.decide")).toHaveLength(1);
});

it("lands a decision's reply only on the decision that is still in flight", () => {
  const calls: { type: string; then?: ((message: Message) => void) | undefined; id?: string }[] =
    [];
  let state = {
    phases: { t1: { read: result(phase(deliver)) } },
    phaseCards: {},
    phaseAsks: {},
  } as unknown as PhaseState;
  const phases = phaseActions(
    () => state,
    (change) => {
      state = { ...state, ...change(state) };
    },
    (type, _payload, then, _serial, id) => {
      calls.push({ type, then, ...(id ? { id } : {}) });
    },
  );
  phases.listed(true);
  const reply = (call: (typeof calls)[number] | undefined, type: string, payload: unknown) =>
    call?.then?.({
      version: PROTOCOL_VERSION,
      id: call.id ?? "read",
      kind: "response",
      type,
      payload,
    } as Message);
  phases.actions.decidePhase("t1", "p1", "approve", "", "r1");
  const first = calls[0];
  phases.hello();
  phases.listed(true);
  reply(calls.at(-1), "thread.phase.read-result", result(phase(deliver)));
  expect(state.phases.t1?.sending).toBeUndefined();
  phases.actions.decidePhase("t1", "p1", "approve", "", "r1");
  const second = state.phases.t1?.sending;
  expect(second).toBe(calls.at(-1)?.id);
  expect(second).not.toBe(first?.id);
  reply(first, "error", { code: "phase_void", message: "The rollout's targets changed." });
  reply(first, "thread.phase.changed", { threadId: "t1", phaseId: "p1" });
  expect(calls.map(({ type }) => type)).toEqual([
    "thread.phase.decide",
    "thread.phase.read",
    "thread.phase.decide",
  ]);
  expect(state.phases.t1).toEqual({ read: result(phase(deliver)), sending: second });
});

it("draws Start delivery from the host's words and approves it with one click, sending the words it showed", async () => {
  const book = phaseBook(deliver);
  await mount((h) => {
    h.on("thread.phase.read", book.read);
    h.on("thread.phase.decide", (request) => {
      const at = book.find(request);
      if (at) at.state = "active";
      return ["thread.phase.changed", { threadId: "t1", phaseId: "p1" }];
    });
  });
  expect(host.sent("thread.phase.read").map(({ payload }) => payload)).toContainEqual({
    threadId: "t1",
  });
  expect(lines(strip())).toEqual([
    "Start delivery of 3fa9c21",
    "Open a pull request on 4 forks with Sync Template. partition first, alone. Then up to 5 at a time, search after storage and indexer.",
    "partition, storage, indexer, search.",
    "Left out: unit, its main is already on 3fa9c21, and Sync Template refuses a current fork even when the next sync would stage it.",
    "1 now, 3 wait their turn.",
    "Each send first checks that osdu-spi main is still 3fa9c21. Opens them in batches. Does not merge. Skips a fork that already has a pull request on 3fa9c21. Stops at a failure or a newer commit.",
    `The scheduled sync runs ${dayClock(sync.at)}. Nothing is sent from ${dayClock(sync.quietFrom).slice(-5)} until its runs have ended, and a fork without a pull request by then gets one from the sync. Runs while SPI Code is open and awake.`,
  ]);
  const approve = button("Approve Start delivery of 3fa9c21");
  expect(approve?.getAttribute("aria-disabled")).toBe("false");
  host.later();
  await click(approve, 2);
  expect(button("Approve Start delivery of 3fa9c21")?.getAttribute("aria-disabled")).toBe("true");
  await host.flush();
  expect(host.sent("thread.phase.decide").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", phaseId: "p1", confirmation: "", revision: "r1" },
  ]);
  expect(strip()?.querySelector("[data-phase-card=ledger]")).not.toBeNull();
  expect(strip()?.querySelector('.visually-hidden[role="status"]')?.textContent).toBe(
    "Start delivery of 3fa9c21 is approved.",
  );
});

it("keeps a click from sending while its decision is in flight", async () => {
  const book = phaseBook(deliver);
  await mount((h) => h.on("thread.phase.read", book.read));
  const decide = vi.fn();
  await act(async () =>
    threadStore.setState(({ phases }) => ({
      decidePhase: decide,
      phases: { t1: { ...phases.t1, sending: "in-flight" } },
    })),
  );
  await click(button("Approve Start delivery of 3fa9c21"));
  expect(decide).not.toHaveBeenCalled();
});

it("reads unread facts as not read, never as zero", async () => {
  await mount((h) => h.on("thread.phase.read", phaseBook(deliver, unread).read));
  const text = lines(strip());
  expect(text[1]).toBe(
    "Open a pull request on 4 forks with Sync Template. The order was not read.",
  );
  expect(text).toContain("How many go now was not read.");
  expect(text).toContain(
    "When the scheduled sync runs was not read. Runs while SPI Code is open and awake.",
  );
  expect(strip()?.textContent).not.toMatch(/\b0 now\b|How long/);
});

it.each([
  [
    "none",
    "CI on main does not run for this change, so each batch waits about 10 minutes after the one before it.",
  ],
  [
    "some",
    "Each batch waits for the one before it to pass CI on main, or about 10 minutes where CI does not run for this change.",
  ],
] as const)(
  "says how a batch waits when the host proved CI on main does not run: %s",
  async (ci, said) => {
    await mount((h) => h.on("thread.phase.read", phaseBook(merge, { ...mergeWords, ci }).read));
    const line = lines(strip()).find((text) => text.startsWith("Each is merged only"));
    expect(line).toBe(
      `Each is merged only at the head that was approved, with its checks passed. ${said} Stops at a failure. Never approves. A pull request approved later is not in this merge.`,
    );
  },
);

it("starts merging only on the exact phrase, by click or Enter, typed into a field that starts empty", async () => {
  await mount((h) => h.on("thread.phase.read", phaseBook(merge, mergeWords).read));
  expect(lines(strip())).toEqual([
    "Start merging 3fa9c21",
    "Merge 2 pull requests. partition #274 first, alone. Then up to 5 at a time, search after storage and indexer.",
    "partition #274, storage #118.",
    "Left out: legal, review required.",
    "Each is merged only at the head that was approved, with its checks passed. Each batch waits for the one before it to pass CI on main. Stops at a failure. Never approves. A pull request approved later is not in this merge.",
    `The scheduled sync runs ${dayClock(sync.at)}. Nothing is merged from ${dayClock(sync.quietFrom).slice(-5)} until its runs have ended, and a pull request it rebuilds leaves this merge. Runs while SPI Code is open and awake.`,
    "Type merge 2 to confirm",
  ]);
  const field = container.querySelector<HTMLInputElement>(".phase-confirm input");
  if (!field) throw new Error("No field");
  expect(field.value).toBe("");
  const approve = () => button("Approve Start merging 3fa9c21");
  const label = container.querySelector(".phase-confirm label");
  const enter = () =>
    act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  for (const text of ["", "Merge 2", "merge  2", " merge 2", "merge 2 ", "merge 3", "merge"]) {
    await type(field, text);
    expect(approve()?.getAttribute("aria-disabled")).toBe("true");
    expect(approve()?.getAttribute("aria-describedby")).toBe(label?.id);
    await click(approve());
    await enter();
  }
  expect(host.sent("thread.phase.decide")).toEqual([]);
  await type(field, "merge 2");
  expect(approve()?.getAttribute("aria-disabled")).toBe("false");
  expect(approve()?.hasAttribute("aria-describedby")).toBe(false);
  await enter();
  expect(host.sent("thread.phase.decide").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", phaseId: "p2", confirmation: "merge 2", revision: "r1" },
  ]);

  const focusable = all("input, button", strip() ?? container).map(
    (element) => element.getAttribute("aria-label") ?? element.tagName,
  );
  expect(focusable).toEqual([
    "INPUT",
    "Decline Start merging 3fa9c21",
    "Approve Start merging 3fa9c21",
  ]);
  expect(field.labels?.[0]?.textContent).toBe("Type merge 2 to confirm");
});

it("starts a new merge card's field empty, and focuses it when the old one goes", async () => {
  const book = phaseBook(merge, mergeWords);
  await mount((h) => h.on("thread.phase.read", book.read));
  const field = container.querySelector<HTMLInputElement>(".phase-confirm input");
  if (!field) throw new Error("No field");
  await act(async () => field.focus());
  await type(field, "merge 2");
  book.kept.push({ card: { ...merge, id: "p4" }, state: "not-approved", words: mergeWords });
  await act(async () => host.events([changed(1, "p4")]));
  const again = container.querySelector<HTMLInputElement>(".phase-confirm input");
  expect(again).not.toBe(field);
  expect(again?.value).toBe("");
  expect(document.activeElement).toBe(again);
});

it("sends nothing for a card that is no longer the current one, and says it changed", async () => {
  const book = phaseBook(deliver);
  const replacement = { ...deliver, id: "p3", targets: deliver.targets.slice(1) };
  await mount((h) => h.on("thread.phase.read", book.read));
  book.kept[0] = { ...book.kept[0], state: "void" } as (typeof book.kept)[number];
  book.kept.push({ card: replacement, state: "not-approved", words: { ...words, revision: "r3" } });
  for (const name of ["Approve", "Decline"]) {
    await act(async () =>
      threadStore.setState(({ phases }) => ({
        phases: { t1: { ...phases.t1, read: result(phase(deliver)) } },
      })),
    );
    const drawn = button(`${name} Start delivery of 3fa9c21`);
    await act(async () => {
      threadStore.setState(({ phases }) => ({
        phases: { t1: { ...phases.t1, read: result(phase(replacement)) } },
      }));
      expect(drawn?.closest("[data-phase-card]")?.textContent).toContain("partition, storage");
      drawn?.click();
    });
    expect(host.sent("thread.phase.decide")).toEqual([]);
    expect(host.sent("thread.phase.decline")).toEqual([]);
    expect(strip()?.querySelector(".phase-notice")?.textContent).toBe(
      `Not ${name === "Approve" ? "approved" : "declined"}. What this card covers changed since it was drawn.`,
    );
    expect(threadStore.getState().phases.t1?.read?.phaseId).toBe("p3");
    expect(strip()?.textContent).not.toContain("partition, storage");
  }
});

it("refuses an approval on words that changed, keeps the card and draws it again", async () => {
  const book = phaseBook(deliver);
  await mount((h) => {
    h.on("thread.phase.read", book.read);
    h.on("thread.phase.decide", (request) => {
      const at = book.find(request);
      const shown = (request.payload as { revision?: string }).revision;
      if (at && shown === at.words.revision) {
        at.state = "active";
        return ["thread.phase.changed", { threadId: "t1", phaseId: "p1" }];
      }
      return refuse(
        "Not approved. What this card covers changed since it was drawn.",
        "phase_changed",
      );
    });
  });
  const [first] = book.kept;
  if (!first) throw new Error("No phase");
  first.words = {
    ...words,
    order: { ...(words.order as object), cap: 2 } as PhaseWords["order"],
    revision: "r2",
  };
  await click(button("Approve Start delivery of 3fa9c21"));
  expect(host.sent("thread.phase.decide").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", phaseId: "p1", confirmation: "", revision: "r1" },
  ]);
  expect(strip()?.querySelector(".phase-notice")?.textContent).toBe(
    "Not approved. What this card covers changed since it was drawn. It is drawn again below.",
  );
  expect(lines(strip())[1]).toContain("Then up to 2 at a time");
  expect(button("Approve Start delivery of 3fa9c21")?.getAttribute("aria-disabled")).toBe("false");
  await click(button("Approve Start delivery of 3fa9c21"));
  expect(host.sent("thread.phase.decide").at(-1)?.payload).toMatchObject({ revision: "r2" });
  expect(strip()?.querySelector("[data-phase-card=ledger]")).not.toBeNull();
});

it("takes a void card away at once and draws the one raised in its place, as the host refuses them", async () => {
  const book = phaseBook(deliver);
  await mount((h) => {
    h.on("thread.phase.read", book.read);
    h.on("thread.phase.decide", (request) => {
      book.void(request);
      return refuse("The rollout's targets changed. Raise a new start card.", "phase_void");
    });
    h.on("thread.phase.deliver", () => undefined);
  });
  const approve = button("Approve Start delivery of 3fa9c21");
  await act(async () => approve?.focus());
  await click(approve);
  expect(container.querySelector(".phase-card")).toBeNull();
  expect(host.sent("thread.phase.deliver").map(({ payload }) => payload)).toEqual([
    { threadId: "t1" },
  ]);
  await host.reply(host.sent("thread.phase.deliver")[0], book.raise({ ...deliver, id: "p3" }));
  expect(
    host.sent("thread.phase.read").every(({ payload }) => !("phaseId" in (payload as object))),
  ).toBe(true);
  expect(strip()?.querySelector(".phase-notice")?.textContent).toBe(
    "Not approved. What this card covers changed since it was drawn. It is drawn again below.",
  );
  expect(threadStore.getState().phases.t1?.read?.phaseId).toBe("p3");
  expect(document.activeElement?.textContent).toBe("Start delivery of 3fa9c21");
  expect(button("Approve Start delivery of 3fa9c21")?.getAttribute("aria-disabled")).toBe("false");

  host.on("thread.phase.decide", () => refuse("GitHub was not read. Try again after a read."));
  await click(button("Approve Start delivery of 3fa9c21"));
  expect(host.sent("thread.phase.deliver")).toHaveLength(1);
  expect(
    strip()?.querySelector('.thread-card-refusal[role="status"]:not(.phase-notice)')?.textContent,
  ).toBe("GitHub was not read. Try again after a read.");
  expect(button("Approve Start delivery of 3fa9c21")).toBeDefined();
});

it("takes a declined card away at once, says so and gives focus to the composer", async () => {
  const book = phaseBook(deliver);
  await mount((h) => {
    h.on("thread.phase.read", book.read);
    h.on("thread.phase.decline", (request) => {
      book.void(request);
      host.on("thread.phase.read", () => undefined);
      return ["thread.phase.changed", { threadId: "t1", phaseId: "p1" }];
    });
  });
  const decline = button("Decline Start delivery of 3fa9c21");
  await act(async () => decline?.focus());
  host.later();
  await click(decline);
  await host.flush();
  expect(container.querySelector(".phase-card")).toBeNull();
  const last = host.sent("thread.phase.read").at(-1);
  if (!last) throw new Error("No read");
  await host.reply(last, book.read(last));
  expect(host.sent("thread.phase.decline").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", phaseId: "p1", confirmation: "" },
  ]);
  expect(button("Approve Start delivery of 3fa9c21")).toBeUndefined();
  expect(strip()?.querySelector('[role="status"]')?.textContent).toBe(
    "Start delivery of 3fa9c21 is declined.",
  );
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Message Copilot");
});

it("says a start was refused because the rollout ended, and what to do", async () => {
  const ended =
    "This rollout was ended. Nothing more is sent from this thread. Plan rollout › on the Template tab opens a new thread that plans only what is left.";
  const book = phaseBook(deliver);
  await mount((h) => {
    h.on("thread.phase.read", book.read);
    h.on("thread.phase.decide", (request) => {
      book.void(request);
      return refuse("The rollout's targets changed. Raise a new start card.", "phase_void");
    });
    h.on("thread.phase.deliver", () => refuse(ended));
  });
  await click(button("Approve Start delivery of 3fa9c21"));
  expect(strip()?.querySelector('[role="status"]')?.textContent).toBe(
    `Not approved. What this card covers changed since it was drawn. ${ended}`,
  );
  expect(button("Approve Start delivery of 3fa9c21")).toBeUndefined();
});

it("takes the card away when the host says phases are off or the thread has none", async () => {
  let enabled = true;
  const book = phaseBook(deliver);
  await mount((h) =>
    h.on("thread.phase.read", (request) =>
      enabled ? book.read(request) : refuse("Rollout phases are disabled."),
    ),
  );
  expect(button("Approve Start delivery of 3fa9c21")).toBeDefined();
  enabled = false;
  await hello();
  expect(strip()).toBeNull();
  enabled = true;
  await hello();
  expect(button("Approve Start delivery of 3fa9c21")).toBeDefined();
  book.kept.length = 0;
  await act(async () => host.events([changed(1, "p1", "invalidated")]));
  expect(strip()).toBeNull();
});

it("words a single fork and a wait outside the card in the singular", async () => {
  const one: PhaseStartCard = {
    ...merge,
    targets: merge.targets.slice(0, 1),
    confirmation: "merge 1",
  };
  const late = {
    at: new Date(2026, 11, 23, 0, 10).toISOString(),
    quietFrom: new Date(2026, 11, 22, 23, 40).toISOString(),
  };
  await mount((h) =>
    h.on(
      "thread.phase.read",
      phaseBook(one, {
        ...mergeWords,
        order: {
          deploys: true,
          cap: 5,
          after: [],
          outside: [{ service: "partition", after: ["storage"] }],
        },
        sync: late,
      }).read,
    ),
  );
  const text = lines(strip());
  expect(text[1]).toBe(
    "Merge 1 pull request. partition #274 waits for storage, which is not in this merge.",
  );
  expect(text[5]).toBe(
    `The scheduled sync runs ${dayClock(late.at)}. Nothing is merged from ${dayClock(late.quietFrom)} until its runs have ended, and a pull request it rebuilds leaves this merge. Runs while SPI Code is open and awake.`,
  );
  expect(dayClock(late.quietFrom).slice(0, 3)).not.toBe(dayClock(late.at).slice(0, 3));
});

it("counts none waiting for a delivery to one fork", async () => {
  const one = { ...deliver, leftOut: [], targets: deliver.targets.slice(0, 1) };
  await mount((h) =>
    h.on("thread.phase.read", phaseBook(one, { ...words, now: 1, wait: 0, leftOut: [] }).read),
  );
  expect(lines(strip()).slice(1, 4)).toEqual([
    "Open a pull request on 1 fork with Sync Template.",
    "partition.",
    "1 now, none wait.",
  ]);
});

it("says when every fork waits for one outside the delivery", () => {
  const two = { ...deliver, targets: deliver.targets.slice(0, 2) };
  expect(
    orderLine(two, {
      deploys: false,
      cap: null,
      after: [],
      outside: [
        { service: "partition", after: ["unit"] },
        { service: "storage", after: ["unit"] },
      ],
    }),
  ).toBe("Each waits for unit, which is not in this delivery.");
});

it("redraws an approved phase with its ledger from the read, with nothing to decide", async () => {
  const active = phase(deliver, "paused");
  active.targets = active.targets.map((target, i) =>
    i === 0 ? { ...target, state: "applied" } : i === 1 ? { ...target, state: "unknown" } : target,
  );
  await mount((h) => h.on("thread.phase.read", () => ["thread.phase.read-result", result(active)]));
  expect(strip()?.querySelector(".thread-card-state")?.textContent).toBe("Paused");
  expect(all(".phase-ledger li").map((li) => li.textContent)).toEqual([
    "partition: sent, seen on GitHub",
    "storage: sent, result not read",
    "indexer: waiting its turn",
    "search: waiting its turn",
  ]);
  expect(all("button", strip() ?? container)).toEqual([]);
});

it("keeps internal send checks out of the card", async () => {
  const fact = "runs not read.";
  const card: StopCard = {
    ...stopCard,
    phaseId: deliver.id,
    phaseKind: "deliver",
    failedJob: undefined,
    rerunUrl: undefined,
    revertUrl: undefined,
    stop: {
      id: stopCard.id,
      at: commit.at,
      service: "storage",
      repo: "o/storage",
      code: "step-limit",
      step: "binding",
      fact,
    },
    ways: ["keep-waiting", "hold", "end"],
  };
  await mount((h) =>
    h.on("thread.phase.read", () => [
      "thread.phase.read-result",
      {
        ...result(phase(deliver, "active")),
        raised: { card, stop: { waiting: 0, others: 1, after: [] } },
      },
    ]),
  );
  const text = strip()?.textContent;
  expect(text).toContain("GitHub could not finish checking whether this send can go ahead.");
  expect(text).not.toContain(fact);
  expect(text).not.toContain("0 forks wait");
  expect(text).toContain("The other one gets its pull request");
});

it("says on the stop card why a fork held the rollout past its limit", async () => {
  const { failedJob: _job, rerunUrl: _rerun, revertUrl: _revert, ...rest } = stopCard;
  const shown = async (step: "read" | "reverted", fact?: string) => {
    const stop = {
      id: stopCard.id,
      at: commit.at,
      service: "legal",
      repo: "o/legal",
      code: "step-limit" as const,
      step,
      ...(fact ? { fact } : {}),
    };
    const card: StopCard = { ...rest, stop, ways: ["keep-waiting", "hold", "end"] };
    await mount((h) =>
      h.on("thread.phase.read", () => [
        "thread.phase.read-result",
        {
          ...result(phase(merge, "active"), mergeWords),
          raised: { card, stop: { waiting: 1, others: 0, after: [] } },
        },
      ]),
    );
    return strip()?.textContent;
  };
  const reverted = await shown("reverted");
  expect(reverted).toContain("legal reverted");
  expect(reverted).not.toContain("read past its limit");
  const unread = await shown("read", "Its template marker was not read.");
  expect(unread).toContain("legal read past its limit");
  expect(unread).toContain("Its template marker was not read. Nothing more is sent.");
});

it("shows no merge re-run explanation on a Deliver stop", async () => {
  await mount((h) =>
    h.on("thread.phase.read", () => [
      "thread.phase.read-result",
      {
        ...result(phase(deliver, "active")),
        raised: {
          card: { ...stopCard, phaseId: deliver.id, phaseKind: "deliver" },
          stop: { waiting: 0, others: 0, after: [] },
        },
      },
    ]),
  );
  expect(strip()?.textContent).toContain("storage failed CI on main");
  expect(strip()?.textContent).not.toContain("If a re-run of this merge commit");
});

it("draws the stop and newer commit cards and sends each way once, even on a double click", async () => {
  let live: typeof stopCard | typeof newerCard | undefined = stopCard;
  await mount((h) => {
    h.on("thread.phase.read", () => [
      "thread.phase.read-result",
      {
        ...result(phase(merge, "paused"), mergeWords),
        ...(live
          ? {
              raised:
                live.kind === "stop"
                  ? { card: live, stop: { waiting: 8, others: 7, after: ["search"] } }
                  : { card: live, openPrs: 6 },
            }
          : {}),
      },
    ]);
    h.on("thread.phase.hold", () => {
      live = newerCard;
      return ["thread.phase.changed", { threadId: "t1", phaseId: "p2" }];
    });
    h.on("thread.phase.supersede", () => {
      live = undefined;
      return ["thread.phase.changed", { threadId: "t1", phaseId: "p2" }];
    });
  });
  const stop = strip()?.querySelector<HTMLElement>('[data-phase-card="stop"]');
  if (!stop) throw new Error("No stop card");
  expect(lines(stop)).toEqual([
    "storage failed CI on main",
    "Failed job: Deploy, timed out after 30 min waiting for the environment. Nothing more is sent. 8 approved pull requests wait.",
    "If a re-run of this merge commit passes on GitHub, the stop clears and merging carries on.",
  ]);
  expect(all(".phase-ways li", stop).map((li) => li.textContent)).toEqual([
    "Hold storage, carry onThe other 7 are merged in their turn. search is not merged, because it waits for storage. storage stays red until it is green on 3fa9c21 or a newer commit takes over.",
    "End rolloutNothing more is sent. Open pull requests stay open on GitHub. To undo storage, use Revert on GitHub.",
  ]);
  expect(all(".thread-card-head .thread-card-link", stop).map((b) => b.textContent)).toEqual([
    "CI run ↗",
    "Re-run on GitHub ↗",
    "Revert on GitHub ↗",
  ]);
  await click(button("Re-run on GitHub ↗", stop));
  await click(button("Revert on GitHub ↗", stop));
  expect(opened).toEqual([stopCard.rerunUrl, stopCard.revertUrl]);
  expect(
    host.posted.filter(
      ({ type }) => type.startsWith("thread.phase.") && type !== "thread.phase.read",
    ),
  ).toEqual([]);

  host.later();
  await click(button("Hold storage, carry on", stop), 2);
  expect(button("End rollout", stop)?.disabled).toBe(true);
  await host.flush();
  const newerView = strip()?.querySelector<HTMLElement>('[data-phase-card="newer-commit"]');
  if (!newerView) throw new Error("No newer commit card");
  expect(strip()?.querySelector('[data-phase-card="stop"]')).toBeNull();
  expect(lines(newerView)).toEqual([
    "A newer template commit, 8be41d0, is on osdu-spi",
    `Nothing more is sent. Your start cards cover 3fa9c21 only. The scheduled sync at ${dayClock(sync.at)} rebuilds every open pull request on 8be41d0, which dismisses its approval.`,
  ]);
  expect(all(".phase-ways li", newerView).map((li) => li.textContent)).toEqual([
    "Move to 8be41d0Ends this rollout as Superseded and opens the plan for 8be41d0. Nothing is sent until you start that one. 6 open pull requests need delivery onto 8be41d0 and your review again.",
    "Finish 3fa9c21 firstMerges only the pull requests your Start merging already covers that carry 3fa9c21. Nothing more is delivered, since a send can no longer build on 3fa9c21. 8be41d0 waits until this is done.",
    "End rolloutNothing more is sent. Open pull requests stay open on GitHub.",
  ]);

  host.later();
  await click(button("Move to 8be41d0", newerView), 2);
  await host.flush();
  expect(strip()?.querySelector('[data-phase-card="newer-commit"]')).toBeNull();
  const ways = host.posted.filter(({ type }) => /^thread\.phase\.(hold|end|supersede)$/.test(type));
  expect(ways.map(({ type, payload }) => [type, payload])).toEqual([
    ["thread.phase.hold", { threadId: "t1", phaseId: "p2", confirmation: "", stopId: "stop1" }],
    ["thread.phase.supersede", { threadId: "t1", phaseId: "p2", confirmation: "", stopId: "n1" }],
  ]);
});

it("keeps a refused or mismatched way on its card and refuses out-of-repository links", async () => {
  const card = {
    ...stopCard,
    rerunUrl: "https://github.com/o/storage-other/actions/runs/9",
    revertUrl: "https://github.com/o/storage/../other/pull/118",
  };
  await mount((h) => {
    h.on("thread.phase.read", () => [
      "thread.phase.read-result",
      { ...result(phase(merge, "paused"), mergeWords), raised: { card } },
    ]);
    h.on("thread.phase.hold", () => refuse("This stop is no longer current."));
    h.on("thread.phase.end", () => ["thread.phase.changed", { threadId: "t1", phaseId: "p1" }]);
  });
  const stop = strip()?.querySelector<HTMLElement>('[data-phase-card="stop"]');
  expect(all(".thread-card-link", stop ?? container).map((b) => b.textContent)).toEqual([
    "CI run ↗",
  ]);
  expect(lines(stop ?? null)[1]).toBe(
    "Failed job: Deploy, timed out after 30 min waiting for the environment. Nothing more is sent. How many wait was not read.",
  );
  await click(button("Hold storage, carry on", stop ?? container));
  expect(stop?.querySelector('.thread-card-refusal[role="status"]')?.textContent).toBe(
    "This stop is no longer current.",
  );
  expect(button("Hold storage, carry on", stop ?? container)?.disabled).toBe(false);
  await click(button("End rollout", stop ?? container));
  expect(stop?.querySelector('.thread-card-refusal[role="status"]')?.textContent).toBe(
    "This rollout reply did not match the card.",
  );
});

it("puts a live Approve, Decline or way only in the rollout thread's strip", async () => {
  const live =
    /^(Approve|Decline)\b|^Hold |^End rollout$|^Move to |^Finish |^Keep waiting$|^Read again$/;
  await mount((h) =>
    h.on("thread.phase.read", () => ["thread.phase.read-result", result(phase(deliver))]),
  );
  await act(async () => {
    threadStore.setState({ phaseCards: { t1: raisedCards } });
  });
  const found = all("button").filter((b) =>
    live.test(b.getAttribute("aria-label") ?? b.textContent ?? ""),
  );
  expect(found.length).toBeGreaterThan(0);
  for (const b of found) expect(strip()?.contains(b)).toBe(true);
  for (const hash of [
    "#today",
    "#today/template",
    "#today/forks",
    "#service/partition",
    "#settings",
  ]) {
    await act(async () => {
      window.location.hash = hash;
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(
      all("button").filter((b) => live.test(b.getAttribute("aria-label") ?? b.textContent ?? "")),
    ).toEqual([]);
  }
});

it("leaves the window unchanged with the flag off, single-fork cards included", async () => {
  await mount((h) => {
    h.flag(false);
    h.on("thread.phase.read", () => refuse("Rollout phases are disabled."));
  });
  await act(async () =>
    host.events([
      { threadId: "t1", sequence: 1, at: 1, type: "thread.created", thread: { scope: "template" } },
      {
        threadId: "t1",
        sequence: 2,
        at: 2,
        type: "card.raised",
        card: {
          id: "c1",
          threadId: "t1",
          tool: "sync_template",
          tier: "change",
          target: { repo: "o/partition", label: "partition" },
          args: {},
          bindings: [],
          state: "pending",
        },
      },
    ]),
  );
  expect(host.sent("thread.phase.read")).toEqual([]);
  expect(strip()).toBeNull();
  expect(all('[data-card="c1"] button').map(({ textContent }) => textContent)).toEqual([
    "Decline",
    "Run",
  ]);
  expect(threadStore.getState().phases.t1?.read).toBeUndefined();
});

it("sends nothing when the card's words changed under the same id, and leaves the new card", async () => {
  const book = phaseBook(deliver);
  await mount((h) => {
    h.on("thread.phase.read", book.read);
    h.on("thread.phase.decide", () => ["thread.phase.changed", { threadId: "t1", phaseId: "p1" }]);
  });
  const painted = button("Approve Start delivery of 3fa9c21");
  const later = { at: "2026-12-23T03:00:00.000Z", quietFrom: "2026-12-23T02:30:00.000Z" };
  await act(async () => {
    if (book.kept[0]) book.kept[0].words = { ...words, sync: later, revision: "r2" };
    host.events([changed(1, "p1")]);
    expect(threadStore.getState().phases.t1?.read?.words?.revision).toBe("r2");
    painted?.click();
  });
  expect(host.sent("thread.phase.decide")).toEqual([]);
  expect(strip()?.querySelector(".phase-notice")?.textContent).toBe(
    "Not approved. What this card covers changed since it was drawn.",
  );
  expect(lines(strip()).join("\n")).toContain(dayClock(later.at));
  await click(button("Approve Start delivery of 3fa9c21"));
  expect(host.sent("thread.phase.decide").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", phaseId: "p1", confirmation: "", revision: "r2" },
  ]);
});

it("never says all at once while an order edge holds a fork in the card", () => {
  const two = { ...deliver, targets: deliver.targets.slice(0, 2) };
  const three = { ...deliver, targets: deliver.targets.slice(0, 3) };
  const free = { deploys: true, cap: null, after: [], outside: [] };
  const storage = [{ service: "storage", after: ["partition"] }];
  expect(
    [
      orderLine(three, free),
      orderLine(three, { ...free, deploys: false, cap: 5 }),
      orderLine(three, { ...free, after: storage }),
      orderLine(two, { ...free, deploys: false, after: storage }),
      orderLine(three, {
        ...free,
        after: storage,
        outside: ["partition", "indexer"].map((service) => ({ service, after: ["unit"] })),
      }),
      orderLine(three, { ...free, outside: [{ service: "indexer", after: ["unit"] }] }),
      orderLine(three, { ...free, first: "partition" }),
      orderLine(three, { ...free, first: "partition", after: storage }),
      orderLine(two, { ...free, first: "partition", after: storage }),
      orderLine(three, {
        ...free,
        after: storage,
        outside: [{ service: "indexer", after: ["unit"] }],
      }),
      orderLine(deliver, {
        ...free,
        first: "partition",
        after: storage,
        outside: [{ service: "indexer", after: ["unit"] }],
      }),
      orderLine(three, { ...free, cap: 2, after: storage }),
      orderLine(two, { ...free, cap: 2, outside: [{ service: "storage", after: ["unit"] }] }),
      orderLine(three, {
        ...free,
        first: "partition",
        outside: [{ service: "partition", after: ["unit"] }],
      }),
    ].map((line) => line.replace(/, which is not in this delivery\./g, ".")),
  ).toEqual([
    "All at once.",
    "All at once.",
    "storage after partition, the rest at once.",
    "storage after partition, the rest at once.",
    "storage after partition. partition and indexer wait for unit.",
    "indexer waits for unit. The rest at once.",
    "partition first, alone. Then all at once.",
    "partition first, alone. Then storage after partition, the rest at once.",
    "partition first, alone. Then storage after partition.",
    "storage after partition. indexer waits for unit. The rest at once.",
    "partition first, alone. Then storage after partition. indexer waits for unit. The rest at once.",
    "Up to 2 at a time, storage after partition.",
    "Up to 2 at a time. storage waits for unit.",
    "partition first, alone. partition waits for unit. The rest at once.",
  ]);
});

type PlannedOrder = Exclude<PhaseWords["order"], "not-read">;
type Plan = {
  send: { service: string }[];
  waiting: {
    target: { service: string };
    reason: { code: string; forks?: string[] };
    retire?: unknown;
  }[];
  order: PlannedOrder | "not-read";
};
type PlannerModule = { planRolloutPhase(input: unknown): Plan };

it("says only what the planner does, over every small uncapped and capped plan", async () => {
  const { planRolloutPhase } = await import(
    /* @vite-ignore */ "../../../../packages/core/src/model/phase-plan.js" as string
  ).then((module) => module as PlannerModule);
  const now = new Date("2026-12-20T14:00:00Z");
  const at = (min: number) => new Date(now.getTime() + min * 60_000).toISOString();
  const target = { sha: "target", at: at(-3_000), label: "v2" };
  const opened = at(-60);
  const mergedAt = at(-40);
  const settledAt = at(-25);
  const cell = { text: "", tone: "idle" };
  const borrow = (deploys: boolean) => ({
    pr: deploys,
    merge: false,
    run: false,
    proved: { pr: true, merge: true, run: true },
  });
  const fork = (service: string, deploys: boolean, through: boolean) => {
    const merged = {
      at: mergedAt,
      number: 31,
      url: `https://x/${service}/31`,
      sha: `m-${service}`,
    };
    const settle = { state: "settled", how: "green", at: settledAt };
    return {
      service,
      repo: `o/${service}`,
      carries: false,
      onTarget: false,
      validation: cell,
      review: cell,
      merge: cell,
      main: cell,
      stage: "Deliver",
      ready: false,
      borrow: borrow(deploys),
      release: "absent",
      gates: [],
      heldBy: [],
      mergeHolds: [],
      released: false,
      unread: false,
      ...(through ? { settle } : {}),
      phaseEvidence: {
        mainMarker: through ? target.sha : "older",
        prsRead: true,
        sync: "idle",
        autoMerge: false,
        past: through
          ? [
              {
                ...merged,
                mergedAt: merged.at,
                title: "Sync Template",
                head: "template-sync/rollout",
                base: "main",
                createdAt: opened,
              },
            ]
          : [],
        ...(through ? { latestMerge: merged, latestSettlement: settle, nextSync: "nothing" } : {}),
      },
    };
  };
  const all = ["a", "b", "c", "d"];
  let plans = 0;
  const found = new Map<string, string>();
  const cyclic = (edges: ReadonlyMap<string, readonly string[]>) => {
    const left = new Map(edges);
    let removed = true;
    while (removed) {
      removed = false;
      for (const [service, after] of left)
        if (!after.some((before) => left.has(before))) removed = left.delete(service);
    }
    return left.size > 0;
  };
  for (const n of [2, 3, 4]) {
    const card = all.slice(0, n);
    const pairs = card.flatMap((service) =>
      card
        .filter((before) => n < 4 || before !== service)
        .map((before) => [service, before] as const),
    );
    const modes = [
      ...(["inside", "outside"] as const).flatMap((first) =>
        [false, true].flatMap((through) =>
          [null, 1, 2].map((cap) => ({ first, through, cap, deploys: true })),
        ),
      ),
      { first: "none" as const, through: false, cap: null, deploys: false },
    ];
    for (let inside = 0; inside < 1 << pairs.length; inside++) {
      for (let outside = 0; outside < 1 << n; outside++) {
        const edges = new Map<string, string[]>();
        pairs.forEach(([service, before], i) => {
          if (inside & (1 << i)) edges.set(service, [...(edges.get(service) ?? []), before]);
        });
        card.forEach((service, i) => {
          if (outside & (1 << i)) edges.set(service, [...(edges.get(service) ?? []), "x"]);
        });
        if (n === 4 && cyclic(edges)) continue;
        const ordering = [...edges].map(([service, after]) => ({ service, after }));
        for (const { first, through, cap, deploys } of modes) {
          const forks = [
            ...(first === "outside" ? [fork("o", deploys, through)] : []),
            ...card.map((service, i) =>
              fork(service, deploys, i === 0 && first === "inside" && through),
            ),
            fork("x", deploys, false),
          ];
          const plan = planRolloutPhase({
            model: {
              target: { ...target, url: "https://x/target" },
              ordering,
              forks,
              phaseEvidence: {
                history: [target.sha, "older"],
                ahead: {},
                laneLoad: { cap, inflight: [] },
              },
              lanes: { cap, busy: 0, room: cap ?? forks.length, needed: 0, waves: null },
            },
            targetRead: true,
            environment: "free",
            otherRollout: false,
            now,
            schedule: { crons: [] },
            phase: {
              commit: target,
              state: "active",
              kind: "deliver",
              ledger: Object.fromEntries(card.map((service) => [service, { state: "pending" }])),
              targets: card.map((service) => ({ service, repo: `o/${service}` })),
            },
          });
          plans++;
          if (plan.order === "not-read") throw new Error("The order was not read.");
          const order = plan.order;
          const line = orderLine(
            { ...deliver, targets: card.map((service) => ({ service, repo: `o/${service}` })) },
            order,
          );
          const sent = new Set(plan.send.map(({ service }) => service));
          const named = new Set([...order.after, ...order.outside].map(({ service }) => service));
          const lead = order.deploys ? order.first : undefined;
          const why = (service: string) =>
            plan.waiting.find((wait) => wait.target.service === service);
          const done = (service: string) => why(service)?.retire !== undefined;
          const onlyFirst = (service: string) =>
            sent.has(service) || done(service) || (why(service)?.reason.code === "first" && !!lead);
          const unnamed = card.filter((service) => service !== lead && !named.has(service));
          const faults = [
            line.includes("All at once") &&
            card.some((service) => !sent.has(service) && !done(service))
              ? "All at once, but not every fork is sent now"
              : "",
            /the rest at once|then all at once/i.test(line) &&
            (unnamed.length === 0 || unnamed.some((service) => !onlyFirst(service)))
              ? "the rest at once, but a fork it covers waits for more than the first fork"
              : "",
            [...named].some((service) => sent.has(service))
              ? "a fork named as waiting is sent"
              : "",
            card.some((service) => {
              if (sent.has(service) || done(service) || service === lead || named.has(service))
                return false;
              const reason = why(service)?.reason;
              if (cap !== null && reason?.code === "room") return false;
              return !(reason?.code === "first" && reason.forks?.every((f) => line.includes(f)));
            })
              ? "a waiting fork goes unnamed"
              : "",
          ].filter(Boolean);
          for (const fault of faults)
            if (!found.has(fault))
              found.set(
                fault,
                `${line} | ${JSON.stringify({ n, ordering, first, through, cap, send: [...sent] })}`,
              );
        }
      }
    }
  }
  expect(plans).toBe(167_024);
  expect(Object.fromEntries(found)).toEqual({});
});

it("lets a hello's read free only the decision that was in flight at hello", () => {
  const port = storeOnPort();
  port.store.getState().readPhase("t1");
  port.answer(port.reads()[0], result(phase(deliver)));
  port.hello();
  const refresh = port.reads().at(-1);
  port.store.getState().decidePhase("t1", "p1", "approve", "", "r1");
  const token = port.store.getState().phases.t1?.sending;
  expect(token).toBeDefined();
  port.answer(refresh, result(phase(deliver)));
  expect(port.store.getState().phases.t1?.sending).toBe(token);
});

it("sends no phase read while the host's thread list says phases are off, and starts again after a restart with them on", async () => {
  const book = phaseBook(deliver);
  await mount((h) => {
    h.flag(false);
    h.on("thread.phase.read", book.read);
  });
  await act(async () => host.events([changed(1, "p1")]));
  expect(host.sent("thread.phase.read")).toEqual([]);
  expect(strip()).toBeNull();
  host.flag(true);
  await hello();
  expect(host.sent("thread.phase.read")).toHaveLength(1);
  expect(button("Approve Start delivery of 3fa9c21")).toBeDefined();
  host.flag(false);
  await hello();
  expect(host.sent("thread.phase.read")).toHaveLength(1);
  expect(strip()).toBeNull();
});

it("approves only where a press began and ended on the drawn revision with Approve enabled, never on a second click or a held Enter or Space", async () => {
  const book = phaseBook(merge, mergeWords);
  await mount((h) => {
    h.on("thread.phase.read", book.read);
    let refused = false;
    h.on("thread.phase.decide", () => {
      if (refused) return ["thread.phase.changed", { threadId: "t1", phaseId: "p2" }];
      refused = true;
      return refuse("GitHub was not read. Try again after a read.");
    });
  });
  const field = container.querySelector<HTMLInputElement>(".phase-confirm input");
  if (!field) throw new Error("No field");
  await act(async () => field.focus());
  await type(field, "merge 2");
  expect(document.activeElement).toBe(field);
  const pressed = button("Approve Start merging 3fa9c21");
  if (!pressed) throw new Error("No Approve");
  const mouse = (target: HTMLElement, type: string, detail = 1) =>
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail }));
  await act(async () => {
    pressed.focus();
    mouse(pressed, "mousedown");
  });
  await act(async () => {
    if (book.kept[0]) book.kept[0].words = { ...mergeWords, revision: "r2" };
    host.events([changed(1, "p2")]);
  });
  const drawn = button("Approve Start merging 3fa9c21");
  if (!drawn) throw new Error("No Approve");
  await act(async () => {
    mouse(drawn, "mouseup");
    if (drawn === pressed && drawn.isConnected) mouse(drawn, "click");
  });
  expect(host.sent("thread.phase.decide")).toEqual([]);
  expect(document.activeElement).toBe(drawn);
  expect(container.querySelector<HTMLInputElement>(".phase-confirm input")?.value).toBe("merge 2");
  await act(async () => {
    mouse(drawn, "click", 2);
    field.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true }),
    );
  });
  for (const key of ["Enter", " "]) {
    const held = new KeyboardEvent("keydown", {
      key,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => drawn.dispatchEvent(held));
    expect(held.defaultPrevented).toBe(true);
  }
  expect(host.sent("thread.phase.decide")).toEqual([]);
  host.later();
  await click(drawn);
  const decided = () => host.sent("thread.phase.decide").map(({ payload }) => payload);
  const once = { threadId: "t1", phaseId: "p2", confirmation: "merge 2", revision: "r2" };
  expect(decided()).toEqual([once]);
  const busy = button("Approve Start merging 3fa9c21");
  if (!busy) throw new Error("No Approve");
  expect(busy.getAttribute("aria-disabled")).toBe("true");
  await act(async () => {
    busy.focus();
    mouse(busy, "mousedown");
  });
  await host.flush();
  const ready = button("Approve Start merging 3fa9c21");
  if (!ready) throw new Error("No Approve");
  expect(ready.getAttribute("aria-disabled")).toBe("false");
  await act(async () => {
    mouse(ready, "mouseup");
    if (ready === busy && ready.isConnected) mouse(ready, "click");
  });
  expect(decided()).toEqual([once]);
  expect(document.activeElement).toBe(ready);
  await click(ready);
  expect(decided()).toEqual([once, once]);
});

it("reads a thread watched between a hello and the first list, and clears every phase view when a list says phases are off", () => {
  const port = storeOnPort();
  const list = (on: boolean) =>
    port.receive({
      id: "list",
      kind: "response",
      type: "threads.result",
      payload: { threads: [], ...(on ? { phases: true } : {}) },
    } as Omit<Message, "version">);
  const restart = () =>
    port.receive({ id: "h", kind: "event", type: "host.hello", payload: { pid: 3 } } as Omit<
      Message,
      "version"
    >);
  restart();
  port.store.getState().readPhase("t1");
  expect(port.reads()).toEqual([]);
  list(true);
  expect(port.reads().map(({ payload }) => payload)).toEqual([{ threadId: "t1" }]);
  port.answer(port.reads()[0], result(phase(deliver)));
  port.store.getState().decidePhase("t1", "p0", "approve", "", "r1");
  expect(port.store.getState().phases.t1?.notice).toBeDefined();
  restart();
  list(false);
  expect(port.store.getState().phases).toEqual({});
});

it("sends a status line's verb once, with the phase only where the verb takes one, and says a refusal", () => {
  const calls: {
    type: string;
    payload: unknown;
    then?: ((message: Message) => void) | undefined;
    id?: string;
  }[] = [];
  let state = {
    phases: {},
    phaseCards: {},
    phaseAsks: {},
    phaseSteps: {},
  } as unknown as PhaseState;
  const phases = phaseActions(
    () => state,
    (change) => {
      state = { ...state, ...change(state) };
    },
    (type, payload, then, _serial, id) => {
      calls.push({ type, payload, then, ...(id ? { id } : {}) });
    },
  );
  phases.listed(true);
  const reply = (call: (typeof calls)[number] | undefined, type: string, payload: unknown) =>
    call?.then?.({
      version: PROTOCOL_VERSION,
      id: call.id ?? "",
      kind: "response",
      type,
      payload,
    } as Message);
  const steps = () => calls.filter(({ type }) => type !== "thread.phase.read");

  phases.actions.stepPhase("t1", "deliver", undefined);
  phases.actions.stepPhase("t1", "pause", "p1");
  expect(steps().map(({ type, payload }) => [type, payload])).toEqual([
    ["thread.phase.deliver", { threadId: "t1" }],
  ]);
  expect(state.phaseSteps.t1?.state).toBe("deciding");
  reply(steps()[0], "thread.phase.changed", { threadId: "t1", phaseId: "p1" });
  expect(state.phaseSteps.t1).toBeUndefined();
  expect(calls.at(-1)?.type).toBe("thread.phase.read");

  phases.actions.stepPhase("t1", "end", undefined);
  expect(steps()).toHaveLength(1);
  phases.actions.stepPhase("t1", "end", "p1");
  expect(steps().at(-1)?.payload).toEqual({ threadId: "t1", phaseId: "p1", confirmation: "" });
  reply(steps().at(-1), "error", { code: "refused", message: "A stop remains." });
  expect(state.phaseSteps.t1).toEqual({ state: "refused", reason: "A stop remains." });
});
