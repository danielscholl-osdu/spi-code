// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IntentReceipt } from "@spi-code/contracts";
import { ThreadEngine } from "@spi-code/threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HostExec } from "../exec/host-exec.js";
import { openStore } from "../store/open.js";
import { reconcilePhases } from "./phase-reconcile.js";
import { PhaseStore } from "./phase-store.js";
import { type CardExecutor, CardStore } from "./store.js";
import { RECEIPT_VISIBILITY_MS, SyncTemplateReconciler } from "./sync-template-reconcile.js";

vi.mock("node:child_process", async (original) => {
  const childProcess = await original<typeof import("node:child_process")>();
  return { ...childProcess, spawn: vi.fn(childProcess.spawn) };
});

// Fields captured from the public Azure/osdu-spi-search Actions list and run-detail APIs.
const repo = "Azure/osdu-spi-search";
const runId = 50184710980;
const runUrl = `https://github.com/${repo}/actions/runs/${runId}`;
const accountId = 26447046;
const run = {
  id: runId,
  path: ".github/workflows/sync-template.yml",
  event: "workflow_dispatch",
  status: "completed",
  conclusion: "success",
  created_at: "2026-12-17T23:36:51Z",
  html_url: runUrl,
  run_attempt: 1,
  actor: { id: accountId },
  repository: { full_name: repo },
};
const secondRun = {
  ...run,
  id: 46495072805,
  html_url: `https://github.com/${repo}/actions/runs/46495072805`,
  created_at: "2026-11-30T19:25:36Z",
};
const details = `repos/${repo}/actions/runs/${runId}`;
const listPath = `repos/${repo}/actions/workflows/sync-template.yml/runs`;
const beforeBoth = Date.parse("2026-11-30T19:25:35.900Z");
function listPage(page: number) {
  const query = new URLSearchParams({
    event: "workflow_dispatch",
    created: ">=2026-11-30T19:25:35Z",
    per_page: "100",
    page: String(page),
  });
  return `${listPath}?${query}`;
}
const getRoutes = new Set(["user", details, listPage(1), listPage(2)]);
const forbidden = {
  GH_TOKEN: "fixture-gh-token",
  GITHUB_TOKEN: "fixture-github-token",
  GH_HOST: "example.invalid",
  GH_CONFIG_DIR: "fixture-config",
  SPI_SKIP_GUARD: "1",
  SPI_DISABLE_DEPLOY_GUARD: "1",
};

type Reply = { body?: unknown; raw?: string; error?: string };
type Route = (path: string) => Reply;
let directory: string;
let cleanup: (() => Promise<void>) | undefined;
let calls: string[];
let route: Route;
let now: number;
const receipt = { exitCode: 0, runUrl };

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "spi-reconcile-"));
  now = beforeBoth;
  calls = [];
  route = () => ({ error: "unexpected gh command" });
  const realSpawn = vi.mocked(spawn).getMockImplementation();
  if (!realSpawn) throw new Error("Missing process launcher for fake gh.");
  vi.mocked(spawn).mockImplementation((file, args, opts) => {
    expect(file).toBe("gh");
    expect(args?.slice(0, 3)).toEqual(["api", "--hostname", "github.com"]);
    expect(args).toHaveLength(4);
    const path = args?.[3];
    if (!path || !getRoutes.has(path))
      throw new Error("Fake gh only accepts the reconciliation GET routes.");
    calls.push(path);
    const replyFile = join(directory, `gh-reply-${calls.length}.json`);
    writeFileSync(replyFile, JSON.stringify(route(path)));
    return realSpawn(
      process.execPath,
      [
        "-e",
        `const reply = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
        if (${JSON.stringify(Object.keys(forbidden))}.some((key) => key in process.env)) {
          process.stderr.write("unsafe child environment");
          process.exitCode = 2;
        } else {
          if (reply.error) process.stderr.write(reply.error);
          if (reply.raw !== undefined) process.stdout.write(reply.raw);
          if (reply.body !== undefined) process.stdout.write(JSON.stringify(reply.body));
          process.exitCode = reply.error ? 1 : 0;
        }`,
        replyFile,
      ],
      opts,
    );
  });
});

