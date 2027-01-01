// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  RuntimeEvents,
  RuntimeStop,
  RuntimeTurn,
  ThreadEvent,
  ThreadSummary,
  WorkspacePreparation,
} from "./index.js";
import { accessModeOf, createToolOutputRedactor, ThreadEngine } from "./index.js";
import { ThreadJournal } from "./journal.js";
import type { JournalOutputRedactor } from "./redaction.js";

function harness(
  database = new DatabaseSync(":memory:"),
  workspace: (
    preparation: WorkspacePreparation,
  ) => { cwd: string } | Promise<{ cwd: string }> = () => ({
    cwd: "/workspace",
  }),
  recoverDeletedThread?: (id: string) => void,
  redactor?: JournalOutputRedactor,
  hasRunningJob?: (id: string) => boolean,
  onHostTurnChanged?: () => void,
) {
  const turns: {
    input: RuntimeTurn<string>;
    events: RuntimeEvents;
    finish: () => void;
  }[] = [];
  const runtime = {
    run: vi.fn((input: RuntimeTurn<string>, events: RuntimeEvents) => {
      return new Promise<RuntimeStop | undefined>((resolve) => {
        turns.push({ input, events, finish: () => resolve(undefined) });
      });
    }),
  };
  const engine = new ThreadEngine(database, {
    runtime,
    workspace: { resolve: (_request, preparation) => workspace(preparation) },
    context: {
      prepare: ({ message }) => ({
        instructions: "Scope instructions.",
        attachments: message.attachments ?? [],
      }),
    },
    tools: { offer: () => ["read_current"] },
    ...(recoverDeletedThread ? { recoverDeletedThread } : {}),
    ...(redactor ? { redactor } : {}),
    ...(hasRunningJob ? { hasRunningJob } : {}),
    ...(onHostTurnChanged ? { onHostTurnChanged } : {}),
  });
  async function turn(index = 0) {
    for (let attempt = 0; attempt < 10 && !turns[index]; attempt++) await Promise.resolve();
    const active = turns[index];
    assert(active, `Runtime turn ${index + 1} did not start`);
    return active;
  }

  return { engine, runtime, turn, database };
}

afterEach(() => {
  vi.useRealTimers();
});

it("reopens legacy Auto and keeps the Fusion tier with each new message", async () => {
  const database = new DatabaseSync(":memory:");
  const { engine, turn } = harness(database);
  const id = engine.create({ scope: "partition" });
  const legacy = { prompt: "Legacy", model: "auto" };
  const fusion = { prompt: "New choice", model: "auto", fusionTier: "standard" } as const;
  for (const [index, message] of [legacy, fusion].entries()) {
    const sent = engine.send(id, message);
    (await turn(index)).finish();
    await sent;
  }
  const reopened = harness(database).engine;
  expect(reopened.read(id).messages.map(({ message }) => message)).toEqual([legacy, fusion]);
  database.close();
});

const jobNotice = (id: string) => ({
  id,
  outcome: "succeeded" as const,
  exitCode: 0,
  result: { ready: true },
});

it("starts one host turn for an idle thread's completed job", async () => {
  const { engine, database, runtime, turn } = harness();
  const id = engine.create({ scope: "partition" });
  const notice = jobNotice("job-one");
  engine.postJobNotice(id, notice);
  engine.postJobNotice(id, notice);
  const woke = await turn();
  expect(woke.input.context.instructions).toContain("job-one");
  expect(woke.input.context.instructions).toContain("succeeded");
  expect(woke.input.context.attachments).toContainEqual({
    name: "Completed job results",
    content: JSON.stringify([notice]),
  });
  expect(engine.read(id).messages).toEqual([]);
  expect(engine.eventsSince(id, 0)).toContainEqual(
    expect.objectContaining({ type: "turn.started", host: true }),
  );
  woke.finish();
  await vi.waitFor(() => expect(engine.isRunning(id)).toBe(false));
  expect(runtime.run).toHaveBeenCalledOnce();
  database.close();
});

it("lists a woken thread as Working from its host turn's start, before the runtime or a tool", async () => {
  const listed: string[] = [];
  const { engine, database, runtime, turn } = harness(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => listed.push(...engine.list().map(({ status }) => status)),
  );
  const id = engine.create({ scope: "partition" });
  engine.postJobNotice(id, jobNotice("job-one"));
  expect(runtime.run).not.toHaveBeenCalled();
  expect(engine.eventsSince(id, 0).at(-1)?.type).toBe("job.given");
  expect(listed).toEqual(["Working"]);
  (await turn()).finish();
  await vi.waitFor(() => expect(listed).toEqual(["Working", "Open"]));
  database.close();
});

it("batches jobs arriving during a turn without deciding its waiting approval", async () => {
  const { engine, database, runtime, turn } = harness();
  const id = engine.create({ scope: "partition" });
  const sent = engine.send(id, { prompt: "Check this", model: "auto", fusionTier: "standard" });
  const active = await turn();
  const decision = active.events.requestApproval({
    approvalId: "edit",
    kind: "write",
    detail: "Edit",
    diff: "+ok",
  });
  const notices = [jobNotice("job-one"), jobNotice("job-two")];
  for (const notice of notices) engine.postJobNotice(id, notice);
  expect(engine.read(id).status).toBe("Waiting on you");
  expect(engine.read(id).turns[0]?.approvals[0]?.end).toBeUndefined();
  expect(runtime.run).toHaveBeenCalledOnce();
  expect(engine.decideApproval(id, active.input.turnId, "edit", true)).toBe(true);
  expect(await decision).toBe(true);
  active.finish();
  await sent;
  const woke = await turn(1);
  expect(woke.input.message).toMatchObject({ model: "auto", fusionTier: "standard" });
  expect(woke.input.context.attachments).toContainEqual({
    name: "Completed job results",
    content: JSON.stringify(notices),
  });
  woke.finish();
  await vi.waitFor(() => expect(engine.isRunning(id)).toBe(false));
  expect(runtime.run).toHaveBeenCalledTimes(2);
  database.close();
});

it("holds notices after Stop across restart and delivers them once on the operator's next send", async () => {
  const first = harness();
  const id = first.engine.create({ scope: "partition" });
  const sent = first.engine.send(id, { prompt: "Run the job" });
  const active = await first.turn();
  const stopped = first.engine.stop(id);
  const notice = { ...jobNotice("job-one"), outcome: "failed" as const, exitCode: 3 };
  first.engine.postJobNotice(id, notice);
  active.finish();
  await stopped;
  expect(await sent).toBe("stopped");
  expect(first.runtime.run).toHaveBeenCalledOnce();
  await first.engine.shutdown();

  const resumed = harness(first.database);
  await Promise.resolve();
  expect(resumed.runtime.run).not.toHaveBeenCalled();
  const follow = resumed.engine.send(id, { prompt: "What came back?" });
  const resumedTurn = await resumed.turn();
  expect(resumedTurn.input.message.prompt).toBe("What came back?");
  expect(resumedTurn.input.context.attachments).toContainEqual({
    name: "Completed job results",
    content: JSON.stringify([notice]),
  });
  resumedTurn.finish();
  await follow;
  await resumed.engine.shutdown();

  const reopened = harness(first.database);
  reopened.engine.postJobNotice(id, notice);
  const next = reopened.engine.send(id, { prompt: "Anything else?" });
  const nextTurn = await reopened.turn();
  expect(nextTurn.input.context.attachments).toEqual([]);
  nextTurn.finish();
  await next;
  first.database.close();
});

it("leaves an idle thread open and prevents settling, deleting and discarding while its job runs", () => {
  let running: string | undefined;
  const { engine, database } = harness(
    undefined,
    undefined,
    undefined,
    undefined,
    (id) => id === running,
  );
  const id = engine.create({ scope: "partition" });
  running = id;
  expect(engine.read(id)).toMatchObject({ status: "Waiting on a job", jobRunning: true });
  expect(engine.list()).toEqual([expect.objectContaining({ id, status: "Waiting on a job" })]);
  expect(engine.autoSettle(Date.now() + 8 * 24 * 60 * 60 * 1000)).toBe(0);
  expect(engine.settle(id)).toBe(false);
  expect(() => engine.discard(id, "spi/test")).toThrow("job");
  expect(() => engine.delete(id)).toThrow("job");
  running = undefined;
  expect(engine.read(id).status).toBe("Open");
  expect(engine.settle(id)).toBe(true);
  database.close();
});

function expectJobResults(turn: RuntimeTurn<string>, ...ids: string[]) {
  expect(turn.context.attachments.filter(({ name }) => name === "Completed job results")).toEqual(
    ids.length
      ? [{ name: "Completed job results", content: JSON.stringify(ids.map(jobNotice)) }]
      : [],
  );
}

const hostTurns = (engine: ThreadEngine<string>, id: string) =>
  engine.eventsSince(id, 0).filter((event) => event.type === "turn.started" && event.host).length;

