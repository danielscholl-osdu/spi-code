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
import {
  createContext,
  emptyFacts,
  forkBorrow,
  type PrFact,
  type ReadRecord,
  type RolloutFork,
  type RolloutModel,
} from "@spi-code/core";
import { ThreadEngine } from "@spi-code/threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachHostPort } from "../process/port.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import { ThreadRoutes } from "../threads/routes.js";
import { currentPhasePlan, type PhaseEvidence } from "./phase-evidence.js";
import { reconcilePhases } from "./phase-reconcile.js";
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
  argv: ["workflow", "run", "sync-template.yml", "-R", targets[0].repo, "--ref", "main"],
  bindings: [{ name: "repo", value: targets[0].repo }],
};
function delivery(repo: string) {
  return {
    ...intent,
    argv: ["workflow", "run", "sync-template.yml", "-R", repo, "--ref", "main"],
    bindings: [{ name: "repo", value: repo }],
  };
}
const firstFork = { repo: "Azure/first", service: "first" };
const extraFork = { repo: "Azure/extra", service: "extra" };
const baseline = "0".repeat(40);
const clock = Date.parse(commit.at);
const stamp = (ms: number) => new Date(ms).toISOString();
const cell = { text: "", tone: "idle" } as const;
function fork(
  target: (typeof targets)[number] | typeof firstFork,
  data: Partial<NonNullable<RolloutFork["phaseEvidence"]>> = {},
): RolloutFork {
  return {
    ...target,
    carries: false,
    onTarget: false,
    validation: cell,
    review: cell,
    merge: cell,
    main: cell,
    stage: "Deliver",
    ready: false,
    borrow: forkBorrow(undefined, undefined),
    release: "absent",
    gates: [],
    heldBy: [],
    mergeHolds: [],
    released: false,
    unread: false,
    phaseEvidence: {
      mainMarker: baseline,
      prsRead: true,
      sync: "idle",
      past: [],
      autoMerge: false,
      ...data,
    },
  };
}
const firstGreen = fork(firstFork, {
  mainMarker: commit.sha,
  latestMerge: {
    at: commit.at,
    number: 31,
    url: "https://github.com/Azure/first/pull/31",
    sha: baseline,
  },
  latestSettlement: { state: "settled", how: "green", at: commit.at },
});
function openPr(repo: string, number: number, headSha: string, headMarker = commit.sha): PrFact {
  return {
    repo,
    number,
    title: "Sync Template",
    url: `https://github.com/${repo}/pull/${number}`,
    createdAt: commit.at,
    updatedAt: commit.at,
    state: "OPEN",
    draft: false,
    head: "template-sync/rollout",
    base: "main",
    headSha,
    headMarker,
    reviewDecision: "APPROVED",
    mergeState: "CLEAN",
    labels: ["template-sync"],
    checks: [
      {
        id: 8,
        name: "Build",
        runId: 7,
        workflow: "Validation",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        completedAt: commit.at,
      },
    ],
  };
}
function evidence(forks: RolloutFork[], started: number, observed: number, target = commit) {
  const model = {
    phase: "ready",
    next: "start",
    target: { ...target, url: "https://github.com/Azure/osdu-spi" },
    changes: [],
    reaching: 1,
    consequences: [],
    borrows: true,
    ordering: [],
    forks,
    phaseEvidence: {
      history: [newer.sha, commit.sha, baseline],
      ahead: {},
      laneLoad: { cap: 2, inflight: [] },
    },
    lanes: { cap: 2, busy: 0, room: 2, needed: 0, waves: null },
    total: forks.length,
    merged: 0,
    mainGreen: 0,
    stops: [],
    stopRecords: {},
    mergeNext: [],
    mergeWaits: [],
    dispatchNext: [],
    dispatchWaits: [],
    envReruns: [],
    reviewNext: [],
    reviews: [],
    released: 0,
    rerunsUsed: [],
    schedule: {
      upstreamForks: 0,
      upstreamMaybe: 0,
      upstreamHalts: [],
      templateOpens: 0,
      templateOpeners: [],
    },
  } satisfies RolloutModel;
  const reads = forks.map(
    ({ repo }): ReadRecord => ({
      object: repo,
      source: "github",
      completeness: { kind: "complete" },
      observedAt: stamp(observed),
    }),
  );
  return {
    model,
    now: new Date(Math.max(observed, clock + 10 * 60_000)),
    targetRead: true,
    environment: "free",
    schedule: { crons: [] },
    merges: () => ({ forksNotRead: [], pullRequests: [] }),
    source: {
      context: createContext(),
      reads: {
        github: reads,
        runs: reads.map(({ object, ...read }) => ({
          ...read,
          source: object,
          object: "fork-runs",
        })),
      },
      facts: {
        ...emptyFacts(),
        sweep: { at: stamp(started), ms: observed - started, calls: 1, errors: 0 },
        github: {
          data: {
            planned: {},
            repos: Object.fromEntries(
              reads.map(({ object: repo }) => [
                repo,
                {
                  repo,
                  url: `https://github.com/${repo}`,
                  syncCrons: [],
                  prs: [],
                  issues: [],
                  deployments: [],
                },
              ]),
            ),
            lists: Object.fromEntries(
              reads.map((read) => [
                read.object,
                {
                  pullRequests: { read },
                  issues: { read },
                  pastPrs: { read },
                  closedIssues: { read },
                },
              ]),
            ),
          },
        },
      },
    },
  } satisfies NonNullable<PhaseEvidence>;
}
const readsNothing = {
  runText: async () => ({ ok: false as const, error: "not read", code: null }),
  runJSON: async () => ({ ok: false as const, error: "not read", code: null }),
};
const signal = new AbortController().signal;
let dir: string;
let close: (() => Promise<void>) | undefined;
let now: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "spi-phase-"));
  now = Date.now();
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
  phases = new PhaseStore(db, engine, enabled, undefined, () => now);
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