afterEach(async () => {
  try {
    await cleanup?.();
    const spawns = vi.mocked(spawn).mock.calls;
    for (const [index, [file, args, opts]] of spawns.entries()) {
      expect(file).toBe("gh");
      expect(args).toEqual(["api", "--hostname", "github.com", calls[index]]);
      for (const key of Object.keys(forbidden)) expect(opts?.env).not.toHaveProperty(key);
    }
    expect(spawns).toHaveLength(calls.length);
  } finally {
    cleanup = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.mocked(spawn).mockReset();
    await rm(directory, { recursive: true, force: true });
  }
});

function open() {
  const db = openStore(join(directory, "store.sqlite"));
  const engine = new ThreadEngine<never>(db, {
    runtime: { run: async () => {} },
    workspace: { resolve: () => ({ cwd: "." }) },
    context: { prepare: () => ({ instructions: "", attachments: [] }) },
    tools: { offer: () => [] },
  });
  const cards = new CardStore(db, engine);
  const exec = new HostExec({
    appData: directory,
    capturedPath: process.env.PATH ?? "",
    installer: { binDir: async () => undefined },
    env: { ...process.env, ...forbidden },
  });
  const reconciler = new SyncTemplateReconciler(cards, exec, () => now);
  cleanup = async () => {
    reconciler.stop();
    await engine.shutdown();
    db.close();
  };
  return { db, cards, engine, exec, reconciler };
}

function raise(cards: CardStore, threadId: string) {
  return cards.raise({
    threadId,
    tool: "sync_template",
    tier: "change",
    target: { repo, label: "Search" },
    args: null,
    bindings: [],
  });
}

function sending(reply: IntentReceipt | Promise<IntentReceipt>, finish?: CardExecutor) {
  const { db, cards, engine, reconciler } = open();
  const threadId = engine.create({ scope: "service:search" });
  const offered = raise(cards, threadId);
  if (!offered.raised) throw new Error("Expected a fresh card.");
  const { id: cardId } = offered.card;
  cards.register("sync_template", async (card, writes) => {
    // Only the store's synchronous intent commit uses this clock.
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      writes.record({
        argv: ["workflow", "run", "sync-template.yml", "-R", repo],
        bindings: [],
        accountId: String(accountId),
      });
    } finally {
      clock.mockRestore();
    }
    writes.executing();
    writes.attachReceipt(await reply);
    return finish?.(card, writes);
  });
  const decision = cards.decide({ threadId, cardId, decision: "approve" });
  return { db, cards, engine, reconciler, cardId, threadId, decision };
}

async function dispatched(reply: IntentReceipt, finish?: CardExecutor) {
  const dispatch = sending(reply, finish);
  await dispatch.decision;
  return dispatch;
}

function listing(workflow_runs: unknown[], total_count = workflow_runs.length): Route {
  return (path) =>
    path === "user" ? { body: { id: accountId } } : { body: { total_count, workflow_runs } };
}

function expectHeld(cards: CardStore, threadId: string, cardId: string) {
  expect(raise(cards, threadId)).toMatchObject({ raised: false, id: cardId, state: "unknown" });
  expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
  expect(cards.listIntents()[0]?.closedAs).toBeNull();
}

