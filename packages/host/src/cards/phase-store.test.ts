// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Message,
  PhaseDecisionSchema,
  PhaseHoldSchema,
  PhaseOperatorSchema,
  PROTOCOL_VERSION,
} from "@spi-code/contracts";
import { ThreadEngine } from "@spi-code/threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachHostPort } from "../process/port.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import { ThreadRoutes } from "../threads/routes.js";
import { type PhaseDraft, PhaseStore } from "./phase-store.js";
import { CardStore } from "./store.js";

const commit = { sha: "a".repeat(40), label: "aaaaaaa", at: "2026-12-20T14:00:00.000Z" };
const newer = { ...commit, sha: "b".repeat(40), label: "bbbbbbb" };
const targets = [
  { repo: "Azure/search", service: "search" },
  { repo: "Azure/storage", service: "storage" },
] as const;
const merge = targets.map((target, i) => ({
  ...target,
  number: i + 1,
  headSha: String(i).repeat(40),
}));
const stop = { ...targets[0], id: "stop1", at: commit.at, code: "main-failed" as const, run: 1 };
const step = {
  ...targets[0],
  id: "step1",
  at: commit.at,
  code: "step-limit" as const,
  step: "main" as const,
};
const intent = {
  tool: "sync_template" as const,
  templateMain: "c".repeat(40),
  intentAt: Date.parse(commit.at),
  accountId: "123",
  argv: ["workflow", "run"],
  bindings: [],
};
let dir: string;
let close: (() => Promise<void>) | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "spi-phase-"));
});
afterEach(async () => {
  await close?.();
  close = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function open(enabled = true) {
  await close?.();
  const db = openStore(join(dir, "host.sqlite"));
  let phases: PhaseStore;
  const engine = new ThreadEngine<never>(db, {
    runtime: { run: async () => {} },
    workspace: { resolve: () => ({ cwd: "." }) },
    context: { prepare: () => ({ instructions: "", attachments: [] }) },
    tools: { offer: () => [] },
    blocksSettlement: (id) => phases?.blocksSettlement(id) ?? false,
  });
  close = async () => {
    await engine.shutdown();
    db.close();
  };
  phases = new PhaseStore(db, engine, enabled);
  return {
    db,
    engine,
    phases,
    cards: new CardStore(db, engine, undefined, undefined, undefined, enabled),
  };
}

function thread(engine: Awaited<ReturnType<typeof open>>["engine"], sha = commit.sha) {
  return engine.create({ scope: "template", rollout: sha });
}

function ready(phases: PhaseStore, threadId: string) {
  const draft = { kind: "deliver" as const, commit, targets: [...targets] };
  const card = phases.raise(threadId, draft);
  phases.decide({ threadId, phaseId: card.id, confirmation: "" }, draft, "You");
  return { card, draft, input: { threadId, phaseId: card.id, confirmation: "" as const } };
}

it("keeps the approved scope and pending ledger across restart without dispatching", async () => {
  let host = await open();
  const id = thread(host.engine);
  const execute = vi.fn();
  host.cards.register("sync_template", execute);
  const { card } = ready(host.phases, id);
  host = await open();
  expect(host.phases.read(card.id)).toMatchObject({
    state: "active",
    commit,
    targets,
    ledger: { search: { state: "pending" }, storage: { state: "pending" } },
    authorization: { by: "You", at: expect.any(Number) },
  });
  expect(host.phases.queued(card.id)).toEqual(targets);
  expect(execute).not.toHaveBeenCalled();
});

it("holds one live phase per rollout and names the single card that excludes its fork", async () => {
  const { engine, phases, cards } = await open();
  const first = thread(engine);
  const second = thread(engine);
  const held = cards.raise({
    threadId: first,
    tool: "sync_template",
    tier: "change",
    target: { repo: targets[0].repo, label: "search" },
    args: {},
    bindings: [],
  });
  expect(held.raised).toBe(true);
  if (!held.raised) throw new Error("Expected a single-fork card.");
  const draft = { kind: "deliver" as const, commit, targets: [...targets] };
  const result = await Promise.allSettled(
    [first, second].map((id) => Promise.resolve().then(() => phases.raise(id, draft))),
  );
  const card = result[0];
  expect(card).toMatchObject({
    status: "fulfilled",
    value: { targets: [targets[1]], leftOut: [expect.objectContaining({ cardId: held.card.id })] },
  });
  expect(result[1]?.status).toBe("rejected");
  expect(
    cards.raise({
      threadId: second,
      tool: "sync_template",
      tier: "change",
      target: { repo: targets[1].repo, label: "storage" },
      args: {},
      bindings: [],
    }),
  ).toMatchObject({ raised: false, id: card?.status === "fulfilled" ? card.value.id : "" });
});

it("uses the exact merge phrase and voids a card whose computed scope changed", async () => {
  const { engine, phases } = await open();
  const threadId = thread(engine);
  const draft = { kind: "merge" as const, commit, targets: merge };
  const card = phases.raise(threadId, draft);
  const input = { threadId, phaseId: card.id };
  for (const confirmation of ["", "Merge 2", "merge 2 ", "merge 1"]) {
    expect(() => phases.decide({ ...input, confirmation }, draft, "You")).toThrow("merge 2");
    expect(phases.read(card.id)?.state).toBe("not-approved");
  }
  expect(() =>
    phases.decide(
      { ...input, confirmation: "merge 2" },
      {
        ...draft,
        targets: merge.map((target, i) => (i ? target : { ...target, headSha: "f".repeat(40) })),
      },
      "You",
    ),
  ).toThrow(/raise/i);
  const next = phases.raise(threadId, draft);
  phases.decide({ ...input, phaseId: next.id, confirmation: "merge 2" }, draft, "You");
  expect(phases.read(next.id)?.state).toBe("active");
});

it("keeps finished targets, recovers sending as unknown, and voids only pending rows on deletion", async () => {
  let host = await open();
  const id = thread(host.engine);
  const { card } = ready(host.phases, id);
  host.phases.recordIntent(card.id, "search", intent);
  host.phases.recordResult(card.id, "search", {
    state: "applied",
    outcome: { runUrl: "https://github.com/Azure/search/actions/runs/12" },
  });
  host = await open();
  expect(host.phases.queued(card.id)).toEqual([targets[1]]);
  host.phases.recordIntent(card.id, "storage", intent);
  host = await open();
  expect(host.phases.queued(card.id)).toEqual([]);
  expect(host.phases.read(card.id)?.ledger).toMatchObject({
    search: { state: "applied" },
    storage: { state: "unknown" },
  });
  await host.engine.delete(id, () => {
    host.phases.deleteThread(id);
  });
  expect(host.phases.reservation("azure/storage")).toMatchObject({ id: card.id, state: "unknown" });
  const next = thread(host.engine, newer.sha);
  const successor = host.phases.raise(next, {
    kind: "deliver",
    commit: newer,
    targets: [...targets],
  });
  expect(successor.targets).toEqual([targets[0]]);
  expect(() => host.phases.recordIntent(card.id, "storage", intent)).toThrow();
});

it("pauses and resumes the same approval, holds only a named stop, and ends without voiding a committed intent", async () => {
  let host = await open();
  const { card, input } = ready(host.phases, thread(host.engine));
  host.phases.recordIntent(card.id, "search", intent);
  host.phases.operate("pause", input, "You");
  expect(host.phases.queued(card.id)).toEqual([]);
  expect(host.phases.read(card.id)?.ledger.storage).toMatchObject({ state: "pending" });
  host.phases.operate("resume", input, "You");
  expect(host.phases.queued(card.id)).toEqual([targets[1]]);
  host.phases.updateStops(card.id, [stop, step]);
  expect(host.phases.read(card.id)?.stops).toEqual([stop]);
  host.phases.operate("hold", { ...input, stopId: stop.id }, "You", [stop, step]);
  expect(host.phases.read(card.id)?.held).toEqual([{ service: "search", stopId: stop.id }]);
  host.phases.operate("end", input, "You");
  host = await open(false);
  expect(host.phases.read(card.id)?.ledger).toMatchObject({
    search: { state: "unknown" },
    storage: { state: "left-out" },
  });
  expect(
    host.engine.eventsSince(input.threadId, 0).filter((event) => event.type === "phase.changed"),
  ).toMatchObject(
    ["raised", "approved", "pause", "resume", "hold", "end"].map((action) => ({
      action,
      by: action === "raised" ? "SPI Code" : "You",
    })),
  );
});

it("disables new starts, decisions, resume and queued sends while keeping committed intents readable", async () => {
  let host = await open();
  const { card, draft, input } = ready(host.phases, thread(host.engine));
  host.phases.recordIntent(card.id, "search", intent);
  host.phases.operate("pause", input, "You");
  const other = thread(host.engine, newer.sha);
  const successor = {
    ...draft,
    commit: newer,
    targets: [{ repo: "Azure/legal", service: "legal" }],
  };
  const pending = host.phases.raise(other, successor);
  host = await open(false);
  expect(host.phases.queued(card.id)).toEqual([]);
  expect(() => host.phases.operate("resume", input, "You")).toThrow(/disabled/i);
  expect(() => host.phases.raise(other, successor)).toThrow(/disabled/i);
  expect(() =>
    host.phases.decide(
      { threadId: other, phaseId: pending.id, confirmation: "" },
      successor,
      "You",
    ),
  ).toThrow(/disabled/i);
  expect(() => host.phases.recordIntent(card.id, "storage", intent)).toThrow(/disabled/i);
  expect(host.phases.unresolved()).toMatchObject([{ phaseId: card.id, service: "search", intent }]);
  host.phases.recordResult(card.id, "search", {
    state: "applied",
    outcome: { runUrl: "https://github.com/Azure/search/actions/runs/12" },
  });
  expect(host.phases.reservation("azure/search")).toBeUndefined();
});

it("atomically admits only one sending rollout and records the superseding binding", async () => {
  const { engine, phases } = await open();
  const one = thread(engine);
  const two = thread(engine, newer.sha);
  const drafts: [PhaseDraft, PhaseDraft] = [
    { kind: "deliver" as const, commit, targets: [targets[0]] },
    { kind: "deliver" as const, commit: newer, targets: [targets[1]] },
  ];
  const inputs = [
    { threadId: one, confirmation: "" as const, phaseId: phases.raise(one, drafts[0]).id },
    { threadId: two, confirmation: "" as const, phaseId: phases.raise(two, drafts[1]).id },
  ] as const;
  const decisions = await Promise.allSettled(
    inputs.map((input, i) => Promise.resolve().then(() => phases.decide(input, drafts[i], "You"))),
  );
  expect(decisions.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  phases.operate("supersede", inputs[0], "You", [], newer.sha);
  expect(phases.read(inputs[0].phaseId)).toMatchObject({
    state: "superseded",
    supersededBy: newer.sha,
    ledger: { search: { state: "left-out" } },
  });
  expect(() => phases.recordIntent(inputs[0].phaseId, "search", intent)).toThrow();
  phases.decide(inputs[1], drafts[1], "You");
  expect(engine.eventsSince(one, 0)).toContainEqual(
    expect.objectContaining({ type: "phase.changed", action: "supersede", by: "You" }),
  );
});

it("keeps Reviews and Held open and preserves the unread closing receipt", async () => {
  const { engine, phases } = await open();
  const { card, input, draft } = ready(phases, thread(engine));
  const id = input.threadId;
  phases.updateStops(card.id, [stop]);
  phases.operate("hold", { ...input, stopId: stop.id }, "You", [stop], undefined, [
    {
      target: targets[1],
      retire: { code: "held", forks: ["search"] },
    },
  ]);
  phases.finish(card.id, false);
  expect(engine.settle(id)).toBe(false);
  expect(engine.autoSettle(Date.now() + 8 * 86400_000)).toBe(0);
  const again = phases.raise(id, draft, [stop]);
  expect(phases.read(again.id)?.held).toEqual([{ service: "search", stopId: stop.id }]);
  phases.updateStops(again.id, []);
  expect(phases.read(again.id)?.held).toEqual([]);
  phases.operate("end", { ...input, phaseId: again.id }, "You");
  expect(engine.settle(id)).toBe(true);
  const events = engine.eventsSince(id, 0);
  const receipt = events.filter(({ type }) => type === "thread.note").at(-1);
  expect(receipt).toMatchObject({ kind: "receipt", text: expect.stringContaining("Ended by you") });
  expect(engine.read(id)).toMatchObject({ status: "Settled", unread: true });
});

it("voids pending rows on deletion without freeing a crashed send", async () => {
  let host = await open();
  const { card, input } = ready(host.phases, thread(host.engine));
  host.phases.recordIntent(card.id, "search", intent);
  host.engine.delete(input.threadId, () => host.phases.deleteThread(input.threadId));
  host = await open();
  expect(host.phases.read(card.id)).toMatchObject({
    state: "ended",
    ledger: { search: { state: "unknown" }, storage: { state: "left-out" } },
  });
  expect(host.phases.queued(card.id)).toEqual([]);
});

it("does not wake a waiting single-fork sender against a reserved phase target", async () => {
  let host = await open();
  const { card } = ready(host.phases, thread(host.engine));
  host = await open(false);
  const id = host.engine.create({ scope: "search" });
  host.cards.register("sync_template", (_, writes) => {
    writes.wait("The lane is full.");
  });
  const single = host.cards.raise({
    threadId: id,
    tool: "sync_template",
    tier: "change",
    target: { repo: targets[0].repo, label: "search" },
    args: {},
    bindings: [],
  });
  if (!single.raised) throw new Error("Expected a single-fork card with phases disabled.");
  await host.cards.decide({ threadId: id, cardId: single.card.id, decision: "approve" });
  expect(host.cards.get(single.card.id)?.state).toBe("waiting");
  host = await open();
  const execute = vi.fn();
  host.cards.register("sync_template", execute);
  await host.cards.wakeWaiting(new AbortController().signal);
  expect(host.cards.get(single.card.id)?.state).toBe("waiting");
  expect(() => host.phases.recordIntent(card.id, "search", intent)).toThrow();
  expect(execute).not.toHaveBeenCalled();
});

it("keeps an accepted or failed Deliver attempt out of the queue, with its receipt and reason", async () => {
  const { engine, phases } = await open();
  const { card } = ready(phases, thread(engine));
  const runUrl = "https://github.com/Azure/search/actions/runs/12";
  phases.recordIntent(card.id, "search", intent);
  phases.recordResult(card.id, "search", { state: "sent", receipt: { exitCode: 0, runUrl } });
  expect(phases.queued(card.id)).toEqual([targets[1]]);
  phases.recordResult(card.id, "search", { state: "applied", outcome: { runUrl } });
  phases.recordResult(card.id, "search", {
    state: "failed",
    outcome: { runUrl, reason: "The run ended with no PR." },
  });
  expect(phases.attempt(card.id, "search")).toMatchObject({
    state: "failed",
    outcome: { reason: "The run ended with no PR." },
    intent: { ...intent, receipt: { runUrl } },
  });
  expect(phases.queued(card.id)).toEqual([targets[1]]);
});

it("rejects extra fields on every host phase route and makes no forge calls for a started phase", async () => {
  const { engine, phases } = await open();
  const { input } = ready(phases, thread(engine));
  await close?.();
  const path = join(dir, "host.sqlite");
  const db = openStore(path);
  const unavailable = () => {
    throw new Error("Not needed for a phase route.");
  };
  const runText = vi.fn(unavailable);
  const runJSON = vi.fn(unavailable);
  const routes = new ThreadRoutes({
    db,
    storePath: path,
    scopes: new ScopeRegistry([]),
    savedSweep: () => undefined,
    env: { SPI_CODE_ROLLOUT_PHASES: "1" },
    git: unavailable,
    runtime: unavailable,
    workspaces: unavailable,
    exec: { runText, runJSON },
  });
  const messages: Message[] = [];
  let receive: (event: { data: unknown }) => void = unavailable;
  const detach = attachHostPort(
    {
      on: (_event, listener) => {
        receive = listener;
      },
      start: () => {},
      postMessage: (message) => messages.push(message as Message),
    },
    process.pid,
    routes.routes,
  );
  close = async () => {
    detach();
    await routes.stop();
    db.close();
  };
  routes.start();
  const send = (type: string, payload: unknown) =>
    receive({ data: { version: PROTOCOL_VERSION, id: "request", kind: "request", type, payload } });
  for (const action of [
    "deliver",
    "merge",
    "decide",
    "decline",
    "pause",
    "resume",
    "hold",
    "end",
    "supersede",
  ]) {
    const body = ["deliver", "merge"].includes(action)
      ? { threadId: input.threadId }
      : { ...input, ...(action === "hold" ? { stopId: stop.id } : {}) };
    send(`thread.phase.${action}`, { ...body, targets: [{ repo: "Injected/repo" }] });
    expect(messages.at(-1)).toMatchObject({ type: "error", payload: { code: "invalid_message" } });
  }
  send("thread.phase.pause", { ...input, threadId: "another-thread" });
  await vi.waitFor(() =>
    expect(messages.at(-1)).toMatchObject({ type: "error", payload: { code: "phase_refused" } }),
  );
  send("thread.phase.pause", input);
  await vi.waitFor(() =>
    expect(messages.at(-1)).toMatchObject({
      type: "thread.phase.changed",
      payload: { phaseId: input.phaseId },
    }),
  );
  send("thread.phase.resume", input);
  await vi.waitFor(() =>
    expect(db.prepare("SELECT state FROM phases WHERE id = ?").get(input.phaseId)?.state).toBe(
      "active",
    ),
  );
  expect(runText).not.toHaveBeenCalled();
  expect(runJSON).not.toHaveBeenCalled();
});

it.each([PhaseDecisionSchema, PhaseOperatorSchema, PhaseHoldSchema])(
  "rejects supplied targets, bindings, actor and unknown keys",
  (schema) => {
    const input = {
      threadId: "thread",
      phaseId: "phase",
      confirmation: "",
      ...(schema === PhaseHoldSchema ? { stopId: "stop" } : {}),
    };
    expect(schema.safeParse(input).success).toBe(true);
    for (const field of ["targets", "argv", "repo", "commit", "headSha", "actor"]) {
      expect(schema.safeParse({ ...input, [field]: "injected" }).success).toBe(false);
    }
  },
);
