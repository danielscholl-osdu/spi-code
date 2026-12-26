// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { type Message, PROTOCOL_VERSION } from "@spi-code/contracts";
import {
  createToolOutputRedactor,
  ThreadEngine,
  type ThreadEvent,
  type ThreadRuntime,
} from "@spi-code/threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachHostPort } from "../process/port.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import { ThreadRoutes } from "../threads/routes.js";
import { type CardExecutor, CardStore } from "./store.js";

const runUrl = "https://github.com/Azure/search/actions/runs/12";
const tool = "sync_template";
const bindings = [{ name: "ref", value: "main" }];
const input = {
  argv: ["workflow", "run", "sync-template.yml", "-R", "Azure/search", "--ref", "main"],
  bindings,
  accountId: "1234",
};
let directory: string;
let path: string;
let dispose: (() => Promise<void>) | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "spi-act-"));
  path = join(directory, "store.sqlite");
});
afterEach(async () => {
  try {
    await dispose?.();
  } finally {
    dispose = undefined;
    await rm(directory, { recursive: true, force: true });
  }
});

function open(
  run: ThreadRuntime<never>["run"] = async () => {},
  applied?: ConstructorParameters<typeof CardStore>[4],
) {
  const db = openStore(path);
  const engine = new ThreadEngine<never>(db, {
    runtime: { run },
    workspace: { resolve: () => ({ cwd: "." }) },
    context: { prepare: () => ({ instructions: "", attachments: [] }) },
    tools: { offer: () => [] },
  });
  dispose = async () => {
    await engine.shutdown();
    db.close();
  };
  return { db, engine, cards: new CardStore(db, engine, undefined, undefined, applied) };
}

async function reopen(run?: ThreadRuntime<never>["run"]) {
  await dispose?.();
  return open(run);
}

function raise(cards: CardStore, threadId: string, repo = "Azure/search") {
  return cards.raise({
    threadId,
    tool,
    tier: "change",
    target: { repo, label: "Search" },
    args: { ref: "main" },
    bindings,
  });
}

function raised(cards: CardStore, threadId: string, repo?: string) {
  const result = raise(cards, threadId, repo);
  if (!result.raised) throw new Error("Expected a fresh card.");
  return result.card;
}

const approval = (threadId: string, cardId: string) => ({
  threadId,
  cardId,
  decision: "approve" as const,
});
const decline = (threadId: string, cardId: string) => ({
  threadId,
  cardId,
  decision: "decline" as const,
});

function pause() {
  let resume!: () => void;
  const promise = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return { promise, resume };
}

it("commits the card and journal together, including out-of-turn delivery and Waiting on you", async () => {
  const { db, engine, cards } = open();
  const thread = engine.create({ scope: "service:search" });
  const events: ThreadEvent[] = [];
  engine.subscribe(thread, 1, { send: (batch) => events.push(...batch) });
  const rejectJournal = () =>
    db.exec(`
    CREATE TRIGGER reject_card BEFORE INSERT ON thread_engine_journal
    WHEN json_extract(NEW.payload, '$.type') LIKE 'card.%'
    BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END;
  `);
  rejectJournal();
  expect(() => raised(cards, thread)).toThrow("journal unavailable");
  expect(db.prepare("SELECT count(*) AS count FROM act_cards").get()?.count).toBe(0);
  db.exec("DROP TRIGGER reject_card");
  const card = raised(cards, thread);
  expect(engine.activeTurnCount()).toBe(0);
  expect(engine.read(thread).status).toBe("Waiting on you");
  expect(engine.settle(thread)).toBe(false);
  await Promise.resolve();
  expect(events).toEqual([expect.objectContaining({ type: "card.raised", card })]);
  rejectJournal();
  await expect(cards.decide(decline(thread, card.id))).rejects.toThrow("journal unavailable");
  expect(cards.get(card.id)?.state).toBe("pending");
  expect(engine.eventsSince(thread, 1)).toEqual(events);
  db.exec("DROP TRIGGER reject_card");
  await cards.decide(decline(thread, card.id));
  expect(engine.read(thread).status).toBe("Open");
  expect(events.map(({ type }) => type)).toEqual(["card.raised", "card.state"]);
  expect(engine.eventsSince(thread, 1)).toEqual(events);
});

