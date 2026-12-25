// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import {
  type Card,
  type Message,
  PROTOCOL_VERSION,
  rolloutCardTarget,
  type ThreadRollouts,
  type ThreadWireEvent,
} from "@spi-code/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { Shell } from "../app/Shell.js";
import { watchStore } from "../store/watch.js";
import { fixtureLoader, hostMessage, installSpi } from "../test-utils/harness.js";
import { bindingLine, threadCards } from "./cards.js";
import { createThreadStore, type ThreadSummary, threadStore } from "./store.js";

type Request = Extract<Message, { kind: "request" }>;
type Decided = Extract<Message, { type: "thread.card.decided" }>["payload"];

const card = (id: string, state: Card["state"], outcome?: Card["outcome"]): Card => ({
  id,
  threadId: "t1",
  tool: "sync_template",
  tier: "change",
  target: { repo: "danielscholl-osdu/partition", label: "partition" },
  args: {},
  bindings: [
    { name: "templateMain", value: "4e1c2a90b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6" },
    { name: "templateTarget", value: "8d04c6e1a2b3c4d5e6f708192a3b4c5d6e7f8091" },
    { name: "workflowRef", value: "main" },
    { name: "noActiveRun", value: true },
    { name: "notMirror", value: true },
    { name: "laneRoom", value: "checked on approval" },
  ],
  state,
  ...(outcome ? { outcome } : {}),
});
const at = (sequence: number) => ({ threadId: "t1", sequence, at: sequence });
const raised = (sequence: number, value: Card): ThreadWireEvent => ({
  ...at(sequence),
  type: "card.raised",
  card: value,
});
const moved = (sequence: number, value: Card): ThreadWireEvent => ({
  ...at(sequence),
  type: "card.state",
  card: value,
});
const eventsMessage = (events: ThreadWireEvent[]) =>
  hostMessage({
    version: PROTOCOL_VERSION,
    id: "sub",
    kind: "event",
    type: "thread.events",
    payload: { threadId: "t1", events },
  });

it("reduces card.raised and card.state to one card per id at its latest state, with no turn running", () => {
  const posted: Request[] = [];
  const store = createThreadStore((message) => posted.push(message as Request));
  store
    .getState()
    .receive(
      eventsMessage([
        { ...at(1), type: "thread.created", thread: { scope: "partition" } },
        raised(2, card("c1", "pending")),
        raised(3, card("c2", "pending")),
        moved(4, card("c1", "approved")),
        moved(5, card("c1", "executing")),
      ]),
    );
  store
    .getState()
    .receive(
      eventsMessage([
        moved(6, card("c1", "applied", { runUrl: "https://github.com/o/r/actions/runs/7" })),
        moved(7, card("c2", "declined")),
      ]),
    );

  expect(
    threadCards(store.getState().events.t1 ?? []).map(({ card: { id, state }, ...at }) => ({
      id,
      state,
      ...at,
    })),
  ).toEqual([
    { id: "c1", state: "applied", raisedAt: 2, decidedAt: 4 },
    { id: "c2", state: "declined", raisedAt: 3, decidedAt: 7 },
  ]);
  expect(posted.filter(({ type }) => type === "threads.list")).toHaveLength(2);
});

it("posts one decide per card while it is on its way, and keeps the host's refusal", () => {
  const posted: Request[] = [];
  const store = createThreadStore((message) => posted.push(message as Request));
  const reply = (payload: Decided) =>
    store.getState().receive(
      hostMessage({
        version: PROTOCOL_VERSION,
        id: posted.at(-1)?.id,
        kind: "response",
        type: "thread.card.decided",
        payload,
      }),
    );
  store.getState().decideCard("t1", "c1", "approve");
  store.getState().decideCard("t1", "c1", "approve");
  const decides = () => posted.filter(({ type }) => type === "thread.card.decide");
  expect(decides().map(({ payload }) => payload)).toEqual([
    { threadId: "t1", cardId: "c1", decision: "approve" },
  ]);
  expect(store.getState().cardDecisions.t1?.c1?.state).toBe("deciding");

  reply({
    threadId: "t1",
    cardId: "c1",
    decided: false,
    reason: "Another card still holds this fork.",
  });
  expect(store.getState().cardDecisions.t1?.c1).toEqual({
    state: "refused",
    reason: "Another card still holds this fork.",
  });

  store.getState().decideCard("t1", "c1", "decline");
  expect(decides()).toHaveLength(2);
  reply({ threadId: "t1", cardId: "c1", decided: true, card: card("c1", "declined") });
  expect(store.getState().cardDecisions.t1?.c1).toBeUndefined();
});