it.each(["matching", "another account", "missing"] as const)(
  "releases an unknown phase Deliver only for its recorded run: %s",
  async (evidence) => {
    const { db, engine, exec } = open();
    const commit = {
      sha: "a".repeat(40),
      label: "aaaaaaa",
      at: new Date(beforeBoth).toISOString(),
    };
    const threadId = engine.create({ scope: "template", rollout: commit.sha });
    const store = new PhaseStore(db, engine, true);
    const draft = { kind: "deliver" as const, commit, targets: [{ repo, service: "search" }] };
    const card = store.raise(threadId, draft);
    const input = { threadId, phaseId: card.id, confirmation: "" as const };
    store.decide(input, draft, "You");
    store.recordIntent(card.id, "search", {
      tool: "sync_template",
      templateMain: "b".repeat(40),
      argv: ["workflow", "run", "sync-template.yml", "-R", repo, "--ref", "main"],
      accountId: String(accountId),
      intentAt: beforeBoth,
      bindings: [{ name: "repo", value: repo }],
    });
    store.recordResult(card.id, "search", {
      state: "unknown",
      receipt: { runUrl, exitCode: null },
    });
    store.operate("end", input, "You");
    route = () => ({
      body:
        evidence === "matching"
          ? run
          : evidence === "another account"
            ? { ...run, actor: { id: accountId + 1 } }
            : { ...run, repository: null },
    });
    const recovered = new PhaseStore(db, engine, false);
    await reconcilePhases(recovered, exec, () => undefined, new AbortController().signal);
    expect(recovered.attempt(card.id, "search")?.state).toBe(
      evidence === "matching" ? "applied" : "unknown",
    );
    expect(!!recovered.reservation(repo)).toBe(evidence !== "matching");
    expect(calls).toEqual([details]);
  },
);

it("applies a matching receipt without reading the active account, releases the fork and awaits sweep proof for the lane", async () => {
  const { cards, threadId, cardId, reconciler } = await dispatched(receipt);
  route = () => ({ body: run });
  await reconciler.reconcileCard(cardId);
  expect(cards.get(cardId)).toMatchObject({
    state: "applied",
    outcome: { runUrl, workflowResult: "success" },
  });
  expect(calls).toEqual([details]);
  expect(raise(cards, threadId)).toMatchObject({ raised: true });
  expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
  await reconciler.reconcileAll((identified) => identified.runId === runId + 1);
  expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
  await reconciler.reconcileAll((identified) => {
    expect(identified).toEqual({ repo, runId, runUrl });
    return true;
  });
  expect(cards.laneCharges()).toEqual([]);
  expect(calls).toEqual([details]);
});

it.each([
  ["actor", { ...run, actor: { id: accountId + 1 } }],
  ["workflow", { ...run, path: ".github/workflows/validate.yml" }],
  ["event", { ...run, event: "schedule" }],
  ["repository", { ...run, repository: { full_name: "Azure/other" } }],
  ["run ID", secondRun],
  ["run URL", { ...run, html_url: secondRun.html_url }],
])("keeps a receipt for a different %s unknown", async (_field, body) => {
  const { cards, threadId, cardId, reconciler } = await dispatched(receipt);
  route = () => ({ body });
  await reconciler.reconcileAll(() => true);
  expect(cards.get(cardId)).toMatchObject({
    state: "unknown",
    outcome: { reason: "receipt does not match" },
  });
  expectHeld(cards, threadId, cardId);
  expect(calls).toEqual([details]);
});

it.each([
  ["not visible", { error: "gh: Not Found (HTTP 404)" }, "gh: Not Found (HTTP 404)"],
  [
    "signed out",
    { error: "gh: To get started with GitHub CLI, please run:  gh auth login" },
    "signed out of GitHub",
  ],
  [
    "authentication error",
    { error: "gh: Bad credentials (HTTP 401)" },
    "gh: Bad credentials (HTTP 401)",
  ],
  [
    "network failure",
    { error: "error connecting to api.github.com" },
    "error connecting to api.github.com",
  ],
  ["server failure", { error: "gh: HTTP 502", raw: "<html>Bad Gateway</html>" }, "gh: HTTP 502"],
  ["unparseable response", { raw: "<html>Incomplete response</html>" }, "no JSON found in output"],
  ["missing actor", { body: { ...run, actor: null } }, "invalid workflow run"],
])(
  "bounds the executing delay for %s and reads the receipt again after recovery",
  async (_kind, reply, cause) => {
    const { cards, threadId, cardId, reconciler } = await dispatched(receipt);
    route = () => reply;
    now += RECEIPT_VISIBILITY_MS - 1;
    await reconciler.reconcileCard(cardId);
    expect(cards.get(cardId)?.state).toBe("executing");
    now++;
    await reconciler.reconcileAll(() => true);
    expect(cards.get(cardId)).toMatchObject({
      state: "unknown",
      outcome: { reason: `run not read: ${cause}` },
    });
    expectHeld(cards, threadId, cardId);
    route = () => ({ body: run });
    await reconciler.reconcileAll();
    expect(cards.get(cardId)?.state).toBe("applied");
    expect(calls).toEqual([details, details, details]);
  },
);