it("gates approve and decline on a pending owned card and runs only one concurrent approval", async () => {
  const { engine, cards } = open();
  const thread = engine.create({ scope: "service:search" });
  const other = engine.create({ scope: "service:search" });
  const card = raised(cards, thread);
  const gate = pause();
  const execute = vi.fn<CardExecutor>(async (_card, writes) => {
    await gate.promise;
    writes.bindingFailed("ref changed");
  });
  cards.register(tool, execute);
  expect(await cards.decide(approval(thread, "unknown"))).toMatchObject({ decided: false });
  const wrongThread = cards.decide(approval(other, card.id));
  expect(execute).not.toHaveBeenCalled();
  expect(await wrongThread).toMatchObject({ decided: false });
  expect(raise(cards, other, "azure/SEARCH")).toEqual({
    raised: false,
    id: card.id,
    state: "pending",
    threadId: thread,
    count: 1,
  });
  const first = cards.decide(approval(thread, card.id));
  expect(cards.get(card.id)?.state).toBe("approved");
  const second = cards.decide(approval(thread, card.id));
  expect(execute).toHaveBeenCalledTimes(1);
  expect(await second).toMatchObject({ decided: false });
  expect(await cards.decide(decline(thread, card.id))).toMatchObject({ decided: false });
  expect(cards.laneCharges()).toEqual([]);
  gate.resume();
  expect(await first).toMatchObject({ decided: true, card: { state: "binding failed" } });
  expect(execute).toHaveBeenCalledTimes(1);
  const next = raised(cards, thread);
  expect(await cards.decide(decline(thread, next.id))).toMatchObject({ decided: true });
  expect(await cards.decide(approval(thread, next.id))).toMatchObject({ decided: false });
  expect(execute).toHaveBeenCalledTimes(1);
  const restarted = await reopen();
  expect(restarted.cards.get(card.id)?.state).toBe("binding failed");
  expect(restarted.cards.get(next.id)?.state).toBe("declined");
});

it("runs a waiting card once across overlapping wakes, and again after a wake that sent nothing", async () => {
  const { engine, cards } = open();
  const threadId = engine.create({ scope: "service:search" });
  const card = raised(cards, threadId);
  const { signal } = new AbortController();
  const reading = pause();
  const sending = pause();
  const execute = vi
    .fn<CardExecutor>(async (_card, writes) => {
      await reading.promise;
      writes.record(input);
      writes.executing();
      await sending.promise;
      writes.attachReceipt({ exitCode: 0, runUrl });
    })
    .mockImplementationOnce((_card, writes) => {
      writes.wait("lane full (1 of 1)");
    })
    .mockRejectedValueOnce(new Error("Bindings not read."));
  cards.register(tool, execute);
  await cards.decide(approval(threadId, card.id));
  await cards.wakeWaiting(signal);
  expect(cards.get(card.id)?.state).toBe("waiting");

  const first = cards.wakeWaiting(signal);
  const second = cards.wakeWaiting(signal);
  reading.resume();
  await vi.waitFor(() => expect(cards.get(card.id)?.state).toBe("executing"));
  await second;
  await cards.wakeWaiting(signal);
  expect(cards.get(card.id)?.state).toBe("executing");
  sending.resume();
  await first;
  expect(cards.get(card.id)).toMatchObject({ state: "executing", outcome: { runUrl } });
  expect(execute).toHaveBeenCalledTimes(3);
});