it("drops a decide the host will never answer when it says hello again", () => {
  const posted: Request[] = [];
  const store = createThreadStore((message) => posted.push(message as Request));
  store.getState().decideCard("t1", "c1", "approve");
  store.getState().receive(
    hostMessage({
      version: PROTOCOL_VERSION,
      id: "hello",
      kind: "event",
      type: "host.hello",
      payload: { pid: 2 },
    }),
  );
  expect(store.getState().cardDecisions.t1?.c1).toBeUndefined();
});

/** A host that lists one thread and answers decides as the test says. */
function cardHost(status: ThreadSummary["status"]) {
  let deliver: (message: unknown) => void = () => {};
  const posted: Request[] = [];
  let subscription = "";
  let decide: (request: Extract<Request, { type: "thread.card.decide" }>) => Decided = ({
    payload,
  }) => ({
    threadId: payload.threadId,
    cardId: payload.cardId,
    decided: true,
    card: card(payload.cardId, "declined"),
  });
  const send = (type: string, id: string, payload: unknown, kind = "response") =>
    deliver({ version: PROTOCOL_VERSION, id, kind, type, payload });
  const thread: ThreadSummary = {
    id: "t1",
    thread: {
      scope: "partition",
      title: "Bring partition to the template",
      landsIn: { target: "asking" },
    },
    status,
    sequence: 1,
    updatedAt: 1,
    activeAt: 1,
    settledAt: null,
    unread: false,
  };
  return {
    posted,
    sent: (type: Request["type"]) => posted.filter((request) => request.type === type),
    decideWith(next: typeof decide) {
      decide = next;
    },
    connect(listener: (message: unknown) => void) {
      deliver = listener;
      return () => {};
    },
    events: (events: ThreadWireEvent[]) =>
      send("thread.events", subscription, { threadId: "t1", events }, "event"),
    answer(request: Request) {
      posted.push(request);
      switch (request.type) {
        case "threads.list":
          return send("threads.result", request.id, { threads: [thread] });
        case "thread.subscribe":
          subscription = request.id;
          return;
        case "thread.seen":
          return send("thread.seen.result", request.id, { threadId: "t1" });
        case "thread.approval":
          return send("thread.approval.result", request.id, {
            threadId: "t1",
            approvalId: request.payload.approvalId,
            decided: true,
          });
        case "thread.card.decide":
          return send("thread.card.decided", request.id, decide(request));
        default:
          return;
      }
    },
  };
}

const loadFixture = fixtureLoader(readFixture);
const initialThreads = threadStore.getState();
let host: ReturnType<typeof cardHost>;
let harness: ReturnType<typeof installSpi>;
let root: Root;
let container: HTMLDivElement;

async function mount(status: ThreadSummary["status"]) {
  host = cardHost(status);
  harness = installSpi({
    onMessage: host.connect,
    postMessage: (message) => host.answer(message as Request),
  });
  threadStore.setState(initialThreads, true);
  const body = loadFixture("snapshot-1106.json");
  watchStore.setState({ snapshot: { cursor: body.cursor, body }, setup: null });
  window.location.hash = "#thread/t1";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Shell />));
  await act(async () =>
    threadStore.getState().receive(
      hostMessage({
        version: PROTOCOL_VERSION,
        id: "hello",
        kind: "event",
        type: "host.hello",
        payload: { pid: 1 },
      }),
    ),
  );
}

beforeEach(() => {
  container = document.createElement("div");
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container.remove();
  harness?.restore();
});