it.each([
  [
    "applies a receipt that became visible",
    { body: run },
    { state: "applied", outcome: { runUrl, workflowResult: "success" } },
  ],
  [
    "records the latest read failure",
    { error: "gh: HTTP 502" },
    { state: "unknown", outcome: { reason: "run not read: gh: HTTP 502", lookup: null } },
  ],
])("%s at the visibility deadline without a sweep", async (_kind, reply, expected) => {
  const { cards, threadId, cardId, reconciler } = await dispatched(receipt);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  route = () => ({ error: "gh: Not Found (HTTP 404)" });
  await reconciler.reconcileCard(cardId);
  now += RECEIPT_VISIBILITY_MS - 1;
  await vi.advanceTimersByTimeAsync(RECEIPT_VISIBILITY_MS - 1);
  expect(cards.get(cardId)?.state).toBe("executing");
  expect(calls).toEqual([details]);
  route = () => reply;
  now++;
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(cards.get(cardId)).toMatchObject(expected));
  if (expected.state === "unknown") expectHeld(cards, threadId, cardId);
  expect(calls).toEqual([details, details]);
});

it("cancels scheduled visibility expiry at shutdown", async () => {
  const { cards, cardId, reconciler } = await dispatched(receipt);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  route = () => ({ error: "gh: Not Found (HTTP 404)" });
  await reconciler.reconcileCard(cardId);
  reconciler.stop();
  await vi.advanceTimersByTimeAsync(RECEIPT_VISIBILITY_MS);
  expect(cards.get(cardId)?.state).toBe("executing");
  expect(calls).toEqual([details]);
});

it.each([
  ["one candidate", [run], [runId]],
  ["several candidates", [run, secondRun], [runId, secondRun.id]],
  ["another actor", [{ ...run, actor: { id: accountId + 1 } }], []],
  ["a candidate in the intent's second", [{ ...run, created_at: "2026-11-30T19:25:35Z" }], [runId]],
  ["before the intent", [{ ...run, created_at: "2026-11-30T19:25:34Z" }], []],
  ["a scheduled run", [{ ...run, event: "schedule" }], []],
  ["no runs", [], []],
] as const)(
  "keeps the fork and lane held with %s and no receipt URL",
  async (_kind, found, ids) => {
    const { cards, threadId, cardId, reconciler } = await dispatched({ exitCode: 0 });
    route = listing([...found]);
    await reconciler.reconcileAll(() => true);
    expectHeld(cards, threadId, cardId);
    expect(cards.get(cardId)?.outcome?.lookup).toEqual({
      candidates: ids.map((id) => expect.objectContaining({ id })),
    });
    expect(calls).toEqual(["user", expect.stringContaining(`${listPath}?`)]);
    const query = new URLSearchParams(calls[1]?.split("?")[1]);
    expect(query.get("event")).toBe("workflow_dispatch");
    expect(query.get("created")).toBe(">=2026-11-30T19:25:35Z");
  },
);