function storedPhase(phases: PhaseStore, id: string) {
  const phase = phases.read(id);
  if (!phase) throw new Error("Expected a stored phase.");
  return phase;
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
  host.phases.recordIntent(card.id, "storage", delivery(targets[1].repo));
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
  expect(() =>
    host.phases.readStored({ threadId: input.threadId, phaseId: input.phaseId }),
  ).toThrow(/disabled/i);
  expect(host.phases.unresolved()).toEqual([{ phaseId: card.id, service: "search" }]);
  expect(host.phases.attempt(card.id, "search")?.intent).toEqual(intent);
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

it("ends a phase whose thread settled while the flag was off, keeping committed sends", async () => {
  let host = await open();
  const { card, input } = ready(host.phases, thread(host.engine));
  host.phases.recordIntent(card.id, "search", intent);
  expect(host.engine.settle(input.threadId)).toBe(false);
  host = await open(false);
  expect(host.engine.settle(input.threadId)).toBe(true);
  host = await open();
  expect(host.phases.read(card.id)).toMatchObject({
    state: "ended",
    ledger: { search: { state: "unknown" }, storage: { state: "left-out" } },
  });
  expect(host.phases.queued(card.id)).toEqual([]);
});

it("keeps an applied delivery open on a read that began before the send ended", async () => {
  const { engine, phases } = await open();
  const target = targets[0];
  const draft = { kind: "deliver" as const, commit, targets: [target] };
  const card = phases.raise(thread(engine), draft);
  phases.decide({ threadId: card.threadId, phaseId: card.id, confirmation: "" }, draft, "You");
  phases.recordIntent(card.id, target.service, intent);
  phases.recordResult(card.id, target.service, {
    state: "applied",
    receipt: { exitCode: 0, sendEndedAt: clock + 2_000 },
  });
  const overlapping = evidence([fork(target)], clock + 1_000, clock + 3_000);
  await reconcilePhases(phases, readsNothing, () => overlapping, signal);
  expect(phases.read(card.id)).toMatchObject({
    state: "active",
    ledger: { search: { state: "applied" } },
  });
});

it("keeps both applied deliveries charged against a cap of two on an older read", async () => {
  const { engine, phases } = await open();
  const draft = { kind: "deliver" as const, commit, targets: [...targets, extraFork] };
  const card = phases.raise(thread(engine), draft);
  phases.decide({ threadId: card.threadId, phaseId: card.id, confirmation: "" }, draft, "You");
  for (const { service, repo } of targets) {
    phases.recordIntent(card.id, service, delivery(repo));
    phases.recordResult(card.id, service, { state: "applied" });
  }
  const old = evidence(
    [firstGreen, ...draft.targets.map((target) => fork(target))],
    clock - 2,
    clock - 1,
  );
  expect(currentPhasePlan(old, storedPhase(phases, card.id), phases).plan.send).toEqual([]);
});

it("keeps the merge batch waiting after an applied merge not yet seen by the read", async () => {
  const { engine, phases } = await open();
  const draft = { kind: "merge" as const, commit, targets: merge };
  const card = phases.raise(thread(engine), draft);
  phases.decide(
    { threadId: card.threadId, phaseId: card.id, confirmation: "merge 2" },
    draft,
    "You",
  );
  phases.recordIntent(card.id, "search", {
    ...intent,
    tool: "merge_pr",
    mergePr: { repo: targets[0].repo, number: 1, headSha: baseline, baseSha: baseline },
  });
  phases.recordResult(card.id, "search", { state: "applied" });
  const old = evidence(
    [
      firstGreen,
      fork(targets[0]),
      fork(targets[1], { pr: openPr(targets[1].repo, 2, "1".repeat(40)) }),
    ],
    clock - 2,
    clock - 1,
  );
  const { plan } = currentPhasePlan(old, storedPhase(phases, card.id), phases);
  expect(plan.send).toEqual([]);
  expect(plan.waiting).toContainEqual(
    expect.objectContaining({
      target: expect.objectContaining(targets[1]),
      reason: { code: "batch", forks: ["search"] },
    }),
  );
  expect(plan.finished).toBe(false);
});

it.each([commit, newer])(
  "raises the original stop and clears its unnamed hold in rollout $label",
  async (next) => {
    let host = await open();
    const first = ready(host.phases, thread(host.engine));
    host.phases.recordIntent(first.card.id, "search", intent);
    host = await open();
    host.phases.operate("end", first.input, "You");
    const draft = { kind: "deliver" as const, commit: next, targets: [...targets] };
    const card = host.phases.raise(thread(host.engine, next.sha), draft);
    const input = { threadId: card.threadId, phaseId: card.id, confirmation: "" as const };
    host.phases.decide(input, draft, "You");
    const old = evidence(
      targets.map((target) => fork(target)),
      clock + 1,
      clock + 2,
      next,
    );
    const { stops } = currentPhasePlan(old, storedPhase(host.phases, card.id), host.phases);
    const unknown = {
      ...targets[0],
      code: "send-unknown",
      id: `${targets[0].repo}:unknown:${commit.at}`,
    };
    expect(card.targets).toEqual([targets[1]]);
    expect(stops).toContainEqual(expect.objectContaining(unknown));
    host.phases.updateStops(card.id, stops);
    host.phases.operate("hold", { ...input, stopId: unknown.id }, "You", stops);
    host.phases.recordResult(first.card.id, "search", { state: "applied" });
    await reconcilePhases(host.phases, readsNothing, () => old, signal);
    expect(host.phases.read(card.id)).toMatchObject({ held: [], stops: [] });
  },
);

it.each([
  { marker: newer.sha, sync: "idle", started: clock + 1, expected: "applied" },
  { marker: commit.sha, sync: "active", started: clock + 1, expected: "unknown" },
  { marker: newer.sha, sync: "not-read", started: clock + 1, expected: "unknown" },
  { marker: "e".repeat(40), sync: "idle", started: clock + 1, expected: "unknown" },
  { marker: baseline, sync: "idle", started: clock + 1, expected: "unknown" },
  { marker: commit.sha, sync: "idle", started: clock - 1, expected: "unknown" },
] as const)("releases unknown delivery only on proved newer idle evidence: %j", async (row) => {
  let host = await open();
  const { card } = ready(host.phases, thread(host.engine));
  host.phases.recordIntent(card.id, "search", intent);
  host = await open();
  const proof = evidence(
    [fork(targets[0], { mainMarker: row.marker, sync: row.sync })],
    row.started,
    clock + 2,
    row.marker === commit.sha ? commit : newer,
  );
  await reconcilePhases(host.phases, readsNothing, () => proof, signal);
  expect(host.phases.attempt(card.id, "search")?.state).toBe(row.expected);
});

it.each([
  { sweep: "after", expected: "applied" },
  { sweep: "before", expected: "unknown" },
])("counts a scoped read only with a full sweep $sweep the send", async ({ sweep, expected }) => {
  let host = await open();
  const { card } = ready(host.phases, thread(host.engine));
  host.phases.recordIntent(card.id, "search", intent);
  host = await open();
  const target = targets[0];
  const started = clock + 1;
  const read = evidence(
    [fork(target, { pr: openPr(target.repo, 1, baseline, newer.sha) })],
    sweep === "after" ? started : clock - 10_000,
    started,
    newer,
  );
  const scoped = {
    ...read,
    schedule: {
      ...read.schedule,
      read: {
        at: stamp(started),
        templateMain: newer.sha,
        forks: {
          [target.repo]: {
            repo: target.repo,
            slot: null,
            readAt: stamp(started),
            scheduledRun: "ended" as const,
            checksEnded: true,
          },
        },
      },
    },
  };
  await reconcilePhases(host.phases, readsNothing, () => scoped, signal);
  expect(host.phases.attempt(card.id, "search")?.state).toBe(expected);
});

it("keeps a green delivery charged on a scoped read after an older full sweep", async () => {
  const { engine, phases } = await open();
  const { card } = ready(phases, thread(engine));
  phases.recordIntent(card.id, "search", intent);
  phases.recordResult(card.id, "search", {
    state: "applied",
    receipt: { exitCode: 0, sendEndedAt: clock + 1_000 },
  });
  const [search, storage] = targets;
  const observed = clock + 3_000;
  const scoped = (sweep: number) => {
    const read = evidence(
      [firstGreen, fork(search, { pr: openPr(search.repo, 1, baseline) }), fork(storage)],
      sweep,
      observed,
    );
    read.model.lanes.cap = 1;
    read.model.phaseEvidence.laneLoad.cap = 1;
    return {
      ...read,
      schedule: {
        ...read.schedule,
        read: {
          at: stamp(observed),
          templateMain: commit.sha,
          forks: {
            [search.repo]: {
              repo: search.repo,
              slot: null,
              readAt: stamp(observed),
              scheduledRun: "ended" as const,
              checksEnded: true,
            },
          },
        },
      },
    };
  };
  const old = scoped(clock - 1_000);
  await reconcilePhases(phases, readsNothing, () => old, signal);
  const phase = storedPhase(phases, card.id);
  expect(phase).toMatchObject({ state: "active", ledger: { search: { state: "applied" } } });
  expect(currentPhasePlan(old, phase, phases).plan).toMatchObject({
    send: [],
    finished: false,
    word: "delivering",
    waiting: [{ reason: { code: "sent" } }, { reason: { code: "room" } }],
  });
  expect(currentPhasePlan(scoped(clock + 2_000), phase, phases).plan.send).toEqual([storage]);
});

it("reconciles past an unreadable intent", async () => {
  let host = await open();
  const first = ready(host.phases, thread(host.engine));
  host.phases.recordIntent(first.card.id, "search", intent);
  host = await open();
  host.phases.operate("end", first.input, "You");
  host.db
    .prepare("UPDATE phase_targets SET intent_json = ? WHERE phase_id = ? AND service = ?")
    .run("null", first.card.id, "search");
  const draft = { kind: "deliver" as const, commit: newer, targets: [targets[1]] };
  const card = host.phases.raise(thread(host.engine, newer.sha), draft);
  host.phases.decide({ threadId: card.threadId, phaseId: card.id, confirmation: "" }, draft, "You");
  host.phases.recordIntent(card.id, "storage", delivery(targets[1].repo));
  host = await open();
  const healthyStop = { ...stop, ...targets[1] };
  host.phases.updateStops(card.id, [healthyStop]);
  const green = {
    ...firstGreen,
    ...targets[1],
    phaseEvidence: {
      ...firstGreen.phaseEvidence,
      mainMarker: newer.sha,
      prsRead: true,
      sync: "idle" as const,
    },
  };
  const proof = evidence([fork(targets[0]), green], clock + 1, clock + 2, newer);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await reconcilePhases(host.phases, readsNothing, () => proof, signal);
    expect(logged).toHaveBeenCalled();
    expect(host.phases.attempt(card.id, "storage")?.state).toBe("applied");
    expect(host.phases.read(card.id)?.stops).toEqual([]);
  } finally {
    logged.mockRestore();
  }
});