it.each(["applied", "not applied"] as const)(
  "enforces intent transitions and preserves a closed %s result",
  async (state) => {
    const applied = vi.fn();
    const { engine, cards } = open(undefined, applied);
    const thread = engine.create({ scope: "service:search" });
    const card = raised(cards, thread);
    const result =
      state === "applied"
        ? { state, outcome: { runUrl } }
        : { state, outcome: { reason: "refused" } };
    expect(() => cards.close(card.id, result)).toThrow();
    expect(() => cards.markUnknown(card.id, {})).toThrow();
    const executor = vi.fn<CardExecutor>((_card, writes) => {
      expect(() => writes.executing()).toThrow();
      expect(() => writes.attachReceipt({ exitCode: 0 })).toThrow();
      expect(() => writes.close(result)).toThrow();
      writes.record(input);
      expect(cards.get(card.id)?.state).toBe("approved");
      expect(cards.laneCharges()).toEqual(["azure/search"]);
      expect(() => writes.record(input)).toThrow();
      expect(() => writes.bindingFailed("late")).toThrow();
      expect(() => writes.close(result)).toThrow();
      writes.executing();
      expect(() => writes.executing()).toThrow();
      writes.attachReceipt({ exitCode: state === "applied" ? 0 : 1 });
      expect(() => writes.attachReceipt({ exitCode: 0 })).toThrow();
      writes.markUnknown({ reason: "checking" });
      expect(raise(cards, thread)).toMatchObject({ raised: false, state: "unknown" });
      expect(() => writes.close({ state: "applied", outcome: {} })).toThrow();
      writes.close(result);
      expect(() => writes.close(result)).toThrow();
      expect(() => writes.markUnknown({})).toThrow();
      expect(() => writes.record(input)).toThrow();
    });
    cards.register(tool, executor);
    expect(await cards.decide(approval(thread, card.id))).toMatchObject({ card: result });
    expect(executor.mock.results).toEqual([{ type: "return", value: undefined }]);
    expect(cards.listIntents()).toMatchObject([{ intent: input, closedAs: state }]);
    if (state === "applied") expect(applied).toHaveBeenCalledExactlyOnceWith(cards.get(card.id));
    else expect(applied).not.toHaveBeenCalled();
    const restarted = await reopen();
    expect(restarted.cards.get(card.id)).toMatchObject(result);
    if (state === "applied") {
      expect(restarted.cards.laneCharges()).toEqual(["azure/search"]);
      expect(restarted.cards.updateWorkflowResult(card.id, "failure")).toMatchObject({
        state: "applied",
        outcome: { runUrl, workflowResult: "failure" },
      });
      expect(restarted.cards.releaseLane(card.id, `${runUrl}3`)).toBe(false);
      expect(restarted.cards.releaseLane(card.id, runUrl)).toBe(true);
    }
    expect(restarted.cards.laneCharges()).toEqual([]);
    expect(raised(restarted.cards, thread).id).not.toBe(card.id);
  },
);

it("deduplicates lane charges by fork after an applied card releases its fork hold", async () => {
  const { engine, cards } = open();
  const thread = engine.create({ scope: "service:search" });
  const older = raised(cards, thread);
  cards.register(tool, (card, writes) => {
    writes.record(input);
    writes.executing();
    if (card.id === older.id) writes.close({ state: "applied", outcome: { runUrl } });
    else writes.markUnknown({ reason: "pending evidence" });
  });
  await cards.decide(approval(thread, older.id));
  const newer = raised(cards, thread, "azure/Search");
  await cards.decide(approval(thread, newer.id));
  expect(cards.listIntents().filter(({ charged }) => charged)).toHaveLength(2);
  expect(cards.laneCharges()).toEqual(["azure/search"]);
  expect(cards.releaseLane(older.id, runUrl)).toBe(true);
  expect(cards.laneCharges()).toEqual(["azure/search"]);
  expect(raise(cards, thread)).toMatchObject({ raised: false, id: newer.id, count: 1 });
});

it("keeps credential bytes out of intent evidence and card events", async () => {
  const { db, engine } = open();
  const redact = createToolOutputRedactor(["test-only-credential"]).journal.value;
  const cards = new CardStore(db, engine, redact);
  const thread = engine.create({ scope: "service:search" });
  const card = raised(cards, thread);
  const executor = vi.fn<CardExecutor>((_card, writes) => {
    expect(() => writes.record({ ...input, argv: ["test-only-credential"] })).toThrow(
      "credentials",
    );
    writes.record(input);
    writes.executing();
    writes.attachReceipt({ exitCode: 0, output: "stdout test-only-credential" });
    writes.markUnknown({ reason: "Checking test-only-credential" });
  });
  cards.register(tool, executor);
  await cards.decide(approval(thread, card.id));
  expect(executor.mock.results).toEqual([{ type: "return", value: undefined }]);
  expect(cards.listIntents()[0]?.intent.receipt?.output).toBe("stdout [redacted]");
  expect(engine.read(thread).cards[0]?.outcome?.reason).toBe("Checking [redacted]");
});