it.each([
  ["changed account", { body: { id: accountId + 1 } }, "account changed"],
  [
    "signed out",
    { error: "gh: To get started with GitHub CLI, please run:  gh auth login" },
    "account not read",
  ],
  ["account error", { error: "gh: HTTP 502" }, "account not read"],
  ["no account ID", { body: { id: null } }, "account not read"],
])("avoids candidate search with %s and clears stale evidence", async (_kind, reply, reason) => {
  const { cards, threadId, cardId, reconciler } = await dispatched({ exitCode: 0 });
  route = listing([run]);
  await reconciler.reconcileAll();
  expect(cards.get(cardId)?.outcome?.lookup).toEqual({
    candidates: [expect.objectContaining({ id: runId })],
  });
  route = () => reply;
  await reconciler.reconcileAll();
  expectHeld(cards, threadId, cardId);
  expect(cards.get(cardId)?.outcome).toMatchObject({ reason, lookup: null });
  expect(calls).toEqual(["user", listPage(1), "user"]);
});

it.each([
  ["capped", { body: { total_count: 1000, workflow_runs: [run] } }, "workflow run listing capped"],
  ["cut", { body: { total_count: 2, workflow_runs: [run] } }, "incomplete workflow run listing"],
  ["failed", { error: "gh: HTTP 502", raw: "<html>Bad Gateway</html>" }, "gh: HTTP 502"],
  [
    "missing fields",
    { body: { total_count: 1, workflow_runs: [{ ...run, repository: undefined }] } },
    "invalid workflow run listing",
  ],
])("keeps retry disabled when the run listing is %s", async (_kind, reply, cause) => {
  const { cards, threadId, cardId, reconciler } = await dispatched({ exitCode: null });
  route = (path) => (path === "user" ? { body: { id: accountId } } : reply);
  await reconciler.reconcileAll();
  expectHeld(cards, threadId, cardId);
  expect(cards.get(cardId)?.outcome).toMatchObject({
    reason: `runs not read: ${cause}`,
    lookup: null,
  });
  expect(calls).toEqual(["user", expect.stringContaining(`${listPath}?`)]);
});

it("reads a full next page and lists every own-account candidate", async () => {
  const { cards, cardId, reconciler } = await dispatched({ exitCode: 0 });
  const otherRuns = Array.from({ length: 99 }, (_, index) => ({
    ...run,
    id: runId + index + 1,
    html_url: `https://github.com/${repo}/actions/runs/${runId + index + 1}`,
    actor: { id: accountId + 1 },
  }));
  route = (path) => {
    const page = new URLSearchParams(path.split("?")[1]).get("page");
    return listing(page === "2" ? [secondRun] : [run, ...otherRuns], 101)(path);
  };
  await reconciler.reconcileAll();
  expect(cards.get(cardId)?.outcome?.lookup).toEqual({
    candidates: [runId, secondRun.id].map((id) => expect.objectContaining({ id })),
  });
  expect(calls).toEqual([
    "user",
    expect.stringContaining("page=1"),
    expect.stringContaining("page=2"),
  ]);
});

it("leaves the card executing while a sweep overlaps the sender before it records a receipt", async () => {
  let finishSend!: (receipt: IntentReceipt) => void;
  const reply = new Promise<IntentReceipt>((resolve) => {
    finishSend = resolve;
  });
  const { cards, cardId, reconciler, decision } = sending(reply);
  route = listing([run]);
  try {
    expect(cards.get(cardId)?.state).toBe("executing");
    expect(cards.listIntents()[0]?.intent.receipt).toBeUndefined();
    await reconciler.reconcileAll(() => true);
    expect(cards.get(cardId)?.state).toBe("executing");
    expect(calls).toEqual([]);
  } finally {
    finishSend(receipt);
    await decision;
  }
});

it("reconciles a startup-recovered unknown from its durable receipt", async () => {
  const { cardId, threadId } = await dispatched(receipt);
  await cleanup?.();
  const { cards, reconciler } = open();
  expectHeld(cards, threadId, cardId);
  route = () => ({ body: run });
  await reconciler.reconcileAll();
  expect(cards.get(cardId)).toMatchObject({ state: "applied", outcome: { runUrl } });
  expect(calls).toEqual([details]);
});