it("holds notices after an idle Stop until an operator send", async () => {
  const { engine, runtime, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  await engine.stop(id);
  engine.postJobNotice(id, jobNotice("job-one"));
  expect(engine.isRunning(id)).toBe(false);

  const sent = engine.send(id, { prompt: "Go" });
  const active = await turn();
  expectJobResults(active.input, "job-one");
  active.finish();
  await sent;
  expect(engine.isRunning(id)).toBe(false);
  expect(runtime.run).toHaveBeenCalledOnce();
  expect(hostTurns(engine, id)).toBe(0);
  database.close();
});

it("keeps an idle Stop across restart and resumes host turns after a send", async () => {
  const first = harness();
  const id = first.engine.create({ scope: "partition" });
  await first.engine.stop(id);
  first.engine.postJobNotice(id, jobNotice("job-one"));
  expect(first.engine.isRunning(id)).toBe(false);
  await first.engine.shutdown();

  const reopened = harness(first.database);
  await Promise.resolve();
  expect(reopened.engine.isRunning(id)).toBe(false);
  const sent = reopened.engine.send(id, { prompt: "Go" });
  const active = await reopened.turn();
  expectJobResults(active.input, "job-one");
  active.finish();
  await sent;

  reopened.engine.postJobNotice(id, jobNotice("job-two"));
  const woke = await reopened.turn(1);
  expectJobResults(woke.input, "job-two");
  woke.finish();
  await vi.waitFor(() => expect(reopened.engine.isRunning(id)).toBe(false));
  expect(reopened.runtime.run).toHaveBeenCalledTimes(2);
  expect(hostTurns(reopened.engine, id)).toBe(1);
  first.database.close();
});

it.each(["finishes", "is interrupted"] as const)(
  "restarts an unclaimed notice once and does not repeat it after the host turn %s",
  async (ending) => {
    const first = harness();
    const id = first.engine.create({ scope: "partition" });
    const sent = first.engine.send(id, { prompt: "Run" });
    const active = await first.turn();
    first.engine.postJobNotice(id, jobNotice("job-one"));
    const shuttingDown = first.engine.shutdown();
    active.finish();
    await shuttingDown;
    expect(await sent).toBe("cancelled");
    expect(first.runtime.run).toHaveBeenCalledOnce();
    expect(hostTurns(first.engine, id)).toBe(0);

    const second = harness(first.database);
    const woke = await second.turn();
    expectJobResults(woke.input, "job-one");
    expect(hostTurns(second.engine, id)).toBe(1);
    if (ending === "is interrupted") {
      const closing = second.engine.shutdown();
      woke.finish();
      await closing;
    } else {
      woke.finish();
      await vi.waitFor(() => expect(second.engine.isRunning(id)).toBe(false));
      await second.engine.shutdown();
    }
    expect(second.runtime.run).toHaveBeenCalledOnce();

    const third = harness(first.database);
    await Promise.resolve();
    expect(third.engine.isRunning(id)).toBe(false);
    expect(third.engine.read(id).status).toBe("Open");
    third.engine.postJobNotice(id, jobNotice("job-one"));
    expect(third.engine.isRunning(id)).toBe(false);
    expect(third.runtime.run).not.toHaveBeenCalled();
    expect(hostTurns(third.engine, id)).toBe(1);
    first.database.close();
  },
);

it("waits for a thread transition before starting one host turn", async () => {
  const { engine, runtime, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const transition = engine.transition(id, () => pending);
  engine.postJobNotice(id, jobNotice("job-one"));
  expect(engine.isRunning(id)).toBe(false);
  release();
  await transition;

  const woke = await turn();
  expectJobResults(woke.input, "job-one");
  woke.finish();
  await vi.waitFor(() => expect(engine.isRunning(id)).toBe(false));
  expect(runtime.run).toHaveBeenCalledOnce();
  expect(hostTurns(engine, id)).toBe(1);
  database.close();
});

it("delivers a batch to the queued operator message", async () => {
  const { engine, runtime, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const first = engine.send(id, { prompt: "One" });
  const active = await turn();
  const second = engine.send(id, { prompt: "Two" });
  engine.postJobNotice(id, jobNotice("job-one"));
  engine.postJobNotice(id, jobNotice("job-two"));
  active.finish();
  await first;

  const queued = await turn(1);
  expect(queued.input.message.prompt).toBe("Two");
  expectJobResults(queued.input, "job-one", "job-two");
  queued.finish();
  await second;
  expect(engine.isRunning(id)).toBe(false);
  expect(runtime.run).toHaveBeenCalledTimes(2);
  expect(hostTurns(engine, id)).toBe(0);
  database.close();
});

it("delivers jobs posted during a host turn in a second host turn", async () => {
  const { engine, runtime, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  engine.postJobNotice(id, jobNotice("job-one"));
  const first = await turn();
  engine.postJobNotice(id, jobNotice("job-two"));
  engine.postJobNotice(id, jobNotice("job-one"));
  expect(runtime.run).toHaveBeenCalledOnce();
  expectJobResults(first.input, "job-one");
  first.finish();

  const second = await turn(1);
  expectJobResults(second.input, "job-two");
  second.finish();
  await vi.waitFor(() => expect(engine.isRunning(id)).toBe(false));
  expect(runtime.run).toHaveBeenCalledTimes(2);
  expect(hostTurns(engine, id)).toBe(2);
  database.close();
});

it("gives the next send the ending of a stopped host turn with those that came after", async () => {
  const { engine, runtime, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  engine.postJobNotice(id, jobNotice("job-one"));
  const first = await turn();
  const stopped = engine.stop(id);
  first.finish();
  await stopped;

  engine.postJobNotice(id, jobNotice("job-two"));
  expect(engine.isRunning(id)).toBe(false);
  const sent = engine.send(id, { prompt: "Go" });
  const active = await turn(1);
  expectJobResults(active.input, "job-one", "job-two");
  active.finish();
  await sent;
  expect(runtime.run).toHaveBeenCalledTimes(2);
  database.close();
});

it("runs a queued message after Stop and holds the notice until the next send", async () => {
  const { engine, runtime, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const first = engine.send(id, { prompt: "One" });
  const active = await turn();
  const second = engine.send(id, { prompt: "Two" });
  engine.postJobNotice(id, jobNotice("job-one"));
  const stopped = engine.stop(id);
  active.finish();
  await stopped;
  expect(await first).toBe("stopped");

  const queued = await turn(1);
  expectJobResults(queued.input);
  queued.finish();
  await second;
  expect(engine.isRunning(id)).toBe(false);
  expect(runtime.run).toHaveBeenCalledTimes(2);
  expect(hostTurns(engine, id)).toBe(0);

  const third = engine.send(id, { prompt: "Three" });
  const next = await turn(2);
  expectJobResults(next.input, "job-one");
  next.finish();
  await third;
  database.close();
});

it("replays the journal after idle and active Stops and an interrupted host turn", async () => {
  const first = harness();
  const id = first.engine.create({ scope: "partition" });
  await first.engine.stop(id);
  first.engine.postJobNotice(id, jobNotice("job-one"));
  const sent = first.engine.send(id, { prompt: "One" });
  const active = await first.turn();
  expectJobResults(active.input, "job-one");
  first.engine.postJobNotice(id, jobNotice("job-two"));
  const stopped = first.engine.stop(id);
  active.finish();
  await stopped;
  await sent;

  first.engine.postJobNotice(id, jobNotice("job-three"));
  await first.engine.stop(id);
  const second = first.engine.send(id, { prompt: "Two" });
  const next = await first.turn(1);
  expectJobResults(next.input, "job-one", "job-two", "job-three");
  next.finish();
  await second;

  first.engine.postJobNotice(id, jobNotice("job-four"));
  const woke = await first.turn(2);
  expectJobResults(woke.input, "job-four");
  const closing = first.engine.shutdown();
  woke.finish();
  await closing;

  const reopened = harness(first.database);
  await Promise.resolve();
  expect(reopened.engine.read(id).status).toBe("Open");
  expect(reopened.engine.list()[0]?.status).toBe("Open");
  expect(reopened.engine.isRunning(id)).toBe(false);
  expect(reopened.runtime.run).not.toHaveBeenCalled();
  const last = reopened.engine.send(id, { prompt: "Three" });
  const resumed = await reopened.turn();
  expectJobResults(resumed.input, "job-four");
  resumed.finish();
  await last;
  first.database.close();
});

type Harness = ReturnType<typeof harness>;
const give: Record<string, (host: Harness, id: string) => Promise<Active>> = {
  "a wake": async ({ engine, turn }, id) => {
    engine.postJobNotice(id, jobNotice("job-one"));
    return turn();
  },
  "a status read before its wake": async ({ engine, turn }, id) => {
    void engine.send(id, { prompt: "One" });
    const active = await turn();
    engine.postJobNotice(id, jobNotice("job-one"));
    expect(engine.jobDelivery(id, "job-one")).toEqual({ delivery: "held" });
    engine.giveJobNotice(id, active.input.turnId, jobNotice("job-one"));
    return active;
  },
  "an inline result": async ({ engine, turn }, id) => {
    void engine.send(id, { prompt: "One" });
    const active = await turn();
    engine.giveJobNotice(id, active.input.turnId, jobNotice("job-one"));
    engine.postJobNotice(id, jobNotice("job-one"));
    return active;
  },
};
type Active = Awaited<ReturnType<Harness["turn"]>>;
const settled = (engine: ThreadEngine<string>, id: string) =>
  vi.waitFor(() => expect(engine.isRunning(id)).toBe(false));

describe.each(Object.keys(give))("an ending given by %s", (by) => {
  const start = async (host: Harness) => {
    const id = host.engine.create({ scope: "partition" });
    const active = await give[by]?.(host, id);
    assert(active);
    expect(host.engine.jobDelivery(id, "job-one")).toEqual({ delivery: "given" });
    return { id, active };
  };

  it("is reported when the turn completes and never comes back", async () => {
    const host = harness();
    const { id, active } = await start(host);
    active.finish();
    await settled(host.engine, id);
    expect(host.runtime.run).toHaveBeenCalledOnce();
    const finished = host.engine.eventsSince(id, 0).at(-1);
    const reported = { delivery: "reported", reportedAt: finished?.at };
    expect(host.engine.jobDelivery(id, "job-one")).toEqual(reported);
    await host.engine.shutdown();

    const reopened = harness(host.database);
    expect(reopened.engine.jobDelivery(id, "job-one")).toEqual(reported);
    const sent = reopened.engine.send(id, { prompt: "Next" });
    const next = await reopened.turn();
    expectJobResults(next.input);
    reopened.engine.giveJobNotice(id, next.input.turnId, jobNotice("job-one"));
    await reopened.engine.stop(id);
    await sent;
    expect(reopened.engine.jobDelivery(id, "job-one")).toEqual(reported);
    host.database.close();
  });

  it.each(["stopped", "failed", "refused", "quit"])(
    "is held after the turn is %s, across a restart, and goes once to the next send",
    async (ended) => {
      const host = harness();
      const refused = { outcome: "stopped", reason: "refused-tool" } as const;
      const run = host.runtime.run.getMockImplementation();
      assert(run);
      if (ended === "failed" || ended === "refused")
        host.runtime.run.mockImplementationOnce(async (input, events) => {
          await run(input, events);
          if (ended === "failed") throw new Error("Runtime failed");
          return refused;
        });
      const { id, active } = await start(host);
      const ending =
        ended === "stopped"
          ? host.engine.stop(id)
          : ended === "quit"
            ? host.engine.shutdown()
            : undefined;
      active.finish();
      await ending;
      if (ended !== "quit") await settled(host.engine, id);
      expect(host.engine.jobDelivery(id, "job-one")).toEqual({ delivery: "held" });
      host.engine.postJobNotice(id, jobNotice("job-one"));
      expect(host.runtime.run).toHaveBeenCalledOnce();
      await host.engine.shutdown();

      const reopened = harness(host.database);
      await Promise.resolve();
      expect(reopened.engine.isRunning(id)).toBe(false);
      expect(reopened.engine.jobDelivery(id, "job-one")).toEqual({ delivery: "held" });
      const sent = reopened.engine.send(id, { prompt: "Next" });
      const next = await reopened.turn();
      expectJobResults(next.input, "job-one");
      next.finish();
      await sent;
      const last = reopened.engine.send(id, { prompt: "Last" });
      const after = await reopened.turn(1);
      expectJobResults(after.input);
      after.finish();
      await last;
      expect(reopened.runtime.run).toHaveBeenCalledTimes(2);
      host.database.close();
    },
  );
});

it("holds both endings of a stopped turn, one from its start and one from a tool", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  engine.postJobNotice(id, jobNotice("job-one"));
  const active = await turn();
  engine.giveJobNotice(id, active.input.turnId, jobNotice("job-two"));
  const stopped = engine.stop(id);
  active.finish();
  await stopped;
  expect(engine.jobDelivery(id, "job-one")).toEqual({ delivery: "held" });
  expect(engine.jobDelivery(id, "job-two")).toEqual({ delivery: "held" });
  const sent = engine.send(id, { prompt: "Go" });
  const next = await turn(1);
  expectJobResults(next.input, "job-one", "job-two");
  next.finish();
  await sent;
  database.close();
});

it("skips a message queued before Stop even when the operator sends another before it starts", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  engine.postJobNotice(id, jobNotice("job-one"));
  const active = await turn();
  const second = engine.send(id, { prompt: "Two" });
  const stopped = engine.stop(id);
  const third = engine.send(id, { prompt: "Three" });
  active.finish();
  await stopped;

  const queued = await turn(1);
  expect(queued.input.message.prompt).toBe("Two");
  expectJobResults(queued.input);
  queued.finish();
  await second;
  const next = await turn(2);
  expect(next.input.message.prompt).toBe("Three");
  expectJobResults(next.input, "job-one");
  next.finish();
  await third;
  database.close();
});

it("wakes for a new ending after a failed turn without repeating the held one", async () => {
  const { engine, runtime, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  runtime.run.mockRejectedValueOnce(new Error("Runtime failed"));
  engine.postJobNotice(id, jobNotice("job-one"));
  await vi.waitFor(() => expect(engine.read(id).lastOutcome).toBe("failed"));
  await settled(engine, id);
  engine.postJobNotice(id, jobNotice("job-two"));
  const woke = await turn();
  expectJobResults(woke.input, "job-two");
  woke.finish();
  await settled(engine, id);
  expect(engine.jobDelivery(id, "job-one")).toEqual({ delivery: "held" });
  expect(runtime.run).toHaveBeenCalledTimes(2);
  database.close();
});

it("starts a turn for a held ending once the operator's next message was read by a running one", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const first = engine.send(id, { prompt: "One" });
  const active = await turn();
  const second = engine.send(id, { prompt: "Two" });
  engine.postJobNotice(id, jobNotice("job-one"));
  const stopped = engine.stop(id);
  active.finish();
  await stopped;
  await first;
  const queued = await turn(1);
  void engine.send(id, { prompt: "Also this" }, undefined, "steer");
  expect(queued.events.takeSteering?.()).toHaveLength(1);
  queued.finish();
  await second;
  const woke = await turn(2);
  expectJobResults(woke.input, "job-one");
  woke.finish();
  await settled(engine, id);
  database.close();
});

const failNextTurn = ({ runtime }: Harness) => {
  const run = runtime.run.getMockImplementation();
  assert(run);
  runtime.run.mockImplementationOnce(async (input, events) => {
    await run(input, events);
    throw new Error("Runtime failed");
  });
};

describe("an ending held by a failed wake with two messages already queued", () => {
  const start = async (whileWaking?: (engine: ThreadEngine<string>, id: string) => void) => {
    const host = harness();
    const { engine, turn } = host;
    const id = engine.create({ scope: "partition" });
    failNextTurn(host);
    engine.postJobNotice(id, jobNotice("job-one"));
    const wake = await turn();
    void engine.send(id, { prompt: "Older one" });
    void engine.send(id, { prompt: "Older two" });
    whileWaking?.(engine, id);
    wake.finish();
    const older = await turn(1);
    expect(older.input.message.prompt).toBe("Older one");
    expectJobResults(older.input);
    return { ...host, id, older };
  };
  const steer = (engine: ThreadEngine<string>, id: string) =>
    void engine.send(id, { prompt: "New direction" }, undefined, "steer");
  const olderTwo = async ({ turn }: Harness) => {
    const next = await turn(2);
    expect(next.input.message.prompt).toBe("Older two");
    expectJobResults(next.input);
    return next;
  };

  it("skips both and wakes once after them when the first reads a new message", async () => {
    const host = await start();
    const { engine, runtime, turn, database, id, older } = host;
    steer(engine, id);
    expect(older.events.takeSteering?.()).toHaveLength(1);
    older.finish();
    (await olderTwo(host)).finish();
    const woke = await turn(3);
    expect(hostTurns(engine, id)).toBe(2);
    expectJobResults(woke.input, "job-one");
    woke.finish();
    await settled(engine, id);
    expect(engine.jobDelivery(id, "job-one")).toMatchObject({ delivery: "reported" });
    expect(runtime.run).toHaveBeenCalledTimes(4);
    database.close();
  });

  it("goes to a later message rather than a wake when one is queued behind them", async () => {
    const host = await start();
    const { engine, runtime, turn, database, id, older } = host;
    steer(engine, id);
    expect(older.events.takeSteering?.()).toHaveLength(1);
    void engine.send(id, { prompt: "Newer" });
    older.finish();
    (await olderTwo(host)).finish();
    const newer = await turn(3);
    expect(newer.input.message.prompt).toBe("Newer");
    expectJobResults(newer.input, "job-one");
    newer.finish();
    await settled(engine, id);
    expect(runtime.run).toHaveBeenCalledTimes(4);
    database.close();
  });

  it.each(["the steering message was sent before the failure", "Stop follows the steering"])(
    "waits for the next send when %s",
    async (row) => {
      const early = row.includes("before");
      const host = await start(early ? steer : undefined);
      const { engine, runtime, turn, database, id, older } = host;
      if (!early) steer(engine, id);
      expect(older.events.takeSteering?.()).toHaveLength(1);
      const stopped = early ? undefined : engine.stop(id);
      older.finish();
      await stopped;
      (await olderTwo(host)).finish();
      await settled(engine, id);
      expect(runtime.run).toHaveBeenCalledTimes(3);
      expect(engine.jobDelivery(id, "job-one")).toEqual({ delivery: "held" });
      void engine.send(id, { prompt: "Next" });
      const next = await turn(3);
      expectJobResults(next.input, "job-one");
      next.finish();
      await settled(engine, id);
      database.close();
    },
  );

  it("is held again when the wake after them fails too", async () => {
    const host = await start();
    const { engine, runtime, turn, database, id, older } = host;
    steer(engine, id);
    expect(older.events.takeSteering?.()).toHaveLength(1);
    older.finish();
    const second = await olderTwo(host);
    failNextTurn(host);
    second.finish();
    const woke = await turn(3);
    expectJobResults(woke.input, "job-one");
    woke.finish();
    await settled(engine, id);
    expect(engine.jobDelivery(id, "job-one")).toEqual({ delivery: "held" });
    expect(runtime.run).toHaveBeenCalledTimes(4);
    database.close();
  });
});

it.each([
  { ended: "complete", wakes: ["job-c"], next: [] },
  { ended: "fail", wakes: ["job-c"], next: ["job-a", "job-b"] },
  { ended: "refuse", wakes: ["job-c"], next: ["job-a", "job-b"] },
  { ended: "stop", wakes: [], next: ["job-a", "job-b", "job-c"] },
  { ended: "shutdown", wakes: ["job-c"], next: ["job-a", "job-b"] },
  { ended: "restart", wakes: ["job-c"], next: ["job-a", "job-b"] },
])(
  "separates given endings from a late one when the turn ends by $ended",
  async ({ ended, wakes, next }) => {
    let host = harness();
    const { database } = host;
    const id = host.engine.create({ scope: "partition" });
    if (ended === "fail") failNextTurn(host);
    if (ended === "refuse") {
      const run = host.runtime.run.getMockImplementation();
      assert(run);
      host.runtime.run.mockImplementationOnce(async (input, events) => {
        await run(input, events);
        return { outcome: "stopped", reason: "refused-tool" };
      });
    }
    host.engine.postJobNotice(id, jobNotice("job-a"));
    const active = await host.turn();
    host.engine.giveJobNotice(id, active.input.turnId, jobNotice("job-b"));
    for (const job of ["job-a", "job-b", "job-c", "job-c"])
      host.engine.postJobNotice(id, jobNotice(job));

    let index = 1;
    if (ended === "restart") {
      host = harness(database);
      index = 0;
    } else {
      const ending =
        ended === "stop"
          ? host.engine.stop(id)
          : ended === "shutdown"
            ? host.engine.shutdown()
            : undefined;
      active.finish();
      await ending;
      if (ended === "shutdown") {
        host = harness(database);
        index = 0;
      }
    }
    if (wakes.length) {
      const woke = await host.turn(index++);
      expectJobResults(woke.input, ...wakes);
      woke.finish();
    }
    await settled(host.engine, id);
    expect(host.runtime.run).toHaveBeenCalledTimes(index);
    void host.engine.send(id, { prompt: "Next" });
    const sent = await host.turn(index);
    expectJobResults(sent.input, ...next);
    sent.finish();
    await settled(host.engine, id);
    for (const job of ["job-a", "job-b", "job-c"])
      expect(host.engine.jobDelivery(id, job)).toMatchObject({ delivery: "reported" });
    database.close();
  },
);

it("wakes for an ending a finished turn's tool returned during another turn", async () => {
  const { engine, runtime, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  void engine.send(id, { prompt: "Original" });
  const original = await turn();
  original.finish();
  await settled(engine, id);
  void engine.send(id, { prompt: "Unrelated" });
  const unrelated = await turn(1);
  engine.giveJobNotice(id, original.input.turnId, jobNotice("job-one"));
  engine.postJobNotice(id, jobNotice("job-one"));
  expect(engine.jobDelivery(id, "job-one")).toEqual({ delivery: "held" });
  unrelated.finish();
  const woke = await turn(2);
  expectJobResults(woke.input, "job-one");
  woke.finish();
  await settled(engine, id);
  expect(engine.eventsSince(id, 0).filter(({ type }) => type === "job.given")).toEqual([
    expect.objectContaining({ turnId: woke.input.turnId, jobId: "job-one" }),
  ]);
  expect(runtime.run).toHaveBeenCalledTimes(3);
  database.close();
});

it("posts an ending whose turn stopped before its tool returned", async () => {
  const { engine, runtime, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const sent = engine.send(id, { prompt: "One" });
  const active = await turn();
  const stopped = engine.stop(id);
  engine.giveJobNotice(id, active.input.turnId, jobNotice("job-one"));
  active.finish();
  await stopped;
  await sent;
  expect(engine.jobDelivery(id, "job-one")).toEqual({ delivery: "held" });
  expect(runtime.run).toHaveBeenCalledOnce();
  database.close();
});

it("holds an ending from a quit without starting a turn or moving the thread", async () => {
  const { engine, runtime, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const { updatedAt } = engine.read(id);
  vi.spyOn(Date, "now").mockReturnValueOnce(updatedAt + 1000);
  engine.postJobNotice(id, jobNotice("job-one"), { held: true });
  expect(engine.isRunning(id)).toBe(false);
  expect(engine.read(id).updatedAt).toBe(updatedAt);
  const sent = engine.send(id, { prompt: "Go" });
  const active = await turn();
  expectJobResults(active.input, "job-one");
  active.finish();
  await sent;
  expect(runtime.run).toHaveBeenCalledOnce();
  database.close();
});

it("counts the endings an old journal gave a turn as reported, even one that was stopped", async () => {
  const { engine, database } = harness();
  const id = engine.create({ scope: "partition" });
  const journal = new ThreadJournal(database);
  const [notice] = journal.append(id, [{ type: "job.notice", notice: jobNotice("job-one") }]);
  assert(notice);
  journal.append(id, [
    {
      type: "turn.started",
      turnId: "old-turn",
      messageId: "old-message",
      host: true,
      jobNoticesThrough: notice.sequence,
    },
    { type: "turn.finished", turnId: "old-turn", outcome: "stopped", reason: "operator" },
    { type: "job.notice", notice: jobNotice("job-two") },
  ]);
  const reopened = harness(database);
  expect(reopened.engine.jobDelivery(id, "job-one")).toEqual({ delivery: "reported" });
  const sent = reopened.engine.send(id, { prompt: "Go" });
  const active = await reopened.turn();
  expectJobResults(active.input, "job-two");
  active.finish();
  await sent;
  database.close();
});

it("delivers a notice posted during a turn that then fails", async () => {
  const { engine, runtime, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  runtime.run.mockImplementationOnce(async (input) => {
    expectJobResults(input);
    engine.postJobNotice(id, jobNotice("job-one"));
    throw new Error("Runtime failed");
  });
  expect(await engine.send(id, { prompt: "One" })).toBe("failed");
  const woke = await turn();
  expectJobResults(woke.input, "job-one");
  woke.finish();
  await vi.waitFor(() => expect(engine.isRunning(id)).toBe(false));
  expect(hostTurns(engine, id)).toBe(1);
  database.close();
});

it("holds a notice whose host turn fails before the runtime starts", async () => {
  let fail = true;
  const { engine, runtime, turn, database } = harness(undefined, () => {
    if (fail) throw new Error("Worktree missing");
    return { cwd: "/workspace" };
  });
  const id = engine.create({ scope: "partition" });
  engine.postJobNotice(id, jobNotice("job-one"));
  await vi.waitFor(() => expect(engine.read(id).lastOutcome).toBe("failed"));
  expect(runtime.run).not.toHaveBeenCalled();
  fail = false;

  const sent = engine.send(id, { prompt: "Go" });
  const active = await turn();
  expectJobResults(active.input, "job-one");
  active.finish();
  await sent;
  expect(hostTurns(engine, id)).toBe(1);
  database.close();
});

it("moves an Asking thread without changing its messages and resolves the next turn in the worktree", async () => {
  let cwd = "/workspace/clone";
  const { engine, turn, database } = harness(new DatabaseSync(":memory:"), () => ({ cwd }));
  const id = engine.create({ scope: "partition", title: "Retry the port" });
  const first = engine.send(id, { prompt: "Why did this stop?" });
  (await turn()).finish();
  await first;

  cwd = "/workspace/thread";
  engine.land(id, {
    target: "fork-main",
    branch: `spi/${id}`,
    baseRef: "refs/remotes/origin/main",
    worktree: cwd,
    head: "a".repeat(40),
  });

  const next = engine.send(id, { prompt: "Make the change" });
  const second = await turn(1);
  expect(second.input.workspace).toEqual({ cwd });
  expect(second.input.thread.landsIn).toMatchObject({
    target: "fork-main",
    worktree: cwd,
    branch: `spi/${id}`,
  });
  second.finish();
  await next;
  expect(engine.read(id).messages.map(({ message }) => message.prompt)).toEqual([
    "Why did this stop?",
    "Make the change",
  ]);
  const reopened = harness(database).engine;
  expect(reopened.read(id)).toMatchObject({
    thread: { landsIn: { target: "fork-main", worktree: cwd } },
    messages: [
      { message: { prompt: "Why did this stop?" } },
      { message: { prompt: "Make the change" } },
    ],
  });
  database.close();
});

it("stores a published request by URL and keeps it across reloads", () => {
  const database = new DatabaseSync(":memory:");
  const initial = harness(database).engine;
  const id = initial.create({ scope: "partition", title: "Retry the port" });
  const { engine } = harness(database);
  const request = {
    forge: "github" as const,
    repository: "Azure/osdu-spi-partition",
    requestNumber: 42,
    url: "https://github.com/Azure/osdu-spi-partition/pull/42",
  };
  engine.publish(id, { head: "b".repeat(40), request });
  expect(engine.read(id).thread.request).toEqual(request);
  expect(engine.read(id).thread.pushedHead).toBe("b".repeat(40));
  expect(harness(database).engine.read(id).thread.request).toEqual(request);
  database.close();
});

it("keeps a pushed request across reloads, and drops one a later push did not confirm", () => {
  const database = new DatabaseSync(":memory:");
  const { engine } = harness(database);
  const reloaded = (id: string) => harness(database).engine.read(id).thread;
  const request = {
    forge: "github" as const,
    repository: "Azure/osdu-spi-partition",
    requestNumber: 42,
    url: "https://github.com/Azure/osdu-spi-partition/pull/42",
  };
  const landsIn = {
    target: "fork-main",
    branch: "spi/retry",
    baseRef: "refs/remotes/origin/main",
    worktree: "/worktree",
    head: "a".repeat(40),
  } as const;
  const own = engine.create({ scope: "partition", title: "Retry the port" });
  engine.land(own, landsIn);
  engine.publish(own, { head: "b".repeat(40), request });
  expect(reloaded(own)).toMatchObject({ request, pushedHead: "b".repeat(40) });
  engine.publish(own, { head: "c".repeat(40) });
  expect(reloaded(own)).toMatchObject({ pushedHead: "c".repeat(40) });
  expect(reloaded(own).request).toBeUndefined();

  const started = engine.create({ scope: "partition", title: "Fix the review" });
  engine.land(
    started,
    {
      ...landsIn,
      target: "request",
      forge: "github",
      repository: request.repository,
      requestNumber: 42,
      sourceBranch: "spi/retry",
    },
    request,
  );
  engine.publish(started, { head: "c".repeat(40) });
  expect(reloaded(started).request).toEqual(request);
  database.close();
});

it("round-trips where a thread started and loads an older thread without it", () => {
  const database = new DatabaseSync(":memory:");
  const initial = harness(database).engine;
  const upstream = initial.create({ scope: "program", startedOn: "upstream" });
  const older = initial.create({ scope: "program" });

  const reopened = harness(database).engine;
  expect(reopened.read(upstream).thread.startedOn).toBe("upstream");
  expect(reopened.read(older).thread).not.toHaveProperty("startedOn");
  database.close();
});

it("passes the host's workspace, context and tools, journals deltas in order and settles", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const attachments = [{ name: "Saved sweep", content: "Sweep at 08:02." }];
  const outcome = engine.send(id, { prompt: "Read the sweep", attachments });
  const running = await turn();
  expect(running.input).toMatchObject({
    workspace: { cwd: "/workspace" },
    context: { instructions: "Scope instructions.", attachments },
    tools: ["read_current"],
  });
  expect(engine.read(id).status).toBe("Working");
  running.events.delta("The ");
  running.events.delta("sweep.");
  running.finish();
  await expect(outcome).resolves.toBe("completed");
  expect(
    engine
      .eventsSince(id, 0)
      .filter((event) => event.type === "assistant.delta")
      .map((event) => event.text),
  ).toEqual(["The sweep."]);
  expect(engine.read(id)).toMatchObject({
    status: "Open",
    settledAt: null,
    lastOutcome: "completed",
    unread: true,
    turns: [{ text: "The sweep.", outcome: "completed" }],
  });
  database.close();
});

it("journals workspace preparation and one textless thinking mark per stretch, and reopens them", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "spi-threads-")), "journal.sqlite");
  try {
    const { engine, turn, database } = harness(new DatabaseSync(path), (preparation) => {
      preparation.started("clone");
      preparation.finished();
      return { cwd: "/workspace" };
    });
    const id = engine.create({ scope: "partition" });
    const outcome = engine.send(id, { prompt: "Why?" });
    const { events, finish } = await turn();
    events.thinking();
    events.thinking();
    events.delta("Because.");
    events.thinking();
    events.toolStarted({ callId: "read", name: "view", kind: "tool", arguments: {} });
    events.toolFinished({ callId: "read", outcome: "completed", result: "ok" });
    events.thinking();
    finish();
    await outcome;
    expect(engine.eventsSince(id, 0).map((event) => event.type)).toEqual([
      "thread.created",
      "message.sent",
      "turn.started",
      "workspace.started",
      "workspace.finished",
      "assistant.thinking",
      "assistant.thinking",
      "assistant.delta",
      "tool.started",
      "tool.finished",
      "assistant.thinking",
      "turn.finished",
    ]);
    expect(
      engine.eventsSince(id, 0).find((event) => event.type === "workspace.started"),
    ).toMatchObject({ operation: "clone" });
    database.close();
    const reopened = harness(new DatabaseSync(path));
    expect(reopened.engine.read(id)).toMatchObject({
      status: "Open",
      turns: [{ text: "Because.", outcome: "completed" }],
    });
    reopened.database.close();
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

it("drops a preparation end that arrives after the operator stopped the turn", async () => {
  let release: (() => void) | undefined;
  let preparation: WorkspacePreparation | undefined;
  const { engine, database } = harness(new DatabaseSync(":memory:"), (given) => {
    preparation = given;
    given.started("fetch");
    return new Promise((resolve) => {
      release = () => resolve({ cwd: "/workspace" });
    });
  });
  const id = engine.create({ scope: "partition" });
  const outcome = engine.send(id, { prompt: "Why?" });
  await vi.waitFor(() => expect(release).toBeDefined());
  const stopped = engine.stop(id);
  expect(() => preparation?.finished()).not.toThrow();
  release?.();
  await stopped;
  await expect(outcome).resolves.toBe("stopped");
  expect(engine.eventsSince(id, 0).map((event) => event.type)).toEqual([
    "thread.created",
    "message.sent",
    "turn.started",
    "workspace.started",
    "turn.finished",
  ]);
  database.close();
});

it("journals text through the redactor before a tool call and an approval request", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const outcome = engine.send(id, { prompt: "Run checks" });
  const { events, finish } = await turn();
  const fake = "fake".repeat(5);
  events.delta(`Checking token: ${fake}`);
  events.toolStarted({ callId: "check", name: "check", kind: "command", arguments: {} });
  events.delta(`Confirm password: ${fake}`);
  void events.requestApproval({ approvalId: "edit", kind: "edit", detail: "Edit file" });
  const journal = engine.eventsSince(id, 0).slice(-4);
  expect(journal).toMatchObject([
    { type: "assistant.delta", text: "Checking token: [redacted]" },
    { type: "tool.started" },
    { type: "assistant.delta", text: "Confirm password: [redacted]" },
    { type: "approval.requested" },
  ]);
  expect(JSON.stringify(journal).includes(fake)).toBe(false);
  finish();
  await expect(outcome).resolves.toBe("completed");
  database.close();
});

it.each([
  {
    name: "a YAML password",
    path: "/wt/app.yaml",
    diff: "@@ -1 +1 @@\n-password: oldSyntheticValue1\n+password: newSyntheticValue2\n",
  },
  {
    name: "a token assignment",
    path: "/wt/Auth.java",
    diff: "@@ -1 +1 @@\n-    String token = request.getHeader(name);\n+    String token = request.getParameter(name);\n",
  },
  {
    name: "an API key lookup",
    path: "/wt/client.ts",
    diff: "@@ -1 +1 @@\n-const apiKey = process.env.OLD_NAME;\n+const api_key = settings.lookup;\n",
  },
  {
    name: "an env example",
    path: "/wt/.env.example",
    diff: "@@ -0,0 +1 @@\n+CLIENT_SECRET=replace-me-synthetic\n",
  },
  {
    name: "an assignment-shaped path",
    path: "/wt/token=abcdefghijklmnop/file.ts",
    diff: "+x\n",
  },
  {
    name: "an empty diff",
    path: "/wt/new.ts",
    diff: "",
  },
])("refuses an asking write with $name", async ({ path, diff }) => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const outcome = engine.send(id, { prompt: "Edit" });
  const { events, finish } = await turn();
  await expect(
    events.requestApproval({ approvalId: "edit", kind: "write", detail: path, path, diff }),
  ).resolves.toBe(false);
  expect(engine.decideApproval(id, engine.read(id).turns[0]?.id ?? "", "edit", true)).toBe(false);
  const approval = engine
    .eventsSince(id, 0)
    .find((event) => event.type === "approval.requested" && event.approvalId === "edit");
  expect(approval).toMatchObject({
    type: "approval.requested",
    asked: false,
    reason: expect.stringMatching(
      /secret, so it can't be shown for approval|no diff to show for approval/,
    ),
  });
  finish();
  await outcome;
  database.close();
});

it("keeps a secret split by a thinking mark out of the journal", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const outcome = engine.send(id, { prompt: "Show it" });
  const { events, finish } = await turn();
  const secret = `ghp_${"x".repeat(36)}`;
  events.delta(`Token ${secret.slice(0, 20)}`);
  events.thinking();
  events.delta(`${secret.slice(20)} found.`);
  finish();
  await expect(outcome).resolves.toBe("completed");
  const journal = engine.eventsSince(id, 0);
  expect(journal.map(({ type }) => type)).toContain("assistant.thinking");
  const written = JSON.stringify(journal);
  expect([secret.slice(0, 20), secret.slice(20)].filter((half) => written.includes(half))).toEqual(
    [],
  );
  expect(engine.read(id).turns[0]?.text).toBe("Token [redacted] found.");
  database.close();
});

it("will not delete a thread while a command or turn is running", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const outcome = engine.send(id, { prompt: "Run it" });
  const active = await turn();
  active.events.toolStarted({ callId: "command", name: "bash", kind: "command", arguments: {} });
  expect(() => engine.delete(id)).toThrow("Stop the thread");
  expect(engine.list()).toContainEqual(expect.objectContaining({ id }));
  active.finish();
  await outcome;
  engine.delete(id);
  expect(engine.list()).not.toContainEqual(expect.objectContaining({ id }));
  database.close();
});

it("commits the journal and synchronous host writes before changing memory or delivering delete", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE host_delete (thread_id TEXT PRIMARY KEY)");
  const { engine } = harness(database);
  const id = engine.create({ scope: "partition" });
  const events: ThreadEvent[] = [];
  engine.subscribe(id, 0, { send: (batch) => events.push(...batch) });

  engine.delete(id, () => {
    expect(database.isTransaction).toBe(true);
    expect(engine.list()).toContainEqual(expect.objectContaining({ id }));
    database.prepare("INSERT INTO host_delete VALUES (?)").run(id);
  });
  await Promise.resolve();

  expect(engine.list()).toEqual([]);
  expect(() => engine.read(id)).toThrow("Unknown thread");
  expect(() => engine.subscribe(id, 0, { send() {} })).toThrow("Unknown thread");
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(id),
  ).toEqual({ count: 0 });
  expect(database.prepare("SELECT thread_id FROM host_delete").all()).toEqual([{ thread_id: id }]);
  expect(events.filter(({ type }) => type === "thread.deleted")).toHaveLength(1);
  database.close();
});