const all = (selector: string, within: ParentNode = container) => [
  ...within.querySelectorAll<HTMLElement>(selector),
];
const named = (pattern: RegExp, within: ParentNode = container) =>
  all("button", within).filter((button) =>
    pattern.test(button.getAttribute("aria-label") ?? button.textContent ?? ""),
  );
const asks = () => all(".thread-ask");
const inAsk = (ask: HTMLElement | undefined, name: string) =>
  ask && all("button", ask).find(({ textContent }) => textContent === name);
const click = (element: HTMLElement | undefined) =>
  act(async () => {
    if (!element) throw new Error("Nothing to click");
    element.click();
  });

it("replaces rollout cards in the timeline and sends each decision to the owner", async () => {
  await mount("Open");
  const local = card("local", "applied");
  const remote = { ...card("remote", "pending"), tool: "merge_pr", threadId: "t2" };
  const target = rolloutCardTarget(local);
  if (!target) throw new Error("No target in the fixture.");
  const rollout: ThreadRollouts = {
    threadId: "t1",
    merge: true,
    sync: true,
    boards: [
      {
        target,
        cardIds: [local.id],
        laneRoom: "not read",
        rows: [
          {
            group: "Waiting for you",
            service: "partition",
            repo: remote.target.repo,
            card: remote,
          },
        ],
      },
    ],
  };
  const publish = () =>
    threadStore.getState().receive(
      hostMessage({
        version: PROTOCOL_VERSION,
        id: "sub",
        kind: "event",
        type: "thread.rollouts",
        payload: rollout,
      }),
    );
  await act(async () => {
    host.events([
      { ...at(1), type: "thread.created", thread: { scope: "partition" } },
      raised(2, { ...local, state: "pending" }),
      moved(3, local),
    ]);
    publish();
  });
  expect(all(".rollout-board")).toHaveLength(1);
  expect(all('[data-card="local"]')).toEqual([]);
  await click(named(/^Decline merge_pr on /)[0]);
  expect(host.sent("thread.card.decide").map(({ payload }) => payload)).toEqual([
    { threadId: "t2", cardId: "remote", decision: "decline" },
  ]);
  const row = rollout.boards[0]?.rows[0];
  if (!row) throw new Error("No rollout row.");
  row.action = "merge";
  row.group = "Ready to merge";
  row.pr = { number: 94, url: "https://github.com/danielscholl-osdu/partition/pull/94" };
  delete row.card;
  rollout.merge = false;
  await act(async () => publish());
  expect(named(/^Merge partition$/u)).toHaveLength(0);
  rollout.merge = true;
  rollout.fork = "danielscholl-osdu/legal";
  await act(async () => publish());
  expect(named(/^Merge partition$/u)).toHaveLength(0);
  rollout.fork = "danielscholl-osdu/partition";
  await act(async () => publish());
  await click(named(/^Merge partition$/u)[0]);
  expect(host.sent("thread.send").map(({ payload }) => payload)).toMatchObject([
    { threadId: "t1", message: { prompt: "Merge the template PR on partition (#94)." } },
  ]);
  expect(host.sent("thread.card.decide")).toHaveLength(1);
});

it.each(["rollout board", "composer"])("declines a waiting card from the %s", async (place) => {
  await mount("Open");
  const waiting = card("waiting", "waiting", { reason: "lanes not read since never" });
  const target = rolloutCardTarget(waiting);
  if (!target) throw new Error("No target in the fixture.");
  await act(async () => {
    host.events([
      { ...at(1), type: "thread.created", thread: { scope: "partition" } },
      raised(2, { ...waiting, state: "pending" }),
      moved(3, waiting),
    ]);
    if (place === "rollout board")
      threadStore.getState().receive(
        hostMessage({
          version: PROTOCOL_VERSION,
          id: "sub",
          kind: "event",
          type: "thread.rollouts",
          payload: {
            threadId: "t1",
            merge: true,
            sync: true,
            boards: [
              {
                target,
                cardIds: [waiting.id],
                laneRoom: "not read",
                rows: [
                  {
                    group: "Running",
                    service: "partition",
                    repo: waiting.target.repo,
                    card: waiting,
                  },
                ],
              },
            ],
          },
        }),
      );
  });

  const actions =
    place === "rollout board"
      ? named(/^(Approve|Decline) sync_template on partition$/)
      : asks().flatMap((ask) => all("button", ask));
  expect(actions.map((button) => button.textContent)).toEqual(["Decline"]);
  expect(asks()).toHaveLength(place === "rollout board" ? 0 : 1);
  await click(actions[0]);
  expect(host.sent("thread.card.decide").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", cardId: waiting.id, decision: "decline" },
  ]);
});