it.each(["pending", "approved", "committed", "executing", "unknown"] as const)(
  "serializes deletion with a %s card, without recreating a deleted journal",
  async (stage) => {
    const { engine, cards } = open();
    const thread = engine.create({ scope: "service:search" });
    const card = raised(cards, thread);
    const gate = pause();
    const committed = stage === "committed" || stage === "executing" || stage === "unknown";
    const send = vi.fn();
    const executor = vi.fn<CardExecutor>(async (_card, writes) => {
      if (committed) {
        writes.record(input);
        if (stage === "executing" || stage === "unknown") {
          writes.executing();
          send();
          if (stage === "unknown") writes.markUnknown({ reason: "checking" });
        }
      }
      await gate.promise;
      if (!committed) expect(() => writes.record(input)).toThrow("cannot commit");
      if (stage === "committed") expect(() => writes.executing()).toThrow("no longer exists");
    });
    cards.register(tool, executor);
    const decided = stage === "pending" ? undefined : cards.decide(approval(thread, card.id));
    engine.delete(thread, () => cards.deleteThread(thread));
    gate.resume();
    await decided;
    await Promise.all(executor.mock.results.map(({ value }) => value));
    expect(send).toHaveBeenCalledTimes(stage === "executing" || stage === "unknown" ? 1 : 0);
    const restarted = await reopen();
    if (committed) {
      expect(restarted.cards.get(card.id)?.state).toBe("unknown");
      expect(restarted.cards.listIntents()).toMatchObject([{ intent: input, closedAs: null }]);
      expect(restarted.cards.laneCharges()).toEqual(["azure/search"]);
      restarted.cards.close(card.id, { state: "applied", outcome: { runUrl } });
      expect(restarted.cards.get(card.id)?.state).toBe("applied");
    } else {
      expect(restarted.cards.get(card.id)?.state).toBe("invalidated");
      expect(restarted.cards.listIntents()).toEqual([]);
    }
    expect(restarted.engine.list()).toEqual([]);
    expect(
      restarted.db.prepare("SELECT * FROM thread_engine_journal WHERE thread_id = ?").all(thread),
    ).toEqual([]);
    const fresh = restarted.engine.create({ scope: "service:search" });
    expect(raise(restarted.cards, fresh)).toMatchObject({ raised: true });
  },
);

it("keeps an inconsistent executing card unknown when the intent is absent", async () => {
  const { db, cards, engine } = open();
  const thread = engine.create({ scope: "service:search" });
  const card = raised(cards, thread);
  cards.register(tool, (_card, writes) => {
    writes.record(input);
    writes.executing();
  });
  await cards.decide(approval(thread, card.id));
  db.prepare("DELETE FROM act_intents WHERE card_id = ?").run(card.id);
  const restarted = await reopen();
  expect(restarted.cards.get(card.id)).toMatchObject({
    state: "unknown",
    outcome: { reason: "record inconsistent" },
  });
  expect(raise(restarted.cards, thread)).toMatchObject({ raised: false, id: card.id, count: 1 });
  expect(() => restarted.cards.close(card.id, { state: "applied", outcome: { runUrl } })).toThrow();
});