it("refreshes the last-seen clock when the reconcile pass has no GitHub read", async () => {
  let host = await open();
  const { card } = ready(host.phases, thread(host.engine));
  now += 25 * 60_000;
  await reconcilePhases(host.phases, readsNothing, () => undefined, signal);
  now += 10 * 60_000;
  host = await open();
  expect(host.phases.read(card.id)?.state).toBe("active");
});

it("leaves the last-seen clock alone while the flag is off", async () => {
  let host = await open();
  const { card } = ready(host.phases, thread(host.engine));
  host = await open(false);
  now += 40 * 60_000;
  await reconcilePhases(host.phases, readsNothing, () => undefined, signal);
  host = await open();
  expect(host.phases.read(card.id)?.state).toBe("paused");
});

it("cannot queue or commit a send once its thread is settled, even before restart", async () => {
  const { engine, phases } = await open();
  const { card } = ready(phases, thread(engine));
  vi.spyOn(phases, "blocksSettlement").mockReturnValueOnce(false);
  expect(engine.settle(card.threadId)).toBe(true);
  expect(phases.queued(card.id)).toEqual([]);
  expect(() => phases.recordIntent(card.id, "search", intent)).toThrow(/cannot commit/);
});

it.each([
  { argv: ["workflow", "run", "sync-template.yml", "-R", "Azure/storage", "--ref", "main"] },
  { bindings: [{ name: "repo", value: "Azure/storage" }] },
])("refuses a delivery with the wrong repository in either binding: %j", async (change) => {
  const { engine, phases } = await open();
  const { card } = ready(phases, thread(engine));
  expect(() => phases.recordIntent(card.id, "search", { ...intent, ...change })).toThrow(
    /cannot commit/,
  );
  phases.recordIntent(card.id, "search", {
    ...intent,
    argv: ["workflow", "run", "sync-template.yml", "-R", "azure/search", "--ref", "main"],
    bindings: [{ name: "repo", value: "AZURE/SEARCH" }],
  });
});