it("decides an Act card only in its thread's composer, beside native edit approvals", async () => {
  await mount("Waiting on you");
  await act(async () =>
    host.events([
      { ...at(1), type: "thread.created", thread: { scope: "partition" } },
      { ...at(2), type: "message.sent", messageId: "m1", message: { prompt: "Sync it." } },
      { ...at(3), type: "turn.started", turnId: "u1", messageId: "m1" },
      {
        ...at(4),
        type: "approval.requested",
        turnId: "u1",
        approvalId: "a1",
        kind: "write",
        detail: "Edit README.md",
        path: "README.md",
        diff: "+ one line",
      },
      raised(5, card("c1", "pending")),
      raised(6, { ...card("c2", "pending"), target: { repo: "o/legal", label: "legal" } }),
    ]),
  );

  expect(asks().map((ask) => ask.querySelector("b")?.textContent)).toEqual([
    "Edit README.md?",
    "Run Sync Template on partition?",
    "Run Sync Template on legal?",
  ]);
  const [edit, first] = asks();
  for (const ask of asks()) expect(ask.closest(".thread-dock")).not.toBeNull();
  expect(first?.querySelector(".thread-ask-facts")?.getAttribute("title")).toBe(
    "Binds template main 4e1c2a9 · template target 8d04c6e · on main · no Sync Template running · not a mirror · lane room checked on approval · one call",
  );
  const elsewhere = [".thread-timeline", "#app-sidebar", "#thread-card"].flatMap((place) =>
    all(`${place} button`).filter(({ textContent }) =>
      /^(?:Approve|Decline|Run|Apply edit)$/u.test(textContent ?? ""),
    ),
  );
  expect(elsewhere).toEqual([]);

  await click(inAsk(edit, "Apply edit"));
  expect(host.sent("thread.approval").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", turnId: "u1", approvalId: "a1", approved: true },
  ]);

  host.decideWith(({ payload }) => ({
    threadId: payload.threadId,
    cardId: payload.cardId,
    decided: false,
    reason: "Another card still holds this fork.",
  }));
  await click(inAsk(first, "Run"));
  expect(host.sent("thread.card.decide").map(({ payload }) => payload)).toEqual([
    { threadId: "t1", cardId: "c1", decision: "approve" },
  ]);
  expect(first?.querySelector(".thread-ask-refused")?.textContent).toBe(
    "Another card still holds this fork.",
  );
  expect((inAsk(first, "Decline") as HTMLButtonElement).disabled).toBe(false);

  host.decideWith(({ payload }) => ({
    threadId: payload.threadId,
    cardId: payload.cardId,
    decided: true,
    card: card("c1", "declined"),
  }));
  await click(inAsk(first, "Decline"));
  await act(async () => host.events([moved(7, card("c1", "declined"))]));
  expect(asks().flatMap(({ dataset }) => dataset.card ?? [])).toEqual(["c2"]);
  expect(all(".thread-receipt").map(({ textContent }) => textContent)).toEqual([
    expect.stringMatching(/^You declined Sync Template on partition/u),
  ]);
});