it("recovers an unreadable older intent without displacing the newer card holding the same fork", async () => {
  const { db, cards, engine } = open();
  const olderThread = engine.create({ scope: "service:search" });
  const newerThread = engine.create({ scope: "service:search" });
  const older = raised(cards, olderThread);
  cards.register(tool, (card, writes) => {
    writes.record(input);
    writes.executing();
    if (card.id === older.id)
      writes.close({ state: "not applied", outcome: { reason: "refused" } });
  });
  await cards.decide(approval(olderThread, older.id));
  const newer = raised(cards, newerThread);
  await cards.decide(approval(newerThread, newer.id));
  db.prepare("UPDATE act_intents SET intent_json = '{}' WHERE card_id = ?").run(older.id);
  const restarted = await reopen();
  expect(restarted.cards.get(older.id)).toMatchObject({
    state: "unknown",
    outcome: { reason: "record unreadable" },
  });
  expect(restarted.cards.get(newer.id)?.state).toBe("unknown");
  expect(restarted.cards.laneCharges()).toEqual(["azure/search"]);
  expect(raise(restarted.cards, olderThread)).toEqual({
    raised: false,
    id: newer.id,
    state: "unknown",
    threadId: newerThread,
    count: 2,
  });
  expect(restarted.cards.listIntents().map(({ card }) => card.id)).toEqual([newer.id]);
  restarted.cards.close(newer.id, { state: "not applied", outcome: { reason: "refused" } });
  expect(raise(restarted.cards, newerThread)).toMatchObject({
    raised: false,
    id: older.id,
    count: 1,
  });
  expect(restarted.cards.laneCharges()).toEqual([]);
  expect(() =>
    restarted.cards.close(older.id, { state: "applied", outcome: { runUrl } }),
  ).toThrow();
});

async function raiseAfterRefusal() {
  const { db, cards, engine } = open();
  const older = raised(cards, engine.create({ scope: "service:search" }));
  cards.register(tool, (_card, writes) => {
    writes.record(input);
    writes.executing();
    writes.close({ state: "not applied", outcome: { reason: "refused" } });
  });
  await cards.decide(approval(older.threadId, older.id));
  const newer = raised(cards, engine.create({ scope: "service:search" }));
  return { db, older, newer };
}

it("refuses approval but allows decline when recovery restores an older fork hold", async () => {
  const { db, older, newer } = await raiseAfterRefusal();
  db.prepare("UPDATE act_intents SET intent_json = '{}', closed_as = NULL WHERE card_id = ?").run(
    older.id,
  );
  const { cards } = await reopen();
  expect(cards.get(older.id)).toMatchObject({
    state: "unknown",
    outcome: { reason: "record inconsistent" },
  });
  const execute = vi.fn<CardExecutor>();
  cards.register(tool, execute);

  expect(await cards.decide(approval(newer.threadId, newer.id))).toMatchObject({
    decided: false,
    reason: "Another card still holds this fork.",
  });
  expect(cards.get(newer.id)?.state).toBe("pending");
  expect(await cards.decide(decline(newer.threadId, newer.id))).toMatchObject({
    decided: true,
    card: { state: "declined" },
  });
  expect(execute).not.toHaveBeenCalled();
  expect(raise(cards, newer.threadId)).toMatchObject({ raised: false, id: older.id, count: 1 });
});

it("refuses to commit an approved intent when an older intent now holds the fork", async () => {
  const { older, newer } = await raiseAfterRefusal();
  const { db, cards } = await reopen();
  cards.register(tool, (_card, writes) => {
    db.prepare("UPDATE act_intents SET closed_as = NULL WHERE card_id = ?").run(older.id);
    writes.record(input);
  });

  expect(await cards.decide(approval(newer.threadId, newer.id))).toMatchObject({
    decided: true,
    card: { state: "binding failed", outcome: { reason: "Executor stopped before sending." } },
  });
  expect(cards.get(older.id)?.state).toBe("not applied");
  expect(cards.listIntents()).toMatchObject([{ card: { id: older.id }, closedAs: null }]);
});

it("recovers the card identity from its journal while retaining its canonical hold", async () => {
  const { db, cards, engine } = open();
  const thread = engine.create({ scope: "service:search" });
  const card = raised(cards, thread);
  db.prepare("UPDATE act_cards SET card_json = 'null' WHERE id = ?").run(card.id);
  const restarted = await reopen();
  expect(restarted.cards.get(card.id)).toMatchObject({
    state: "unknown",
    outcome: { reason: "record inconsistent" },
    args: card.args,
  });
  expect(raise(restarted.cards, thread, "azure/search")).toMatchObject({
    raised: false,
    id: card.id,
  });
});