it("refuses unread approval without invalidating the waiting card", async () => {
  const { engine, phases } = await open();
  const draft = { kind: "deliver" as const, commit, targets: [targets[0]] };
  const card = phases.raise(thread(engine), draft);
  const input = { threadId: card.threadId, phaseId: card.id, confirmation: "" };
  expect(() => phases.decide(input, undefined, "You")).toThrow(/GitHub was not read/);
  expect(phases.read(card.id)?.state).toBe("not-approved");
  phases.decide(input, draft, "You");
});

it("rejects replayed approval and cannot use it to resume a paused phase", async () => {
  const { engine, phases } = await open();
  const { card, draft, input } = ready(phases, thread(engine));
  expect(() => phases.decide(input, draft, "Another")).toThrow(/no longer awaiting/);
  phases.operate("pause", input, "You");
  expect(() => phases.decide(input, draft, "Another")).toThrow(/no longer awaiting/);
  expect(phases.read(card.id)).toMatchObject({ state: "paused", authorization: { by: "You" } });
});

it("invalidates approval when only the left-out list changes", async () => {
  const { engine, phases } = await open();
  const draft = { kind: "deliver" as const, commit, targets: [targets[0]] };
  const card = phases.raise(thread(engine), draft);
  expect(() =>
    phases.decide(
      { threadId: card.threadId, phaseId: card.id, confirmation: "" },
      { ...draft, leftOut: [{ ...targets[1], reason: "Not read." }] },
      "You",
    ),
  ).toThrow(/targets changed/);
});