it("deletes an unreadable thread through the transition boundary", async () => {
  const database = new DatabaseSync(":memory:");
  const { engine } = harness(database);
  const id = engine.create({ scope: "partition" });
  database.prepare("INSERT INTO thread_engine_journal VALUES (?, 2, 0, '{')").run(id);
  const reopened = harness(database).engine;

  expect(reopened.list()).toContainEqual(expect.objectContaining({ id, status: "Can't be read" }));
  await expect(
    reopened.transition(id, async () => reopened.delete(id, () => "kept")),
  ).resolves.toBe("kept");

  expect(reopened.list()).not.toContainEqual(expect.objectContaining({ id }));
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(id),
  ).toEqual({ count: 0 });
  database.close();
});

it("rolls back a failed delete without changing state or emitting an event", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE host_delete (thread_id TEXT PRIMARY KEY)");
  const { engine } = harness(database);
  const id = engine.create({ scope: "partition" });
  const events: ThreadEvent[] = [];
  engine.subscribe(id, 0, { send: (batch) => events.push(...batch) });
  await Promise.resolve();
  events.length = 0;

  expect(() =>
    engine.delete(id, () => {
      database.prepare("INSERT INTO host_delete VALUES (?)").run(id);
      throw new Error("synthetic host failure");
    }),
  ).toThrow("synthetic host failure");
  await Promise.resolve();

  expect(engine.list()).toContainEqual(expect.objectContaining({ id }));
  expect(database.prepare("SELECT thread_id FROM host_delete").all()).toEqual([]);
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(id),
  ).toEqual({ count: 1 });
  expect(events.filter(({ type }) => type === "thread.deleted")).toEqual([]);
  database.close();
});