it("reconciles a recovered unknown card with a readable closed intent", async () => {
  const { db, cards, engine } = open();
  const thread = engine.create({ scope: "service:search" });
  const card = raised(cards, thread);
  const result = { state: "applied", outcome: { runUrl } } as const;
  cards.register(tool, (_card, writes) => {
    writes.record(input);
    writes.executing();
    writes.attachReceipt({ exitCode: 0, runUrl });
    writes.close(result);
  });
  await cards.decide(approval(thread, card.id));
  db.prepare("UPDATE act_cards SET card_json = 'null' WHERE id = ?").run(card.id);
  const restarted = await reopen();
  expect(restarted.cards.listIntents()).toMatchObject([
    {
      card: { id: card.id, state: "unknown", outcome: { reason: "record unreadable" } },
      intent: { ...input, receipt: { exitCode: 0, runUrl } },
    },
  ]);
  restarted.cards.markUnknown(card.id, { reason: "lookup pending" });
  const again = await reopen();
  expect(again.cards.get(card.id)).toMatchObject({
    state: "unknown",
    outcome: { reason: "lookup pending", runUrl },
  });
  expect(() =>
    again.cards.close(card.id, {
      state: "not applied",
      outcome: { reason: "conflicting evidence" },
    }),
  ).toThrow();
  expect(again.cards.close(card.id, result)).toMatchObject(result);
  expect(again.cards.laneCharges()).toEqual(["azure/search"]);
  expect(raise(again.cards, thread)).toMatchObject({ raised: true });
});

it("feeds each changed card's latest state to the next Copilot turn after restart", async () => {
  const { cards, engine } = open();
  const thread = engine.create({ scope: "service:search" });
  await engine.send(thread, { prompt: "Start" });
  const card = raised(cards, thread);
  await cards.decide(decline(thread, card.id));
  const summaries: unknown[] = [];
  const capture: ThreadRuntime<never>["run"] = async ({ context }) => {
    summaries.push(context.attachments.map(({ content }) => JSON.parse(content)));
  };
  const restarted = await reopen(capture);
  await restarted.engine.send(thread, { prompt: "Continue" });
  const again = await reopen(capture);
  await again.engine.send(thread, { prompt: "Continue again" });
  expect(summaries).toEqual([
    [
      [
        {
          id: card.id,
          tool,
          target: card.target,
          state: "declined",
        },
      ],
    ],
    [],
  ]);
});

it("lists persisted cards in raise order across threads, including a re-raised fork", async () => {
  const { engine, cards } = open();
  const first = engine.create({ scope: "service:search" });
  const second = engine.create({ scope: "service:search" });
  const original = raised(cards, first);
  const other = raised(cards, first, "Azure/legal");
  await cards.decide(decline(first, original.id));
  const latest = raised(cards, second);

  const { engine: restarted, cards: stored } = await reopen();
  expect(stored.listCards().map(({ id, threadId, state }) => [id, threadId, state])).toEqual([
    [original.id, first, "declined"],
    [other.id, first, "pending"],
    [latest.id, second, "pending"],
  ]);
  await restarted.delete(first, () => stored.deleteThread(first));
  expect(stored.get(other.id)).toBeDefined();
  expect(stored.listCards().map(({ id }) => id)).toEqual([latest.id]);
});