it("refuses another rollout while an ended phase still has a send in flight", async () => {
  const { engine, phases } = await open();
  const first = ready(phases, thread(engine));
  phases.recordIntent(first.card.id, "search", intent);
  phases.operate("end", first.input, "You");
  const draft = { kind: "deliver" as const, commit: newer, targets: [targets[1]] };
  const second = phases.raise(thread(engine, newer.sha), draft);
  expect(() =>
    phases.decide(
      { threadId: second.threadId, phaseId: second.id, confirmation: "" },
      draft,
      "You",
    ),
  ).toThrow(/Rollout aaaaaaa is sending/);
});

it.each(["non-pending", "paused", "unheld stop"] as const)(
  "refuses intent on %s",
  async (state) => {
    const { engine, phases } = await open();
    const { card, input } = ready(phases, thread(engine));
    if (state === "non-pending") {
      phases.recordIntent(card.id, "search", intent);
      phases.recordResult(card.id, "search", { state: "applied" });
    } else if (state === "paused") {
      phases.operate("pause", input, "You");
    } else {
      phases.updateStops(card.id, [stop]);
    }
    expect(() => phases.recordIntent(card.id, "search", intent)).toThrow(/cannot commit/);
  },
);

it("pauses an active phase after more than 30 minutes away", async () => {
  let host = await open();
  const { card } = ready(host.phases, thread(host.engine));
  now += 30 * 60_000;
  host = await open();
  expect(host.phases.queued(card.id)).toEqual(targets);
  now++;
  host = await open();
  expect(host.phases.read(card.id)?.state).toBe("paused");
  expect(host.phases.queued(card.id)).toEqual([]);
});