it("returns the original reason when SQLite already rolled back the delete", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE host_delete (thread_id TEXT PRIMARY KEY);
    CREATE TRIGGER refuse_delete BEFORE INSERT ON host_delete
    BEGIN SELECT RAISE(ROLLBACK, 'synthetic automatic rollback'); END;
  `);
  const { engine } = harness(database);
  const id = engine.create({ scope: "partition" });

  expect(() =>
    engine.delete(id, () => {
      database.prepare("INSERT INTO host_delete VALUES (?)").run(id);
    }),
  ).toThrow("synthetic automatic rollback");

  expect(database.isTransaction).toBe(false);
  expect(engine.list()).toContainEqual(expect.objectContaining({ id }));
  database.close();
});

it("recovers a strict final tombstone behind damaged rows in one transaction", async () => {
  const database = new DatabaseSync(":memory:");
  const first = harness(database);
  const deleted = first.engine.create({ scope: "partition" });
  const healthy = first.engine.create({ scope: "storage" });
  database.prepare("INSERT INTO thread_engine_journal VALUES (?, 2, 0, '{')").run(deleted);
  database
    .prepare("INSERT INTO thread_engine_journal VALUES (?, 3, 1, ?)")
    .run(deleted, JSON.stringify({ type: "thread.deleted" }));
  database.exec("CREATE TABLE host_recovery (thread_id TEXT PRIMARY KEY)");

  const reopened = harness(database, undefined, (id) => {
    expect(database.isTransaction).toBe(true);
    database.prepare("INSERT INTO host_recovery VALUES (?)").run(id);
  });

  expect(reopened.engine.list().map(({ id }) => id)).toEqual([healthy]);
  expect(database.prepare("SELECT thread_id FROM host_recovery").all()).toEqual([
    { thread_id: deleted },
  ]);
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(deleted),
  ).toEqual({ count: 0 });
  database.close();
});

it("does not treat a tombstone followed by another row as deleted", () => {
  const database = new DatabaseSync(":memory:");
  const id = harness(database).engine.create({ scope: "partition" });
  database
    .prepare("INSERT INTO thread_engine_journal VALUES (?, 2, 1, ?)")
    .run(id, JSON.stringify({ type: "thread.deleted" }));
  database
    .prepare("INSERT INTO thread_engine_journal VALUES (?, 3, 2, ?)")
    .run(id, JSON.stringify({ type: "thread.seen", seenSequence: 1 }));

  const reopened = harness(database).engine;

  expect(reopened.list()).toContainEqual(expect.objectContaining({ id, sequence: 3 }));
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(id),
  ).toEqual({ count: 3 });
  database.close();
});

it("does not let a NUL-suffixed thread id alias a live thread", () => {
  const database = new DatabaseSync(":memory:");
  const id = harness(database).engine.create({ scope: "partition" });
  const recovered: string[] = [];
  database
    .prepare("INSERT INTO thread_engine_journal VALUES (?, 1, 1, ?)")
    .run(`${id}\0suffix`, JSON.stringify({ type: "thread.deleted" }));

  const reopened = harness(database, undefined, (threadId) => recovered.push(threadId)).engine;

  expect(reopened.list()).toContainEqual(expect.objectContaining({ id }));
  expect(recovered).toEqual([]);
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(id),
  ).toEqual({ count: 1 });
  database.close();
});

it("sets aside a NUL-damaged tombstone payload instead of deleting the thread", () => {
  const database = new DatabaseSync(":memory:");
  const id = harness(database).engine.create({ scope: "partition" });
  database
    .prepare("INSERT INTO thread_engine_journal VALUES (?, 2, 1, ?)")
    .run(id, `${JSON.stringify({ type: "thread.deleted" })}\0garbage`);

  const reopened = harness(database).engine;

  expect(reopened.list()).toContainEqual(
    expect.objectContaining({ id, status: "Can't be read", sequence: 2 }),
  );
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(id),
  ).toEqual({ count: 2 });
  database.close();
});

it("withholds a legacy tombstone and retries its row-preserving recovery on the next open", () => {
  const database = new DatabaseSync(":memory:");
  const first = harness(database);
  const deleted = first.engine.create({ scope: "partition" });
  database
    .prepare("INSERT INTO thread_engine_journal VALUES (?, 2, 1, ?)")
    .run(deleted, JSON.stringify({ type: "thread.deleted" }));

  const failed = harness(database, undefined, () => {
    throw new Error("synthetic recovery failure");
  });
  expect(failed.engine.list()).toEqual([]);
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(deleted),
  ).toEqual({ count: 2 });

  const recovered = harness(database);
  expect(recovered.engine.list()).toEqual([]);
  expect(
    database
      .prepare("SELECT count(*) AS count FROM thread_engine_journal WHERE thread_id = ?")
      .get(deleted),
  ).toEqual({ count: 0 });
  database.close();
});

it("stops by operator request, releases approvals and ignores callbacks from the stopped turn", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const outcome = engine.send(id, { prompt: "Check something" });
  const running = await turn();
  const approval = running.events.requestApproval({
    approvalId: "ap-1",
    kind: "edit",
    detail: "edit file",
  });
  expect(engine.read(id).status).toBe("Waiting on you");
  expect(engine.activeTurnCount()).toBe(1);
  const stopped = engine.stop(id);
  expect(engine.activeTurnCount()).toBe(1);
  expect(running.input.signal.aborted).toBe(true);
  await expect(approval).resolves.toBe(false);
  running.events.delta("late");
  running.finish();
  await stopped;
  expect(engine.activeTurnCount()).toBe(0);
  await expect(outcome).resolves.toBe("stopped");
  expect(engine.eventsSince(id, 0).at(-1)).toMatchObject({
    type: "turn.finished",
    outcome: "stopped",
    reason: "operator",
  });
  expect(engine.read(id)).toMatchObject({
    status: "Open",
    unread: true,
    turns: [{ text: "", approvals: [{ end: { type: "approval.cancelled" } }] }],
  });
  database.close();
});

it("keeps approvals in different threads isolated and applies no declined edit", async () => {
  const { engine, turn, database } = harness();
  const firstId = engine.create({ scope: "partition" });
  const secondId = engine.create({ scope: "storage" });
  const firstOutcome = engine.send(firstId, { prompt: "Edit partition" });
  const first = await turn();
  const secondOutcome = engine.send(secondId, { prompt: "Edit storage" });
  const second = await turn(1);
  let file = "before";
  const firstApproval = first.events
    .requestApproval({ approvalId: "edit", kind: "edit", detail: "partition.ts" })
    .then((approved) => {
      if (approved) file = "partition";
    });
  const secondApproval = second.events
    .requestApproval({ approvalId: "edit", kind: "edit", detail: "storage.ts" })
    .then((approved) => {
      if (approved) file = "storage";
    });

  expect(engine.decideApproval(secondId, first.input.turnId, "edit", true)).toBe(false);
  expect(engine.decideApproval(firstId, first.input.turnId, "edit", false)).toBe(true);
  await firstApproval;
  expect(file).toBe("before");
  expect(engine.read(secondId).status).toBe("Waiting on you");
  expect(engine.decideApproval(secondId, second.input.turnId, "edit", true)).toBe(true);
  await secondApproval;
  expect(file).toBe("storage");
  first.finish();
  second.finish();
  await Promise.all([firstOutcome, secondOutcome]);
  database.close();
});

it("stops a queued message sent while the stopped turn is still releasing its session", async () => {
  let resolved = 0;
  const { engine, runtime, turn, database } = harness(new DatabaseSync(":memory:"), () => {
    resolved++;
    return { cwd: "/workspace" };
  });
  const id = engine.create({ scope: "partition" });
  const first = engine.send(id, { prompt: "First" });
  const running = await turn();
  const stopped = engine.stop(id);
  expect(engine.eventsSince(id, 0).at(-1)).toMatchObject({ type: "turn.finished" });
  const second = engine.send(id, { prompt: "Second" });
  const stoppedAgain = engine.stop(id);
  running.finish();
  await Promise.all([stopped, stoppedAgain]);
  await expect(first).resolves.toBe("stopped");
  await expect(second).resolves.toBe("stopped");
  expect(runtime.run).toHaveBeenCalledTimes(1);
  expect(resolved).toBe(1);
  expect(engine.eventsSince(id, 0).slice(-2)).toMatchObject([
    { type: "turn.started" },
    { type: "turn.finished", outcome: "stopped", reason: "operator" },
  ]);
  expect(engine.read(id).turns.map(({ outcome }) => outcome)).toEqual(["stopped", "stopped"]);
  database.close();
});

it("retains the runtime stop reason in the journal and timeline and settles open effects", async () => {
  const { engine, runtime, turn, database } = harness();
  runtime.run.mockImplementationOnce(async (_input, events) => {
    events.toolStarted({ callId: "read", name: "view", kind: "tool", arguments: null });
    void events.requestApproval({ approvalId: "pending", kind: "read", detail: "Another read" });
    return { outcome: "stopped", reason: "refused-tool" };
  });
  const id = engine.create({ scope: "partition" });
  await expect(engine.send(id, { prompt: "Read a file" })).resolves.toBe("stopped");
  expect(engine.eventsSince(id, 0).slice(-3)).toMatchObject([
    { type: "tool.cancelled", reason: "refused-tool", effectState: "not known" },
    { type: "approval.cancelled", reason: "refused-tool" },
    { type: "turn.finished", outcome: "stopped", reason: "refused-tool" },
  ]);
  expect(engine.read(id).turns).toMatchObject([{ outcome: "stopped", stopReason: "refused-tool" }]);
  const followUp = engine.send(id, { prompt: "Continue" });
  const next = await turn();
  expect(next.input.context.instructions).toContain("Copilot stopped after a refused tool call.");
  next.finish();
  await followUp;
  database.close();
});

it("says a send was recorded only once its message is in the journal", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const refuse = (type: string) =>
    database.exec(`
      CREATE TEMP TRIGGER refuse_write BEFORE INSERT ON thread_engine_journal
      WHEN json_extract(NEW.payload, '$.type') = '${type}'
      BEGIN SELECT RAISE(ABORT, 'cannot write ${type}'); END
    `);
  refuse("message.sent");
  const before = vi.fn();
  await expect(engine.send(id, { prompt: "Not kept" }, before)).rejects.toThrow(
    "cannot write message.sent",
  );
  expect(before).not.toHaveBeenCalled();
  expect(engine.read(id).messages).toEqual([]);
  database.exec("DROP TRIGGER refuse_write");

  refuse("turn.finished");
  const after = vi.fn();
  const sent = engine.send(id, { prompt: "Kept" }, after);
  expect(after).toHaveBeenCalledTimes(1);
  (await turn()).finish();
  await expect(sent).rejects.toThrow("cannot write turn.finished");
  expect(after).toHaveBeenCalledTimes(1);
  expect(engine.read(id).messages.map(({ message }) => message.prompt)).toEqual(["Kept"]);
  database.exec("DROP TRIGGER refuse_write");
  database.close();
});

it("rolls back incomplete cancellation but still signals stop and denies pending approvals", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const outcome = engine.send(id, { prompt: "Run checks" });
  const running = await turn();
  running.events.toolStarted({ callId: "call-1", name: "check", kind: "command", arguments: {} });
  const approval = running.events.requestApproval({
    approvalId: "ap-1",
    kind: "edit",
    detail: "edit file",
  });
  const before = engine.eventsSince(id, 0);
  expect(engine.decideApproval(id, "old-turn", "ap-1", true)).toBe(false);
  database.exec(`
    CREATE TEMP TRIGGER refuse_finish BEFORE INSERT ON thread_engine_journal
    WHEN json_extract(NEW.payload, '$.type') = 'turn.finished'
    BEGIN SELECT RAISE(ABORT, 'cannot write turn finish'); END
  `);
  await expect(engine.stop(id)).rejects.toThrow("cannot write turn finish");
  expect(engine.eventsSince(id, 0)).toEqual(before);
  expect(engine.read(id).status).toBe("Waiting on you");
  expect(running.input.signal.aborted).toBe(true);
  await expect(approval).resolves.toBe(false);
  expect(engine.decideApproval(id, running.input.turnId, "ap-1", true)).toBe(false);
  database.exec("DROP TRIGGER refuse_finish");

  running.finish();
  await expect(outcome).resolves.toBe("stopped");
  expect(engine.read(id).turns[0]?.tools[0]?.end).toMatchObject({
    type: "tool.cancelled",
    processState: "not known",
  });
  database.close();
});

it("runs two durable queued messages in their original send order", async () => {
  const { engine, runtime, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const outcomes = ["one", "two", "three"].map((prompt) => engine.send(id, { prompt }));
  expect(engine.read(id).messages.map((message) => message.status)).toEqual([
    "started",
    "queued",
    "queued",
  ]);
  for (const [index, prompt] of ["one", "two", "three"].entries()) {
    const running = await turn(index);
    expect(runtime.run).toHaveBeenCalledTimes(index + 1);
    expect(running.input.message.prompt).toBe(prompt);
    running.finish();
  }
  await expect(Promise.all(outcomes)).resolves.toEqual(["completed", "completed", "completed"]);
  database.close();
});

it("keeps a tool running for 400 seconds and journals its arguments, result, size and duration", async () => {
  vi.useFakeTimers();
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const outcome = engine.send(id, { prompt: "Run a long check" });
  const running = await turn();
  running.events.toolStarted({
    callId: "call-1",
    name: "check",
    kind: "command",
    arguments: { task: "long" },
  });
  await vi.advanceTimersByTimeAsync(400_000);
  expect(running.input.signal.aborted).toBe(false);
  expect(engine.read(id).status).toBe("Working");
  running.events.toolFinished({ callId: "call-1", outcome: "completed", result: "été" });
  running.finish();
  await expect(outcome).resolves.toBe("completed");
  expect(engine.read(id).turns[0]?.tools).toEqual([
    {
      start: expect.objectContaining({ callId: "call-1", arguments: { task: "long" } }),
      end: expect.objectContaining({
        callId: "call-1",
        result: "été",
        resultBytes: Buffer.byteLength(JSON.stringify("été")),
        durationMs: 400_000,
      }),
    },
  ]);
  database.close();
});

it("cancels interrupted work on disk once, leaves process fate unknown and starts no turn on reopening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spi-threads-"));
  try {
    const path = join(dir, "journal.sqlite");
    const first = harness(new DatabaseSync(path));
    const id = first.engine.create({ scope: "partition" });
    void first.engine.send(id, { prompt: "Run checks" });
    const running = await first.turn();
    running.events.delta("Partial reply\nunfinished line");
    running.events.toolStarted({
      callId: "call-crash",
      name: "check",
      kind: "command",
      arguments: {},
    });
    let editApplied = false;
    void running.events
      .requestApproval({
        approvalId: "ap-crash",
        kind: "edit",
        detail: "edit file",
      })
      .then((approved) => {
        if (approved) editApplied = true;
      });
    const fakeBlock = `  ${"fixture".repeat(2400)}\n`;
    running.events.delta("client-key-data: |\n");
    running.events.delta(fakeBlock);
    running.events.delta("After the block\n");
    const unfinished = "x".repeat(16 * 1024);
    running.events.delta(unfinished);
    void first.engine.send(id, { prompt: "Queued before crash" });
    first.database.close();

    const second = harness(new DatabaseSync(path));
    await Promise.resolve();
    const events = second.engine.eventsSince(id, 0);
    expect(second.runtime.run).not.toHaveBeenCalled();
    expect(second.engine.read(id)).toMatchObject({
      status: "Open",
      messages: [{ status: "started" }, { status: "cancelled" }],
      turns: [
        {
          outcome: "cancelled",
          partialTextSeen: "not known",
          text: "Partial reply\nunfinished line[redacted]\nAfter the block\n",
          tools: [
            { end: { type: "tool.cancelled", reason: "restart", processState: "not known" } },
          ],
          approvals: [{ end: { type: "approval.cancelled", reason: "restart" } }],
        },
      ],
    });
    expect(events.filter((event) => event.type === "turn.started")).toHaveLength(1);
    expect(events.some((event) => event.type === "tool.finished")).toBe(false);
    expect(editApplied).toBe(false);
    second.database.close();

    const third = harness(new DatabaseSync(path));
    expect(third.runtime.run).not.toHaveBeenCalled();
    expect(third.engine.eventsSince(id, 0)).toEqual(events);
    const followUp = third.engine.send(id, { prompt: "Inspect what happened" });
    const next = await third.turn();
    expect(next.input.message.prompt).toBe("Inspect what happened");
    expect(next.input.context.instructions).toContain(running.input.turnId);
    expect(next.input.context.instructions).toContain("call-crash");
    expect(next.input.context.instructions).toContain("ap-crash");
    expect(next.input.context.instructions).toContain("not known");
    next.events.toolFinished({ callId: "call-crash", outcome: "failed", result: null });
    expect(third.engine.read(id).turns[1]?.tools).toEqual([]);
    next.finish();
    await followUp;

    const later = third.engine.send(id, { prompt: "Move on" });
    const fresh = await third.turn(1);
    expect(fresh.input.context.instructions).toBe("Scope instructions.");
    fresh.finish();
    await later;
    third.database.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("subscribes after a sequence and delivers only that thread's later events across catch-up and live writes", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const other = engine.create({ scope: "storage" });
  const outcome = engine.send(id, { prompt: "Check partition" });
  const running = await turn();
  const seen: ThreadEvent[] = [];
  const unsubscribe = engine.subscribe(id, 2, {
    send(events) {
      seen.push(...events);
      if (seen.length === 2) running.events.delta("live\n");
    },
  });
  running.events.delta("catch-up\n");
  engine.send(other, { prompt: "Check storage" }).catch(() => {});
  const sibling = await turn(1);
  sibling.finish();
  await Promise.resolve();
  await Promise.resolve();
  expect(seen.map((event) => [event.sequence, event.type])).toEqual([
    [3, "turn.started"],
    [4, "assistant.delta"],
    [5, "assistant.delta"],
  ]);
  expect(seen.every((event) => event.threadId === id)).toBe(true);
  unsubscribe();
  running.finish();
  await outcome;
  expect(seen).toHaveLength(3);
  database.close();
});

it("tells a subscriber with nothing to read that it is up to date, once", async () => {
  const { engine, database } = harness();
  const id = engine.create({ scope: "partition" });
  const batches: ThreadEvent[][] = [];
  engine.subscribe(id, 1, { send: (events) => batches.push([...events]) });
  await Promise.resolve();
  expect(batches).toEqual([[]]);
  engine.rename(id, "Partition");
  await Promise.resolve();
  expect(batches.map((batch) => batch.length)).toEqual([0, 1]);
  database.close();
});

it("tells a subscriber once when its thread cannot be read", async () => {
  const { engine, database } = harness();
  const id = engine.create({ scope: "partition" });
  const [send, failed] = [vi.fn(), vi.fn()];
  database.exec("ALTER TABLE thread_engine_journal RENAME TO gone");
  engine.subscribe(id, 1, { send, failed });
  await Promise.resolve();
  expect(send).not.toHaveBeenCalled();
  expect(failed).toHaveBeenCalledTimes(1);
  database.close();
});

it("stores manual settlement and a hand-unsettled hold, and refuses both running states", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-01T10:00:00Z"));
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const waiting = engine.send(id, { prompt: "Inspect" });
  const first = await turn();
  expect(engine.settle(id)).toBe(false);
  const approval = first.events.requestApproval({
    approvalId: "approval",
    kind: "read",
    detail: "Read the tree",
  });
  expect(engine.settle(id)).toBe(false);
  expect(engine.read(id).status).toBe("Waiting on you");
  engine.decideApproval(id, first.input.turnId, "approval", true);
  await approval;
  first.finish();
  await waiting;

  const activity = engine.read(id).updatedAt;
  expect(engine.settle(id)).toBe(true);
  expect(engine.read(id)).toMatchObject({
    status: "Settled",
    settledAt: activity,
    updatedAt: activity,
  });
  expect(engine.eventsSince(id, 0).at(-1)).toMatchObject({
    type: "thread.settled",
    reason: "operator",
    settledAt: activity,
  });

  engine.unsettle(id);
  vi.setSystemTime(new Date("2026-11-09T10:00:00Z"));
  engine.autoSettle();
  expect(engine.read(id).status).toBe("Open");

  const followUp = engine.send(id, { prompt: "Continue" });
  const second = await turn(1);
  second.finish();
  await followUp;
  vi.setSystemTime(new Date("2026-11-17T10:00:00Z"));
  engine.autoSettle();
  expect(engine.read(id).status).toBe("Settled");
  expect(engine.eventsSince(id, 0).at(-1)).toMatchObject({
    type: "thread.settled",
    reason: "inactivity",
  });
  database.close();
});

it("auto-settles from the last update instead of an older turn's activity", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-01T10:00:00Z"));
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const outcome = engine.send(id, { prompt: "Finish the work" });
  (await turn()).finish();
  await outcome;
  const activeAt = engine.read(id).activeAt;

  vi.setSystemTime(new Date("2026-11-10T10:00:00Z"));
  engine.publish(id, {
    head: "b".repeat(40),
    request: {
      forge: "github",
      repository: "Azure/osdu-spi-partition",
      requestNumber: 42,
      url: "https://github.com/Azure/osdu-spi-partition/pull/42",
    },
  });
  expect(engine.read(id)).toMatchObject({ status: "Open", activeAt });
  expect(engine.autoSettle()).toBe(0);
  expect(engine.read(id).status).toBe("Open");

  vi.setSystemTime(new Date("2026-11-18T10:00:00Z"));
  expect(engine.autoSettle()).toBe(1);
  expect(engine.read(id).status).toBe("Settled");
  database.close();
});

type Act = "hand" | "idle" | "reopen" | "undo" | "message" | "ask" | "push" | "seen";
it.each<[string, Act[], ThreadSummary["status"], boolean]>([
  ["never settled", [], "Open", false],
  ["settled by hand", ["hand"], "Settled", true],
  ["settled by hand, then again, then left idle", ["hand", "hand", "idle"], "Settled", true],
  ["settled by hand, then seen and pushed", ["hand", "seen", "push"], "Settled", true],
  ["settled by inactivity", ["idle"], "Settled", false],
  [
    "settled by inactivity, then by hand, which records nothing",
    ["idle", "hand"],
    "Settled",
    false,
  ],
  [
    "settled by inactivity, then reopened and settled by hand",
    ["idle", "reopen", "hand"],
    "Settled",
    true,
  ],
  ["settled by inactivity, then a message", ["idle", "message"], "Open", false],
  ["settled by hand, then a message", ["hand", "message"], "Open", false],
  ["settled by hand, then a message running", ["hand", "ask"], "Working", false],
  ["settled by hand, then a message, then idle", ["hand", "message", "idle"], "Settled", false],
  ["settled by hand, then reopened", ["hand", "reopen"], "Open", false],
  ["settled by hand, then undone", ["hand", "undo"], "Open", false],
  ["settled by hand, then undone, then idle", ["hand", "undo", "idle"], "Settled", false],
  [
    "settled by hand, then reopened and idle, which holds it",
    ["hand", "reopen", "idle"],
    "Open",
    false,
  ],
  ["settled by hand, reopened, then by hand", ["hand", "reopen", "hand"], "Settled", true],
])(
  "marks a thread done only while the operator's settlement stands: %s",
  async (_, acts, status, markedDone) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T10:00:00Z"));
    const { engine, turn, database } = harness();
    const id = engine.create({ scope: "partition" });
    for (const act of acts) {
      vi.setSystemTime(Date.now() + 1000);
      if (act === "hand") engine.settle(id);
      else if (act === "idle") engine.autoSettle(Date.now() + 8 * 24 * 60 * 60 * 1000);
      else if (act === "reopen") engine.unsettle(id);
      else if (act === "undo") engine.unsettle(id, { restore: true });
      else if (act === "seen") engine.seen(id, 1);
      else if (act === "push") engine.publish(id, { head: "a".repeat(40) });
      else {
        const sent = engine.send(id, { prompt: "Continue" });
        const running = await turn();
        if (act === "ask") continue;
        running.finish();
        await sent;
      }
    }
    const said = (from: ThreadEngine<string>) => {
      const summary = from.list().find((listed) => listed.id === id);
      return { status: summary?.status, markedDone: summary?.markedDone };
    };
    const mark = markedDone ? true : undefined;
    expect(said(engine)).toEqual({ status, markedDone: mark });
    const replayed = said(harness(database).engine);
    expect(replayed).toEqual({ status: status === "Working" ? "Open" : status, markedDone: mark });
    database.close();
  },
);

it.each([
  ["operator", true],
  ["inactivity", undefined],
])("marks a journal settled by %s before held was recorded", (reason, markedDone) => {
  const { engine, database } = harness();
  const id = engine.create({ scope: "partition" });
  const at = engine.read(id).updatedAt;
  database
    .prepare(
      "INSERT INTO thread_engine_journal (thread_id, sequence, at, payload) VALUES (?, 2, ?, ?)",
    )
    .run(id, at, JSON.stringify({ type: "thread.settled", reason, settledAt: at }));
  expect(harness(database).engine.read(id).markedDone).toBe(markedDone);
  database.close();
});

it("restores the hand-unsettled state from before an ordinary Undo", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-01T10:00:00Z"));
  const { engine, database } = harness();
  const id = engine.create({ scope: "partition" });

  expect(engine.settle(id)).toBe(true);
  engine.unsettle(id, { restore: true });
  vi.setSystemTime(new Date("2026-11-09T10:00:00Z"));
  engine.autoSettle();
  expect(engine.read(id).status).toBe("Settled");

  engine.unsettle(id);
  expect(engine.settle(id)).toBe(true);
  engine.unsettle(id, { restore: true });
  vi.setSystemTime(new Date("2026-11-17T10:00:00Z"));
  engine.autoSettle();
  expect(engine.read(id).status).toBe("Open");
  database.close();
});

it("keeps the last outcome and unread finish across settlement and reopen", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const first = engine.send(id, { prompt: "First" });
  (await turn()).finish();
  await first;
  expect(engine.read(id)).toMatchObject({
    status: "Open",
    lastOutcome: "completed",
    unread: true,
  });
  engine.settle(id);
  expect(engine.read(id)).toMatchObject({
    status: "Settled",
    lastOutcome: "completed",
    unread: true,
  });
  engine.unsettle(id);
  expect(engine.read(id)).toMatchObject({
    status: "Open",
    lastOutcome: "completed",
    unread: true,
  });
  engine.seen(id, engine.read(id).sequence);
  expect(engine.read(id).unread).toBe(false);

  const second = engine.send(id, { prompt: "Second" });
  (await turn(1)).finish();
  await second;
  expect(engine.read(id)).toMatchObject({ lastOutcome: "completed", unread: true });
  const writes = engine.eventsSince(id, 0).length;
  engine.seen(id, 1);
  engine.seen(id, engine.read(id).sequence + 1);
  expect(engine.eventsSince(id, 0)).toHaveLength(writes);
  engine.seen(id, engine.read(id).sequence);
  expect(engine.read(id).unread).toBe(false);

  const stopped = engine.send(id, { prompt: "Third" });
  await turn(2);
  vi.useFakeTimers();
  const stopping = engine.stop(id);
  await vi.advanceTimersByTimeAsync(1500);
  await stopping;
  await stopped;
  expect(engine.read(id)).toMatchObject({
    status: "Open",
    lastOutcome: "stopped",
    unread: true,
  });
  database.close();
});

it("keeps a new active turn readable as Working or Waiting without inventing an unread finish", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const sent = engine.send(id, { prompt: "Inspect" });
  const running = await turn();
  expect(engine.read(id)).toMatchObject({
    status: "Working",
    unread: false,
  });
  const approval = running.events.requestApproval({
    approvalId: "read",
    kind: "read",
    detail: "Read the tree",
  });
  expect(engine.read(id)).toMatchObject({
    status: "Waiting on you",
    unread: false,
  });
  engine.decideApproval(id, running.input.turnId, "read", true);
  await approval;
  running.finish();
  await sent;
  database.close();
});

it("keeps a prior unread finish while the next turn is active", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const first = engine.send(id, { prompt: "First" });
  (await turn()).finish();
  await first;
  const next = engine.send(id, { prompt: "Second" });
  const running = await turn(1);
  expect(engine.read(id)).toMatchObject({
    status: "Working",
    lastOutcome: "completed",
    unread: true,
  });
  running.finish();
  await next;
  database.close();
});

it.each(["failed", "stopped", "cancelled"] as const)(
  "records a %s finish as unseen beyond the last seen sequence",
  async (outcome) => {
    vi.useFakeTimers();
    const { engine, runtime, turn, database } = harness();
    const id = engine.create({ scope: "partition" });
    engine.seen(id, 1);
    if (outcome === "failed") runtime.run.mockRejectedValueOnce(new Error("Synthetic failure"));
    const sent = engine.send(id, { prompt: "Inspect" });
    if (outcome !== "failed") await turn();

    if (outcome === "stopped") {
      const stopping = engine.stop(id);
      await vi.advanceTimersByTimeAsync(1500);
      await stopping;
    } else if (outcome === "cancelled") {
      const closing = engine.shutdown();
      await vi.advanceTimersByTimeAsync(1500);
      await closing;
    }
    await sent;
    expect(engine.read(id)).toMatchObject({
      status: "Open",
      lastOutcome: outcome,
      unread: true,
    });
    database.close();
  },
);

it("moves activeAt only on creation, send and turn finish", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-01T10:00:00Z"));
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const created = engine.read(id).activeAt;

  vi.setSystemTime(new Date("2026-11-01T11:00:00Z"));
  const sent = engine.send(id, { prompt: "Inspect" });
  const sentAt = engine.read(id).activeAt;
  expect(sentAt).toBeGreaterThan(created);
  const running = await turn();

  vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
  const approval = running.events.requestApproval({
    approvalId: "read",
    kind: "read",
    detail: "Read the repository",
  });
  expect(engine.read(id).activeAt).toBe(sentAt);
  engine.decideApproval(id, running.input.turnId, "read", true);
  await approval;

  vi.setSystemTime(new Date("2026-11-01T13:00:00Z"));
  running.finish();
  await sent;
  const finished = engine.read(id).activeAt;
  expect(finished).toBeGreaterThan(sentAt);

  vi.setSystemTime(new Date("2026-11-01T14:00:00Z"));
  engine.settle(id);
  expect(engine.read(id).activeAt).toBe(finished);
  engine.seen(id, engine.read(id).sequence);
  expect(engine.read(id).activeAt).toBe(finished);
  engine.unsettle(id);
  expect(engine.read(id).activeAt).toBe(finished);
  database.close();
});

it("auto-settles an old idle journal while reopening it", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-01T10:00:00Z"));
  const directory = mkdtempSync(join(tmpdir(), "spi-thread-settlement-"));
  const path = join(directory, "threads.db");
  const database = new DatabaseSync(path);
  const { engine, turn } = harness(database);
  const id = engine.create({ scope: "partition" });
  const sent = engine.send(id, { prompt: "Inspect" });
  (await turn()).finish();
  await sent;
  await engine.shutdown();
  database.close();

  vi.setSystemTime(new Date("2026-11-09T10:00:00Z"));
  const reopened = harness(new DatabaseSync(path));
  expect(reopened.engine.read(id)).toMatchObject({
    status: "Settled",
    updatedAt: Date.parse("2026-11-01T10:00:00Z"),
  });
  await reopened.engine.shutdown();
  reopened.database.close();
  rmSync(directory, { recursive: true, force: true });
});

it("keeps an unreadable journal visible without claiming its state or definition", () => {
  const { engine, database } = harness();
  const id = engine.create({ scope: "partition", title: "Inspect" });
  database
    .prepare(
      "INSERT INTO thread_engine_journal (thread_id, sequence, at, payload) VALUES (?, 2, ?, ?)",
    )
    .run(id, Date.now() + 1000, "{not json");
  const unreadable: string[] = [];
  const reopened = new ThreadEngine(database, {
    runtime: { run: async () => undefined },
    workspace: { resolve: () => ({ cwd: "/workspace" }) },
    context: { prepare: () => ({ instructions: "", attachments: [] }) },
    tools: { offer: () => [] },
    onUnreadableThread: (threadId) => unreadable.push(threadId),
  });
  expect(unreadable).toEqual([id]);
  expect(reopened.list()).toContainEqual({
    id,
    thread: { scope: "not known" },
    status: "Can't be read",
    sequence: 2,
    updatedAt: expect.any(Number),
    activeAt: expect.any(Number),
    settledAt: null,
    unread: false,
  });
  expect(() => reopened.read(id)).toThrow("Unknown thread");
  database.close();
});

it.each([
  {
    name: "unknown settlement reason",
    payload: (at: number) =>
      JSON.stringify({ type: "thread.settled", reason: "mystery", settledAt: at }),
  },
  {
    name: "negative settlement time",
    payload: () => JSON.stringify({ type: "thread.settled", reason: "operator", settledAt: -1 }),
  },
  {
    name: "unknown un-settlement reason",
    payload: () => JSON.stringify({ type: "thread.unsettled", reason: "mystery" }),
  },
  {
    name: "negative seen sequence",
    payload: () => JSON.stringify({ type: "thread.seen", seenSequence: -1 }),
  },
  {
    name: "extra settlement field",
    payload: (at: number) =>
      JSON.stringify({ type: "thread.settled", reason: "operator", settledAt: at, extra: true }),
  },
  {
    name: "unknown sandbox report",
    payload: () => JSON.stringify({ type: "thread.sandbox", message: "Notice", report: "refused" }),
  },
  {
    name: "unknown host note kind",
    payload: () =>
      JSON.stringify({ type: "thread.note", text: "Rollout stopped.", kind: "mystery" }),
  },
  {
    name: "whitespace-only host note",
    payload: () => JSON.stringify({ type: "thread.note", text: " \n\t ", kind: "stop" }),
  },
  {
    name: "malformed landed target",
    payload: () =>
      JSON.stringify({
        type: "thread.landed",
        landsIn: {
          target: "fork-main",
          branch: "spi/thread",
          baseRef: "refs/remotes/origin/main",
          worktree: "/workspace/thread",
          head: "not-a-sha",
        },
      }),
  },
])("lists a journal with $name as unreadable", ({ payload }) => {
  const database = new DatabaseSync(":memory:");
  const { engine } = harness(database);
  const id = engine.create({ scope: "partition" });
  const at = engine.list().find((thread) => thread.id === id)?.updatedAt;
  if (at === undefined) throw new Error("Created thread is missing");
  database
    .prepare(
      "INSERT INTO thread_engine_journal (thread_id, sequence, at, payload) VALUES (?, 2, ?, ?)",
    )
    .run(id, at, payload(at));

  const reopened = harness(database).engine;
  expect(reopened.list().find((thread) => thread.id === id)).toMatchObject({
    status: "Can't be read",
    unread: false,
  });
  database.close();
});

it("journals a confined sandbox report beside a refusal and reads both back", () => {
  const database = new DatabaseSync(":memory:");
  const { engine } = harness(database);
  const id = engine.create({ scope: "partition" });
  engine.reportSandbox(id, "Copilot is unconfined.");
  engine.reportSandbox(id, "File names are visible to Copilot.", "confined");
  const payloads = database
    .prepare("SELECT payload FROM thread_engine_journal WHERE thread_id = ? ORDER BY sequence")
    .all(id)
    .map(({ payload }) => JSON.parse(String(payload)));
  expect(payloads.slice(-2)).toEqual([
    { type: "thread.sandbox", message: "Copilot is unconfined." },
    { type: "thread.sandbox", message: "File names are visible to Copilot.", report: "confined" },
  ]);
  const reopened = harness(database).engine;
  expect(reopened.list().find((thread) => thread.id === id)?.status).not.toBe("Can't be read");
  database.close();
});

it("reads an old rollout thread's journal as an ordinary thread that takes a message", async () => {
  const database = new DatabaseSync(":memory:");
  const id = harness(database).engine.create({ scope: "template" });
  const insert = database.prepare(
    "INSERT INTO thread_engine_journal (thread_id, sequence, at, payload) VALUES (?, ?, ?, ?)",
  );
  database
    .prepare("UPDATE thread_engine_journal SET payload = ? WHERE thread_id = ? AND sequence = 1")
    .run(
      JSON.stringify({
        type: "thread.created",
        thread: { scope: "template", rollout: "a".repeat(40) },
      }),
      id,
    );
  const old = [
    { type: "phase.changed", phaseId: "phase-1", action: "raised", by: "operator" },
    { type: "phase.changed", phaseId: "phase-1", action: "approved", by: "operator" },
    { type: "thread.note", kind: "progress", text: "Delivery started on partition, alone." },
    { type: "thread.note", kind: "stop", text: "  Stopped on storage. \n" },
    { type: "turn.started", turnId: "turn-1", messageId: "report-1", host: true },
    {
      type: "turn.finished",
      turnId: "turn-1",
      outcome: "cancelled",
      reason: "host-interrupted",
      partialTextSeen: false,
    },
    { type: "thread.seen", seenSequence: 4 },
    { type: "turn.started", turnId: "turn-2", messageId: "report-2", host: true },
  ];
  for (const [index, entry] of old.entries())
    insert.run(id, index + 2, Date.now(), JSON.stringify(entry));

  const { engine, runtime, turn } = harness(database);
  expect(engine.list()).toMatchObject([
    { id, status: "Open", unread: true, thread: { scope: "template", rollout: "a".repeat(40) } },
  ]);
  expect(engine.read(id)).toMatchObject({
    messages: [],
    turns: [{ outcome: "cancelled" }, { outcome: "cancelled" }],
  });
  expect(engine.eventsSince(id, 0).find(({ sequence }) => sequence === 5)).toMatchObject({
    type: "thread.note",
    text: "Stopped on storage.",
  });
  expect(runtime.run).not.toHaveBeenCalled();

  const sent = engine.send(id, { prompt: "Where did this stop?" });
  (await turn()).finish();
  await expect(sent).resolves.toBe("completed");
  expect(engine.settle(id)).toBe(true);
  engine.unsettle(id);
  expect(harness(database).engine.read(id)).toMatchObject({ status: "Open" });
  database.close();
});

it("keeps an unreadable thread in the list and recovers the rest of the journal", () => {
  const database = new DatabaseSync(":memory:");
  const first = harness(database).engine;
  const healthy = first.create({ scope: "storage" });
  const damaged = first.create({ scope: "partition" });
  database.prepare("INSERT INTO thread_engine_journal VALUES (?, 2, 0, '{')").run(damaged);
  const reopened = harness(database).engine;
  expect(reopened.list().map(({ id }) => id)).toEqual([healthy, damaged]);
  expect(reopened.list().find(({ id }) => id === damaged)?.status).toBe("Can't be read");
  expect(() => reopened.read(damaged)).toThrow("Unknown thread");
  database.close();
});

it("retains a bounded, redacted failure reason", async () => {
  const { database, engine, runtime } = harness();
  const id = engine.create({ scope: "partition" });
  const secret = `ghp_${"x".repeat(36)}`;
  runtime.run.mockRejectedValueOnce(new Error(`Rejected token: ${secret}\n${"x".repeat(1000)}`));
  await expect(engine.send(id, { prompt: "Hello" })).resolves.toBe("failed");
  const outcome = engine.read(id).turns[0];
  expect(outcome?.failure?.length).toBe(500);
  expect(outcome?.failure).toContain("Rejected token: [redacted]");
  expect(JSON.stringify(engine.eventsSince(id, 0))).not.toContain(secret);
  database.close();
});

it("unblocks the queue and shutdown when an aborted runtime never settles", async () => {
  vi.useFakeTimers();
  const { database, engine, turn } = harness();
  const id = engine.create({ scope: "partition" });
  const first = engine.send(id, { prompt: "This runtime ignores abort" });
  const second = engine.send(id, { prompt: "This is queued" });
  await turn();
  const stopped = engine.stop(id);
  await vi.advanceTimersByTimeAsync(1500);
  await stopped;
  await expect(first).resolves.toBe("stopped");
  const next = await turn(1);
  expect(next.input.message.prompt).toBe("This is queued");
  const shutdown = engine.shutdown();
  await vi.advanceTimersByTimeAsync(1500);
  await shutdown;
  await expect(second).resolves.toBe("cancelled");
  expect(next.input.signal.aborted).toBe(true);
  database.close();
});

it("hands a steer message to the running turn once, and holds a next message for the next turn", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const first = engine.send(id, { prompt: "Check it" });
  const { events, finish } = await turn();
  const steer = engine.send(id, { prompt: "Only the release branch" }, undefined, "steer");
  const next = engine.send(id, { prompt: "Then summarise" }, undefined, "next");
  expect(engine.read(id).messages.map(({ status }) => status)).toEqual([
    "started",
    "queued",
    "queued",
  ]);
  events.delta("Looking.");
  expect(events.takeSteering?.().map(({ prompt }) => prompt)).toEqual(["Only the release branch"]);
  expect(events.takeSteering?.()).toEqual([]);
  finish();
  await expect(Promise.all([first, steer])).resolves.toEqual(["completed", "completed"]);
  const second = await turn(1);
  expect(second.input.message.prompt).toBe("Then summarise");
  second.finish();
  await next;
  const types = engine.eventsSince(id, 0).map(({ type }) => type);
  expect(types.indexOf("assistant.delta")).toBeLessThan(types.indexOf("message.steered"));
  expect(
    harness(database)
      .engine.read(id)
      .messages.map(({ status }) => status),
  ).toEqual(["started", "steered", "started"]);
  database.close();
});

it("starts the next turn with a steer message no step took", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const first = engine.send(id, { prompt: "Check it" });
  const steer = engine.send(id, { prompt: "And search" }, undefined, "steer");
  (await turn()).finish();
  await first;
  const second = await turn(1);
  expect(second.input.message.prompt).toBe("And search");
  expect(second.events.takeSteering?.()).toEqual([]);
  second.finish();
  await expect(steer).resolves.toBe("completed");
  database.close();
});

it("takes back only a message no turn has read", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition" });
  const first = engine.send(id, { prompt: "Check it" });
  const { events, finish } = await turn();
  const taken = engine.send(id, { prompt: "Taken" }, undefined, "steer");
  events.takeSteering?.();
  const held = engine.send(id, { prompt: "Held" }, undefined, "steer");
  const [started, steered, queued] = engine.read(id).messages;
  assert(started && steered && queued);
  expect(engine.cancelMessage(id, started.id)).toBe(false);
  expect(engine.cancelMessage(id, steered.id)).toBe(false);
  expect(engine.cancelMessage(id, queued.id)).toBe(true);
  expect(engine.cancelMessage(id, queued.id)).toBe(false);
  await expect(held).resolves.toBe("cancelled");
  void engine.send(id, { prompt: "One" });
  void engine.send(id, { prompt: "Two" });
  // What it took back is known without reading the journal.
  const since = vi.spyOn(ThreadJournal.prototype, "since").mockImplementation(() => {
    throw new Error("Invalid thread journal row");
  });
  const [one, two] = engine.read(id).messages.slice(-2);
  expect(engine.cancelQueued(id)).toEqual([
    { messageId: one?.id, prompt: "One" },
    { messageId: two?.id, prompt: "Two" },
  ]);
  since.mockRestore();
  finish();
  await Promise.all([first, taken]);
  expect(engine.isRunning(id)).toBe(false);
  expect(
    harness(database)
      .engine.read(id)
      .messages.map(({ status }) => status),
  ).toEqual(["started", "steered", "cancelled", "cancelled", "cancelled"]);
  database.close();
});

it("keeps Full access as the default in every scope and uses Supervised for the middle level in All services", () => {
  expect(accessModeOf({ scope: "partition" })).toBe("auto-accept-edits");
  expect(accessModeOf({ scope: "program" })).toBe("auto-accept-edits");
  expect(accessModeOf({ scope: "partition", accessMode: "ask-except-edits" })).toBe(
    "ask-except-edits",
  );
  expect(accessModeOf({ scope: "program", accessMode: "ask-except-edits" })).toBe("supervised");
});

it("replays the access choices written by v0.26.1 without changing its rows", () => {
  using database = new DatabaseSync(":memory:");
  const { engine } = harness(database);
  const rows = JSON.parse(
    readFileSync(new URL("./fixtures/v0.26.1-access-journal.json", import.meta.url), "utf8"),
  ) as { thread_id: string; sequence: number; at: number; payload: string }[];
  const insert = database.prepare("INSERT INTO thread_engine_journal VALUES (?, ?, ?, ?)");
  // Keep auto-settlement independent of how long ago the fixture was captured.
  vi.spyOn(Date, "now").mockReturnValue(Math.max(...rows.map(({ at }) => at)));
  try {
    for (const { thread_id, sequence, at, payload } of rows)
      insert.run(thread_id, sequence, at, payload);
    expect(engine.list()).toEqual([]);
    const reopened = harness(database).engine;
    expect(
      Object.fromEntries(
        reopened
          .list()
          .map(({ thread, status }) => [
            thread.title,
            [thread.accessMode, accessModeOf(thread), status],
          ]),
      ),
    ).toEqual({
      "Never set": [undefined, "auto-accept-edits", "Open"],
      "Created at Full access": ["auto-accept-edits", "auto-accept-edits", "Open"],
      "Changed back to Full access": ["auto-accept-edits", "auto-accept-edits", "Open"],
      "Left at Supervised": ["supervised", "supervised", "Open"],
    });
    expect(
      database.prepare("SELECT * FROM thread_engine_journal ORDER BY thread_id, sequence").all(),
    ).toEqual(rows);
  } finally {
    vi.mocked(Date.now).mockRestore();
  }
});

it("rolls back a new thread if its initial access row cannot be written", () => {
  using database = new DatabaseSync(":memory:");
  const { engine } = harness(database);
  database.exec(`
    CREATE TRIGGER refuse_initial_access BEFORE INSERT ON thread_engine_journal
    WHEN json_extract(NEW.payload, '$.type') = 'thread.access-changed'
    BEGIN SELECT RAISE(FAIL, 'initial access write failed'); END;
  `);
  expect(() => engine.create({ scope: "partition", accessMode: "ask-except-edits" })).toThrow(
    "initial access write failed",
  );
  expect(engine.list()).toEqual([]);
  expect(harness(database).engine.list()).toEqual([]);
  expect(database.prepare("SELECT * FROM thread_engine_journal").all()).toEqual([]);
});

it("keeps the operator's edit choice across a reopen, once per change, and moves no row for it", () => {
  const { engine, database } = harness();
  const id = engine.create({ scope: "partition" });
  const { updatedAt, sequence } = engine.read(id);
  engine.setAccess(id, "supervised");
  engine.setAccess(id, "supervised");
  expect(harness(database).engine.read(id)).toMatchObject({
    thread: { accessMode: "supervised" },
    sequence: sequence + 1,
    updatedAt,
  });
  engine.setAccess(id, "ask-except-edits");
  expect(harness(database).engine.read(id).thread.accessMode).toBe("ask-except-edits");
  engine.setAccess(id, "auto-accept-edits");
  expect(harness(database).engine.read(id).thread.accessMode).toBe("auto-accept-edits");
  database.close();
});

it("can't read a thread whose edit choice is not one it knows", () => {
  const { engine, database } = harness();
  const id = engine.create({ scope: "partition" });
  database
    .prepare("INSERT INTO thread_engine_journal VALUES (?, 2, 1, ?)")
    .run(id, JSON.stringify({ type: "thread.access-changed", accessMode: "full-access" }));
  expect(harness(database).engine.list()).toMatchObject([{ id, status: "Can't be read" }]);
  database.close();
});

it("counts a title's 200 characters after redaction, on a rename", () => {
  const { engine } = harness();
  const lengthened = `${"a".repeat(189)} sig=a`;
  const stored = `${"a".repeat(189)} sig=[redac`;
  const id = engine.create({ scope: "partition", title: "First words" });
  expect(engine.rename(id, `${"b".repeat(199)} b`)).toBe("b".repeat(199));
  expect(engine.rename(id, lengthened)).toBe(stored);
  expect(engine.read(id).thread.title).toBe(stored);
});

it("titles a new thread from its prompt's first line, cut between words after redaction", () => {
  const { engine } = harness();
  const title = (text: string) =>
    engine.read(engine.create({ scope: "partition", title: text })).thread.title;
  expect(title("  Why is it halted?\nThe run says nothing.")).toBe("Why is it halted?");
  expect(title("word ".repeat(30))).toBe(`${"word ".repeat(14).trimEnd()}…`);
  const token = ["gh", "p_", "QZ".repeat(18)].join("");
  expect(title(`${"word ".repeat(12)}${token} then more words`)).toBe(
    `${"word ".repeat(12)}[redacted]…`,
  );
});

it("lists an older journal's overlong title at a length a request can take", () => {
  const { engine, database } = harness();
  const id = engine.create({ scope: "partition", title: "First words" });
  engine.rename(id, "Second words");
  database.exec(
    `UPDATE thread_engine_journal SET payload = json_set(payload, '$.title', '${"a".repeat(199)} bcd')
     WHERE json_extract(payload, '$.type') = 'thread.renamed'`,
  );
  const reopened = harness(database).engine;
  expect(reopened.read(id).thread.title).toBe("a".repeat(199));
  expect(reopened.list()[0]?.thread.title).toBe("a".repeat(199));
});

it("masks a value learned since, whole, in an older journal's overlong title", () => {
  const { engine, database } = harness();
  const id = engine.create({ scope: "partition", title: "First words" });
  engine.rename(id, "Second words");
  const value = "QQZZ".repeat(10);
  for (let at = 0; at < value.length; at += 1) {
    database
      .prepare(
        `UPDATE thread_engine_journal SET payload = json_set(payload, '$.title', ?)
         WHERE json_extract(payload, '$.type') = 'thread.renamed'`,
      )
      .run(`${"x".repeat(199 - at)} ${value} and more`);
    const { journal } = createToolOutputRedactor([value]);
    const reopened = harness(database, undefined, undefined, journal).engine;
    expect(reopened.read(id).thread.title).toMatch(/^x+[^QZ]*$/u);
    expect(reopened.list()[0]?.thread.title).toMatch(/^x+[^QZ]*$/u);
  }
});

it("leaves no half of a character where a title is cut", () => {
  const { engine } = harness();
  const id = engine.create({ scope: "partition", title: `${"x".repeat(39)}🙂${"y".repeat(200)}` });
  expect(engine.read(id).thread.title).toBe(`${"x".repeat(39)}…`);
  expect(engine.rename(id, `${"x".repeat(199)}🙂`)).toBe("x".repeat(199));
});

it("gives a tool call and an approval that come without an id one of their own", async () => {
  const { engine, turn } = harness();
  const id = engine.create({ scope: "partition" });
  const sent = engine.send(id, { prompt: "Look" });
  const { events, finish } = await turn();
  events.toolStarted({ callId: "", name: "view", kind: "tool", arguments: {} });
  events.toolFinished({ callId: "", outcome: "completed", result: "read" });
  await events.requestApproval({ approvalId: "", kind: "read", detail: "Read" }, false);
  finish();
  await sent;
  const ids = engine
    .eventsSince(id, 0)
    .flatMap((event) =>
      "callId" in event ? [event.callId] : "approvalId" in event ? [event.approvalId] : [],
    );
  expect(ids).toHaveLength(4);
  expect(ids.every(Boolean)).toBe(true);
});

it("lands inside its own running turn only, renames, and discards back to Asking", async () => {
  const { engine, turn, database } = harness();
  const id = engine.create({ scope: "partition", title: "First words" });
  const landsIn = {
    target: "fork-main",
    branch: "spi/retry",
    baseRef: "refs/remotes/origin/main",
    worktree: "/workspace/thread",
    head: "a".repeat(40),
  } as const;
  const sent = engine.send(id, { prompt: "Fix it" });
  const { input, finish } = await turn();
  const land = async (record: (landing: typeof landsIn) => void) => record(landsIn);
  await expect(engine.landInTurn(id, "another-turn", land)).rejects.toThrow("The turn ended");
  await engine.landInTurn(id, input.turnId, async (record) => {
    await expect(engine.publishInTurn(id, input.turnId, async () => {})).rejects.toThrow("busy");
    record(landsIn);
  });
  expect(() => engine.discard(id, landsIn.branch)).toThrow("Wait for the thread");
  finish();
  await sent;
  await expect(engine.landInTurn(id, input.turnId, land)).rejects.toThrow("The turn ended");
  expect(engine.rename(id, "  Retry the port ")).toBe("Retry the port");
  expect(() => engine.rename(id, "  ")).toThrow("A thread needs a title");
  engine.publish(id, { head: "b".repeat(40), branch: landsIn.branch, remote: "origin" });
  engine.discard(id, landsIn.branch);
  const { thread } = harness(database).engine.read(id);
  expect(thread).toEqual({
    scope: "partition",
    title: "Retry the port",
    landsIn: { target: "asking" },
  });
  const after = engine.send(id, { prompt: "Is it there?" });
  const told = await turn(1);
  expect(told.input.context.instructions).toContain("discarded branch spi/retry");
  told.finish();
  await after;
  const later = engine.send(id, { prompt: "And now?" });
  const untold = await turn(2);
  expect(untold.input.context.instructions).toBe("Scope instructions.");
  untold.finish();
  await later;
  database.close();
});