it("honors a definitive send refusal and allows a new card without a lookup", async () => {
  const { cards, threadId, cardId, reconciler } = await dispatched(
    { exitCode: 1 },
    (_card, writes) => {
      writes.close({
        state: "not applied",
        outcome: { reason: "GitHub refused the dispatch (HTTP 422)" },
      });
    },
  );
  await reconciler.reconcileAll();
  expect(cards.get(cardId)?.state).toBe("not applied");
  expect(cards.laneCharges()).toEqual([]);
  expect(raise(cards, threadId)).toMatchObject({
    raised: true,
    card: { id: expect.not.stringMatching(cardId) },
  });
  expect(calls).toEqual([]);
});

it("keeps the card applied while the identified run later fails", async () => {
  const { cards, cardId, reconciler } = await dispatched(receipt);
  route = () => ({ body: { ...run, status: "in_progress", conclusion: null } });
  await reconciler.reconcileCard(cardId);
  expect(cards.get(cardId)).toMatchObject({ state: "applied", outcome: { runUrl } });
  expect(cards.get(cardId)?.outcome?.workflowResult).toBeUndefined();
  route = () => ({ body: { ...run, conclusion: "failure" } });
  await reconciler.reconcileAll();
  expect(cards.get(cardId)).toMatchObject({
    state: "applied",
    outcome: { runUrl, workflowResult: "failure" },
  });
  await reconciler.reconcileAll();
  expect(calls).toEqual([details, details]);
});

it("leaves a damaged intent unknown with both holds after restart", async () => {
  const { db, cardId, threadId } = await dispatched(receipt);
  db.prepare("UPDATE act_intents SET intent_json = 'null' WHERE card_id = ?").run(cardId);
  await cleanup?.();
  const { cards, reconciler } = open();
  await reconciler.reconcileAll(() => true);
  expect(cards.get(cardId)).toMatchObject({
    state: "unknown",
    outcome: { reason: "record inconsistent" },
  });
  expect(raise(cards, threadId)).toMatchObject({ raised: false, id: cardId, count: 1 });
  expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
  expect(calls).toEqual([]);
});

it("restores applied from a recovered card with its readable closed intent and receipt", async () => {
  const { db, cardId } = await dispatched(receipt, (_card, writes) => {
    writes.close({ state: "applied", outcome: { runUrl } });
  });
  db.prepare("UPDATE act_cards SET card_json = 'null' WHERE id = ?").run(cardId);
  await cleanup?.();
  const { cards, reconciler } = open();
  expect(cards.get(cardId)).toMatchObject({
    state: "unknown",
    outcome: { reason: "record unreadable" },
  });
  route = () => ({ body: run });
  await reconciler.reconcileAll();
  expect(cards.get(cardId)).toMatchObject({
    state: "applied",
    outcome: { runUrl, workflowResult: "success" },
  });
  expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
  expect(calls).toEqual([details]);
});

it("does not read a receipt URL outside the bound GitHub repository", async () => {
  const { cards, threadId, cardId, reconciler } = await dispatched({
    exitCode: 0,
    runUrl: runUrl.replace(repo, "Azure/other"),
  });
  await reconciler.reconcileCard(cardId);
  expect(cards.get(cardId)?.outcome?.reason).toBe("receipt does not match");
  expectHeld(cards, threadId, cardId);
  expect(calls).toEqual([]);
});

it("serializes overlapping lookups and gives the committed sweep its lane release", async () => {
  const { cards, cardId, reconciler } = await dispatched(receipt);
  route = () => ({ body: run });
  await Promise.all([
    reconciler.reconcileCard(cardId),
    reconciler.reconcileAll(({ runId: coveredId }) => coveredId === runId),
  ]);
  expect(cards.get(cardId)?.state).toBe("applied");
  expect(cards.laneCharges()).toEqual([]);
  expect(calls).toEqual([details]);
});