it("keeps Copilot tool calls, tool results and messages outside the card decision gate", async () => {
  const makeAttempt = (threadId: string, cardId: string) => ({
    ...approval(threadId, cardId),
    type: "thread.card.decide",
  });
  let attempt: ReturnType<typeof makeAttempt>;
  const { cards, engine } = open(async (_turn, events) => {
    events.toolStarted({ callId: "call", name: attempt.type, kind: "tool", arguments: attempt });
    events.toolFinished({ callId: "call", outcome: "completed", result: attempt });
    events.delta(JSON.stringify(attempt));
  });
  const thread = engine.create({ scope: "service:search" });
  const card = raised(cards, thread);
  attempt = makeAttempt(thread, card.id);
  const executor = vi.fn();
  cards.register(tool, executor);
  await engine.send(thread, { prompt: JSON.stringify(attempt) });
  expect(engine.eventsSince(thread, 1).map(({ type }) => type)).toContain("tool.finished");
  expect(cards.get(card.id)?.state).toBe("pending");
  expect(executor).not.toHaveBeenCalled();
  expect(engine.read(thread)).toMatchObject({ status: "Waiting on you", lastOutcome: "completed" });
});

it.each([false, true])(
  "streams rollout changes after restart with merge offer %s",
  async (merge) => {
    const { cards, engine } = open();
    const thread = engine.create({ scope: "search" });
    const other = engine.create({ scope: "legal" });
    const target = "a".repeat(40);
    const rolloutCard = (threadId: string, repo: string) => {
      const result = cards.raise({
        threadId,
        target: { repo, label: repo },
        tool,
        tier: "change",
        args: {},
        bindings: [{ name: "templateTarget", value: target }],
      });
      if (!result.raised) throw new Error("Expected a rollout card.");
      return result.card;
    };
    const card = rolloutCard(thread, "Azure/search");
    const remote = rolloutCard(other, "Azure/legal");
    await dispose?.();
    const db: DatabaseSync = openStore(path);
    const unavailable = () => {
      throw new Error("Not required in the decision route.");
    };
    const threadRoutes = new ThreadRoutes({
      db,
      storePath: path,
      env: merge ? {} : { SPI_CODE_ROLLOUT: "0" },
      scopes: new ScopeRegistry([
        { id: "search", repo: "Azure/search", upstream: "search" },
        { id: "legal", repo: "Azure/legal", upstream: "legal" },
      ]),
      savedSweep: () => undefined,
      exec: { runJSON: unavailable, runText: unavailable },
      git: unavailable,
      workspaces: unavailable,
      runtime: unavailable,
    });
    const messages: Message[] = [];
    let failRefresh = false;
    let receive: (event: { data: unknown }) => void = unavailable;
    const detach = attachHostPort(
      {
        on: (_event, listener) => {
          receive = listener;
        },
        start: () => {},
        postMessage: (message) => {
          const parsed = message as Message;
          if (
            failRefresh &&
            parsed.type === "thread.rollouts" &&
            parsed.payload.threadId === thread
          )
            throw new Error("This subscriber cannot receive a rollout");
          messages.push(parsed);
        },
      },
      process.pid,
      threadRoutes.routes,
    );
    dispose = async () => {
      detach();
      await threadRoutes.stop();
      db.close();
    };
    const send = (type: string, payload: unknown, kind = "request") =>
      receive({ data: { id: type, type, kind, version: PROTOCOL_VERSION, payload } });
    send("thread.subscribe", { threadId: thread, fromSequence: 1 });
    await vi.waitFor(() =>
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "thread.events",
            payload: {
              threadId: thread,
              events: [expect.objectContaining({ type: "card.raised", card })],
            },
          }),
        ]),
      ),
    );
    const updates = (id: string) =>
      messages.flatMap((message) =>
        message.type === "thread.rollouts" && message.payload.threadId === id
          ? [message.payload]
          : [],
      );
    expect(updates(thread).at(-1)).toMatchObject({ merge, fork: "Azure/search" });
    send("thread.subscribe", { threadId: other, fromSequence: 1 });
    await vi.waitFor(() => expect(updates(other)).toHaveLength(1));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      failRefresh = true;
      threadRoutes.afterSweep(() => false);
      expect(updates(other)).toHaveLength(2);
      expect(error).toHaveBeenCalledWith("Could not publish a rollout board.");
    } finally {
      failRefresh = false;
      error.mockRestore();
    }
    const beforeRead = updates(other).length;
    await threadRoutes.afterScopedRead();
    expect(updates(other)).toHaveLength(beforeRead + 1);
    const rolloutRows = () => updates(thread).at(-1)?.boards[0]?.rows;
    const remoteRow = () => rolloutRows()?.find((row) => row.card?.id === remote.id);
    expect(remoteRow()?.card).toMatchObject({ threadId: other, state: "pending" });
    send("thread.card.decide", decline(other, remote.id));
    await vi.waitFor(() => expect(remoteRow()?.card?.state).toBe("declined"));
    send("thread.card.decide", decline("other-thread", card.id));
    await vi.waitFor(() =>
      expect(messages).toContainEqual(
        expect.objectContaining({
          type: "thread.card.decided",
          payload: expect.objectContaining({ decided: false }),
        }),
      ),
    );
    send("thread.card.decide", decline(thread, card.id), "event");
    send("thread.card.decide", decline(thread, card.id));
    await vi.waitFor(() =>
      expect(messages).toContainEqual(
        expect.objectContaining({
          type: "thread.card.decided",
          payload: expect.objectContaining({ decided: true, card: { ...card, state: "declined" } }),
        }),
      ),
    );
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "thread.events",
        payload: {
          threadId: thread,
          events: [
            expect.objectContaining({ type: "card.state", card: { ...card, state: "declined" } }),
          ],
        },
      }),
    );
  },
);