it("shows a waiting thread's card state, not its decision, on the service's Threads tab", async () => {
  await mount("Waiting on you");
  await act(async () =>
    host.events([
      { ...at(1), type: "thread.created", thread: { scope: "partition" } },
      raised(2, card("c1", "pending")),
    ]),
  );
  expect(asks()).toHaveLength(1);
  await act(async () => {
    window.location.hash = "#service/partition";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  await click(
    container.querySelector<HTMLElement>('[role="tab"][data-tab="threads"]') ?? undefined,
  );
  expect(all("[data-service-thread]").map((row) => row.textContent)).toEqual([
    expect.stringContaining("Bring partition to the template"),
  ]);
  expect(named(/^(?:Approve|Decline|Run)\b/)).toEqual([]);
});

it("draws each decided state's result apart from the workflow's own result", async () => {
  await mount("Open");
  const run = "https://github.com/danielscholl-osdu/partition/actions/runs/7718";
  const other = "https://github.com/danielscholl-osdu/partition/actions/runs/7720";
  await act(async () =>
    host.events([
      { ...at(1), type: "thread.created", thread: { scope: "partition" } },
      raised(2, card("applied", "pending")),
      moved(3, card("applied", "applied", { runUrl: run, workflowResult: "failure" })),
      raised(4, card("unknown", "pending")),
      moved(
        5,
        card("unknown", "unknown", {
          reason: "Executor stopped while sending.",
          lookup: { candidates: [{ url: other, actor: 1 }] },
        }),
      ),
      raised(6, card("bound", "pending")),
      moved(
        7,
        card("bound", "binding failed", { reason: "template main moved 4e1c2a9 to 8d04c6e" }),
      ),
    ]),
  );
  const rows = all(".thread-receipt").map((row) => row.textContent);
  expect(rows).toEqual([
    expect.stringMatching(/^You approved Sync Template on partitionDetailsFailed · /u),
    "You approved Sync Template on partitionDetailsOutcome not known",
    "You approved Sync Template on partitionDetailsBinding failed",
  ]);
  for (const details of named(/^Details$/)) await click(details);
  expect(all(".thread-receipt-detail").map((row) => row.textContent)).toEqual([
    "Runrun 7718Workflowfailure",
    "Executor stopped while sending.Candidate runrun 7720",
    "template main moved 4e1c2a9 to 8d04c6eNothing was sent.",
  ]);
  await click(named(/^run 7718$/)[0]);
  expect(harness.spi.openExternal).toHaveBeenCalledWith(run);
  expect(asks()).toEqual([]);
});

it("names a binding the window has no words for by its own name, and never drops it", () => {
  const line = bindingLine({
    ...card("c1", "pending"),
    bindings: [
      { name: "forkHeadSHA", value: "4e1c2a90b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6" },
      { name: "noActiveRun", value: false },
      { name: "max_wave", value: 3 },
      { name: "laneRoom", value: { borrowed: 1 } },
    ],
  });
  expect(line).toBe(
    'Binds fork head SHA 4e1c2a9 · no active run false · max wave 3 · lane room {"borrowed":1} · one call',
  );
});

it("says a card is dispatching until it has a receipt, and never calls an unknown card's receipt sent", async () => {
  await mount("Open");
  const run = "https://github.com/danielscholl-osdu/partition/actions/runs/7718";
  await act(async () =>
    host.events([
      { ...at(1), type: "thread.created", thread: { scope: "partition" } },
      raised(2, card("dispatching", "pending")),
      moved(3, card("dispatching", "executing")),
      raised(4, card("sent", "pending")),
      moved(5, card("sent", "executing", { runUrl: run })),
      raised(6, card("rejected", "pending")),
      moved(
        7,
        card("rejected", "unknown", { reason: "The run's actor is not the token.", runUrl: run }),
      ),
    ]),
  );
  expect(all(".thread-receipt-end").map((row) => row.textContent)).toEqual([
    "Not confirmed yet",
    "Not confirmed yet",
    "Outcome not known",
  ]);
  for (const details of named(/^Details$/)) await click(details);
  expect(all(".thread-receipt-detail").map((row) => row.textContent)).toEqual([
    "Dispatching…",
    "Sent. Waiting to confirm its run.Runrun 7718",
    "The run's actor is not the token.Unverified receiptrun 7718",
  ]);
});
