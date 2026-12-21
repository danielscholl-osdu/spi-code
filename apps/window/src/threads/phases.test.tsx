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
import { afterEach, expect, it } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { Shell } from "../app/Shell.js";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, installSpi } from "../test-utils/harness.js";
import { dayClock } from "../time.js";
import type { NewerCard, RaisedPhaseCard, StopCard } from "./phases.js";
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
  },
  now: 1,
  wait: 3,
  takes: "not-read",
  sync,
  leftOut: [
    {
      service: "unit",
      reason:
        "its main is already on 3fa9c21, and Sync Template refuses a current fork even when the next sync would stage it",
    },
  ],
};
const mergeWords: PhaseWords = {
  ...words,
  leftOut: [{ service: "legal", reason: "review required" }],
};
const unread: PhaseWords = {
  order: "not-read",
  now: "not-read",
  wait: "not-read",
  takes: "not-read",
  sync: "not-read",
  leftOut: [],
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
  id: "s1",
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
  const answers: Partial<Record<Request["type"], (request: Request) => [string, unknown]>> = {};
  const held: (() => void)[] = [];
  let later = false;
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
    on(type: Request["type"], answer: (request: Request) => [string, unknown]) {
      answers[type] = answer;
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
        const [type, payload] = custom(request);
        if (later && request.type !== "thread.phase.read") {
          held.push(() => send(type, request.id, payload));
          return;
        }
        return send(type, request.id, payload);
      }
      switch (request.type) {
        case "threads.list":
          return send("threads.result", request.id, { threads: [thread] });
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
const refuse = (message: string): [string, unknown] => [
  "error",
  { code: "phase_refused", message },
];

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

it("learns the phase from the journal and reads it again after a reload and a host restart", () => {
  const posted: Request[] = [];
  const replies = new Map<string, PhaseReadResult>();
  let store = createThreadStore((message) => {
    posted.push(message as Request);
  });
  const answerReads = () => {
    for (const request of posted.filter(({ type }) => type === "thread.phase.read")) {
      if (replies.has(request.id)) continue;
      const value = result(phase(deliver, posted.length > 3 ? "active" : "not-approved"));
      replies.set(request.id, value);
      store.getState().receive({
        version: PROTOCOL_VERSION,
        id: request.id,
        kind: "response",
        type: "thread.phase.read-result",
        payload: value,
      });
    }
  };
  const journal = {
    version: PROTOCOL_VERSION,
    id: "sub",
    kind: "event",
    type: "thread.events",
    payload: {
      threadId: "t1",
      events: [changed(1, "p0"), changed(2, "p0", "invalidated"), changed(3, "p1")],
    },
  };
  store.getState().receive(journal);
  const reads = () =>
    posted.filter(({ type }) => type === "thread.phase.read").map(({ payload }) => payload);
  expect(reads()).toEqual([{ threadId: "t1", phaseId: "p1" }]);
  answerReads();
  expect(store.getState().phases.t1?.read?.phase.state).toBe("not-approved");

  posted.length = 0;
  store = createThreadStore((message) => {
    posted.push(message as Request);
  });
  store.getState().receive(journal);
  expect(reads()).toEqual([{ threadId: "t1", phaseId: "p1" }]);

  store.getState().receive({
    version: PROTOCOL_VERSION,
    id: "h",
    kind: "event",
    type: "host.hello",
    payload: { pid: 2 },
  });
  expect(reads()).toEqual([
    { threadId: "t1", phaseId: "p1" },
    { threadId: "t1", phaseId: "p1" },
  ]);
  store.getState().receive({
    version: PROTOCOL_VERSION,
    id: "r",
    kind: "event",
    type: "thread.rollouts",
    payload: { threadId: "t1", merge: false, sync: false, boards: [] },
  });
  expect(reads()).toHaveLength(3);
});

it("keeps a read of an older phase from drawing over the newer one", () => {
  const posted: Request[] = [];
  const store = createThreadStore((message) => {
    posted.push(message as Request);
  });
  const events = (events: ThreadWireEvent[]) =>
    store.getState().receive({
      version: PROTOCOL_VERSION,
      id: "sub",
      kind: "event",
      type: "thread.events",
      payload: { threadId: "t1", events },
    });
  events([changed(1, "p1")]);
  const first = posted.at(-1);
  events([changed(2, "p1", "invalidated"), changed(3, "p3")]);
  store.getState().receive({
    version: PROTOCOL_VERSION,
    id: first?.id,
    kind: "response",
    type: "thread.phase.read-result",
    payload: result(phase(deliver)),
  });
  expect(store.getState().phases.t1).toEqual({ phaseId: "p3" });
});

it("draws Start delivery from the host's words and approves it with one click", async () => {
  await mount((h) => {
    h.on("thread.phase.read", () => ["thread.phase.read-result", result(phase(deliver))]);
    h.on("thread.phase.decide", ({ payload }) => [
      "thread.phase.changed",
      { threadId: "t1", phaseId: (payload as { phaseId: string }).phaseId, card: deliver },
    ]);
  });
  await act(async () => host.events([changed(1, "p1")]));
  expect(lines(strip())).toEqual([
    "Start delivery of 3fa9c21",
    "Open a pull request on 4 forks with Sync Template. partition first, alone. Then up to 5 at a time, search after storage and indexer.",
    "partition, storage, indexer, search.",
    "Left out: unit, its main is already on 3fa9c21, and Sync Template refuses a current fork even when the next sync would stage it",
    "1 now, 3 wait their turn.",
    "Each send first checks that osdu-spi main is still 3fa9c21. Opens them in batches. Does not merge. Skips a fork that already has a pull request on 3fa9c21. Stops at a failure or a newer commit.",
    `How long it takes was not read. The scheduled sync runs ${dayClock(sync.at)}. Nothing is sent from ${dayClock(sync.quietFrom).slice(-5)} until its runs have ended, and a fork without a pull request by then gets one from the sync. Runs while SPI Code is open and awake.`,
  ]);
  const approve = button("Approve Start delivery of 3fa9c21");
  expect(approve?.getAttribute("aria-disabled")).toBe("false");
  host.later();
  await click(approve, 2);
  expect(approve?.getAttribute("aria-disabled")).toBe("true");
  await host.flush();
  expect(host.sent("thread.phase.decide").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", phaseId: "p1", confirmation: "" },
  ]);
});

it("reads unread facts as not read, never as zero", async () => {
  await mount((h) =>
    h.on("thread.phase.read", () => ["thread.phase.read-result", result(phase(deliver), unread)]),
  );
  await act(async () => host.events([changed(1, "p1")]));
  const text = lines(strip());
  expect(text[1]).toBe(
    "Open a pull request on 4 forks with Sync Template. The order was not read.",
  );
  expect(text).toContain("How many go now was not read.");
  expect(text).toContain(
    "How long it takes was not read. When the scheduled sync runs was not read. Runs while SPI Code is open and awake.",
  );
  expect(strip()?.textContent).not.toMatch(/\b0 now\b/);
});

it("starts merging only on the exact phrase, typed into a field that starts empty", async () => {
  await mount((h) =>
    h.on("thread.phase.read", () => ["thread.phase.read-result", result(phase(merge), mergeWords)]),
  );
  await act(async () => host.events([changed(1, "p2")]));
  expect(lines(strip())).toEqual([
    "Start merging 3fa9c21",
    "Merge 2 pull requests. partition #274 first, alone. Then up to 5 at a time, search after storage and indexer.",
    "partition #274, storage #118.",
    "Left out: legal, review required",
    "Each is merged only at the head that was approved, with its checks passed. Each batch waits for the one before it to pass CI on main. Stops at a failure. Never approves. A pull request approved later is not in this merge.",
    `How long it takes was not read. The scheduled sync runs ${dayClock(sync.at)}. Nothing is merged from ${dayClock(sync.quietFrom).slice(-5)} until its runs have ended, and a pull request it rebuilds leaves this merge. Runs while SPI Code is open and awake.`,
    "Type merge 2 to confirm",
  ]);
  const field = container.querySelector<HTMLInputElement>(".phase-confirm input");
  if (!field) throw new Error("No field");
  expect(field.value).toBe("");
  const approve = button("Approve Start merging 3fa9c21");
  const label = container.querySelector(".phase-confirm label");
  for (const text of ["", "Merge 2", "merge  2", " merge 2", "merge 2 ", "merge 3", "merge"]) {
    await type(field, text);
    expect(approve?.getAttribute("aria-disabled")).toBe("true");
    expect(approve?.getAttribute("aria-describedby")).toBe(label?.id);
    await click(approve);
  }
  expect(host.sent("thread.phase.decide")).toEqual([]);
  await type(field, "merge 2");
  expect(approve?.getAttribute("aria-disabled")).toBe("false");
  expect(approve?.hasAttribute("aria-describedby")).toBe(false);
  await click(approve);
  expect(host.sent("thread.phase.decide").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", phaseId: "p2", confirmation: "merge 2" },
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

it("draws a changed card again with the refusal, and keeps a card GitHub could not decide", async () => {
  let state: Phase["state"] = "not-approved";
  let raised = 0;
  await mount((h) => {
    h.on("thread.phase.read", ({ payload }) => {
      const id = (payload as { phaseId: string }).phaseId;
      const card = id === "p1" ? deliver : { ...deliver, id };
      return [
        "thread.phase.read-result",
        result(phase(card, id === "p1" ? state : "not-approved")),
      ];
    });
    h.on("thread.phase.decide", () => {
      state = "void";
      return refuse("The rollout's targets changed. Raise a new start card.");
    });
    h.on("thread.phase.deliver", () => {
      raised += 1;
      return [
        "thread.phase.changed",
        { threadId: "t1", phaseId: "p3", card: { ...deliver, id: "p3" } },
      ];
    });
  });
  await act(async () => host.events([changed(1, "p1")]));
  await click(button("Approve Start delivery of 3fa9c21"));
  expect(raised).toBe(1);
  expect(host.sent("thread.phase.deliver").map(({ payload }) => payload)).toEqual([
    { threadId: "t1" },
  ]);
  const notice = strip()?.querySelector('.phase-notice[role="status"]');
  expect(notice?.textContent).toBe(
    "Not approved. What this card covers changed since it was drawn. It is drawn again below.",
  );
  expect(threadStore.getState().phases.t1?.phaseId).toBe("p3");
  expect(button("Approve Start delivery of 3fa9c21")?.getAttribute("aria-disabled")).toBe("false");

  host.on("thread.phase.decide", () => refuse("GitHub was not read. Try again after a read."));
  await click(button("Approve Start delivery of 3fa9c21"));
  expect(raised).toBe(1);
  expect(
    strip()?.querySelector('.thread-card-refusal[role="status"]:not(.phase-notice)')?.textContent,
  ).toBe("GitHub was not read. Try again after a read.");
  expect(button("Approve Start delivery of 3fa9c21")).toBeDefined();
});

it("says a start was refused because the rollout ended, and what to do", async () => {
  const ended =
    "This rollout was ended. Nothing more is sent from this thread. Plan rollout › on the Template tab opens a new thread that plans only what is left.";
  let state: Phase["state"] = "not-approved";
  await mount((h) => {
    h.on("thread.phase.read", () => ["thread.phase.read-result", result(phase(deliver, state))]);
    h.on("thread.phase.decide", () => {
      state = "void";
      return refuse("The rollout's targets changed. Raise a new start card.");
    });
    h.on("thread.phase.deliver", () => refuse(ended));
  });
  await act(async () => host.events([changed(1, "p1")]));
  await click(button("Approve Start delivery of 3fa9c21"));
  expect(strip()?.querySelector('[role="status"]')?.textContent).toBe(
    `Not approved. What this card covers changed since it was drawn. ${ended}`,
  );
  expect(button("Approve Start delivery of 3fa9c21")).toBeUndefined();
});

it("redraws an approved phase with its ledger from the read, with nothing to decide", async () => {
  const active = phase(deliver, "paused");
  active.targets = active.targets.map((target, i) =>
    i === 0 ? { ...target, state: "applied" } : i === 1 ? { ...target, state: "unknown" } : target,
  );
  await mount((h) => h.on("thread.phase.read", () => ["thread.phase.read-result", result(active)]));
  await act(async () =>
    host.events([changed(1, "p1"), changed(2, "p1", "approved"), changed(3, "p1", "pause")]),
  );
  expect(strip()?.querySelector(".thread-card-state")?.textContent).toBe("Paused");
  expect(all(".phase-ledger li").map((li) => li.textContent)).toEqual([
    "partition: done",
    "storage: sent, result not read",
    "indexer: waiting its turn",
    "search: waiting its turn",
  ]);
  expect(all("button", strip() ?? container)).toEqual([]);
});

it("draws the stop and newer commit cards and sends each way once, even on a double click", async () => {
  await mount((h) => {
    h.on("thread.phase.read", () => [
      "thread.phase.read-result",
      result(phase(merge, "paused"), mergeWords),
    ]);
    for (const type of ["thread.phase.hold", "thread.phase.end", "thread.phase.supersede"] as const)
      h.on(type, () => ["thread.phase.changed", { threadId: "t1", phaseId: "p2" }]);
  });
  await act(async () => {
    host.events([changed(1, "p2")]);
    threadStore.setState({ phaseCards: { t1: raisedCards } });
  });
  const stop = strip()?.querySelector<HTMLElement>('[data-phase-card="stop"]');
  const newerView = strip()?.querySelector<HTMLElement>('[data-phase-card="newer-commit"]');
  if (!stop || !newerView) throw new Error("No stop or newer commit card");
  expect(lines(stop)).toEqual([
    "storage failed CI on main",
    "Failed job: Deploy, timed out after 30 min waiting for the environment. Nothing more is sent. 8 approved pull requests wait.",
    "If a re-run of this merge commit passes on GitHub, the stop clears and merging carries on.",
  ]);
  expect(all(".phase-ways li", stop).map((li) => li.textContent)).toEqual([
    "Hold storage, carry onThe other 7 are merged in their turn. search is not merged, because it waits for storage. storage stays red until it is green on 3fa9c21 or a newer commit takes over.",
    "End rolloutNothing more is sent. Open pull requests stay open on GitHub. To undo storage, use Revert on GitHub.",
  ]);
  expect(all(".thread-card-link", stop).map((b) => b.textContent)).toEqual([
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
  await click(button("Hold storage, carry on", stop), 2);
  expect(button("End rollout", stop)?.disabled).toBe(true);
  await click(button("Move to 8be41d0", newerView), 2);
  await host.flush();
  host.later();
  await click(button("End rollout", newerView), 2);
  await click(button("Finish 3fa9c21 first", newerView), 2);
  await host.flush();
  expect(button("Finish 3fa9c21 first", newerView)?.disabled).toBe(true);
  const ways = host.posted.filter(({ type }) => /^thread\.phase\.(hold|end|supersede)$/.test(type));
  expect(ways.map(({ type, payload }) => [type, payload])).toEqual([
    ["thread.phase.hold", { threadId: "t1", phaseId: "p2", confirmation: "", stopId: "stop1" }],
    ["thread.phase.supersede", { threadId: "t1", phaseId: "p2", confirmation: "" }],
    ["thread.phase.end", { threadId: "t1", phaseId: "p2", confirmation: "" }],
  ]);
  const hold = button("Hold storage, carry on", stop);
  expect(
    document.getElementById(hold?.getAttribute("aria-describedby") ?? "")?.textContent,
  ).toMatch(/^The other 7 are merged/);
});

it("announces a refused way and leaves its card in place", async () => {
  await mount((h) => {
    h.on("thread.phase.read", () => [
      "thread.phase.read-result",
      result(phase(merge, "paused"), mergeWords),
    ]);
    h.on("thread.phase.hold", () => refuse("This stop is no longer current."));
  });
  await act(async () => {
    host.events([changed(1, "p2")]);
    threadStore.setState({ phaseCards: { t1: [{ card: stopCard }] } });
  });
  const stop = strip()?.querySelector<HTMLElement>('[data-phase-card="stop"]');
  expect(lines(stop ?? null)[1]).toBe(
    "Failed job: Deploy, timed out after 30 min waiting for the environment. Nothing more is sent. How many wait was not read.",
  );
  await click(button("Hold storage, carry on", stop ?? container));
  expect(stop?.querySelector('.thread-card-refusal[role="status"]')?.textContent).toBe(
    "This stop is no longer current.",
  );
  expect(button("Hold storage, carry on", stop ?? container)?.disabled).toBe(false);
});

it("puts a live Approve, Decline or way only in the rollout thread's strip", async () => {
  const live =
    /^(Approve|Decline)\b|^Hold |^End rollout$|^Move to |^Finish |^Keep waiting$|^Read again$/;
  await mount((h) =>
    h.on("thread.phase.read", () => ["thread.phase.read-result", result(phase(deliver))]),
  );
  await act(async () => {
    host.events([changed(1, "p1")]);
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
  await mount((h) => h.on("thread.phase.read", () => refuse("Rollout phases are disabled.")));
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
  expect(button("Approve sync_template on partition")).toBeDefined();
  expect(threadStore.getState().phases).toEqual({});
});