const boundaries = [
  ["raised", "pending", ""],
  ["approved", "binding failed", "executor\n"],
  ["intent", "unknown", "executor\n"],
  ["executing", "unknown", "executor\n"],
  ["sent", "unknown", "executor\nsend\n"],
  ["receipt", "unknown", "executor\nsend\n"],
  ["closed", "applied", "executor\nsend\n"],
] as const;

it.each(boundaries)(
  "recovers %s after SIGKILL as %s, without calling the executor twice",
  async (point, state, calls) => {
    const log = join(directory, "calls");
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./crash-writer.mjs", import.meta.url)), path, point, log],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const exited = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    try {
      const marker = await lines[Symbol.asyncIterator]().next();
      if (marker.done || marker.value === undefined)
        throw new Error(stderr || "Child stopped before its checkpoint.");
      const { point: committed, threadId, cardId } = JSON.parse(marker.value);
      expect(committed).toBe(point);
      expect(child.kill("SIGKILL")).toBe(true);
      expect(await exited, stderr).toEqual([null, "SIGKILL"]);
      const restarted = open();
      const execute = vi.fn();
      restarted.cards.register(tool, execute);
      const card = restarted.cards.get(cardId);
      expect(card?.state).toBe(state);
      expect(restarted.engine.read(threadId).cards).toEqual([card]);
      if (state === "pending") {
        expect(raise(restarted.cards, threadId)).toMatchObject({ raised: false, id: cardId });
        expect(await restarted.cards.decide(decline(threadId, cardId))).toMatchObject({
          decided: true,
        });
      } else {
        expect(await restarted.cards.decide(approval(threadId, cardId))).toMatchObject({
          decided: false,
        });
      }
      if (state === "binding failed") {
        expect(card?.outcome?.reason).toBe("stopped before sending");
        expect(raise(restarted.cards, threadId)).toMatchObject({ raised: true });
      }
      if (state === "unknown") {
        const receipt = point === "receipt";
        expect(card?.outcome).toEqual({
          reason: "stopped while sending",
          ...(receipt ? { runUrl } : {}),
        });
        expect(restarted.cards.listIntents()[0]?.intent.receipt).toEqual(
          receipt ? { exitCode: 0, runUrl } : undefined,
        );
        expect(restarted.cards.laneCharges()).toEqual(["azure/search"]);
        const second = await reopen();
        expect(second.cards.get(cardId)).toEqual(card);
        expect(raise(second.cards, threadId)).toMatchObject({
          raised: false,
          state: "unknown",
          id: cardId,
        });
        expect(second.engine.read(threadId).sequence).toBe(
          restarted.engine.read(threadId).sequence,
        );
      }
      expect(execute).not.toHaveBeenCalled();
      expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe(calls);
    } finally {
      lines.close();
      child.kill("SIGKILL");
      await exited;
    }
  },
  60_000,
);