it("names the rollout that holds a fork", async () => {
  const { engine, phases } = await open();
  const first = ready(phases, thread(engine));
  phases.recordIntent(first.card.id, "search", intent);
  phases.operate("end", first.input, "You");
  expect(() =>
    phases.raise(thread(engine, newer.sha), {
      kind: "deliver",
      commit: newer,
      targets: [targets[0]],
    }),
  ).toThrow(/Rollout aaaaaaa holds this fork/);
});

it("reads stored receipts, holds and supersession after a settled thread reloads", async () => {
  let host = await open();
  const { card, input } = ready(host.phases, thread(host.engine));
  const url = "https://github.com/Azure/search/actions/runs/12";
  host.phases.recordIntent(card.id, "search", intent);
  host.phases.recordResult(card.id, "search", {
    state: "failed",
    outcome: { runUrl: url, reason: "Run failed." },
  });
  host.phases.updateStops(card.id, [stop]);
  host.phases.operate("hold", { ...input, stopId: stop.id }, "You", [stop]);
  host.phases.operate("supersede", input, "You", [], newer.sha);
  expect(host.engine.settle(input.threadId)).toBe(true);
  host = await open();
  expect(
    host.phases.readStored({ threadId: input.threadId, phaseId: card.id }).phase,
  ).toMatchObject({
    card,
    state: "superseded",
    authorization: { by: "You", at: now },
    targets: [
      { ...targets[0], state: "failed", reason: "Run failed.", url },
      { ...targets[1], state: "left-out" },
    ],
    held: [{ service: stop.service, stopId: stop.id }],
    stops: [stop],
    supersededBy: newer.sha,
  });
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
  const selector = { threadId: input.threadId, phaseId: input.phaseId };
  send("thread.phase.read", { ...selector, ledger: {} });
  expect(messages.at(-1)).toMatchObject({ type: "error", payload: { code: "invalid_message" } });
  send("thread.phase.read", { ...selector, threadId: "another-thread" });
  await vi.waitFor(() =>
    expect(messages.at(-1)).toMatchObject({ type: "error", payload: { code: "phase_refused" } }),
  );
  const stored = db.prepare("SELECT * FROM phases WHERE id = ?");
  const before = stored.get(input.phaseId);
  send("thread.phase.read", selector);
  await vi.waitFor(() =>
    expect(messages.at(-1)).toMatchObject({
      type: "thread.phase.read-result",
      payload: {
        ...selector,
        phase: {
          card: { id: input.phaseId, kind: "deliver", targets },
          state: "active",
          authorization: { by: "You", at: now },
          targets: targets.map((target) => ({ ...target, state: "pending" })),
          held: [],
          stops: [],
        },
      },
    }),
  );
  expect(stored.get(input.phaseId)).toEqual(before);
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
