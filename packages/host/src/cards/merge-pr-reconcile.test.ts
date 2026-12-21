// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IntentReceipt } from "@spi-code/contracts";
import { cacheSchema, emptyCache, factsSchema, Sweeper } from "@spi-code/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { syncTemplateFixture } from "../../test/watch/sync-template-fixture.js";
import { HostExec } from "../exec/host-exec.js";
import { startHost } from "../host.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import { SweepService } from "../sweep/service.js";
import { mergeRunCoverage, releaseCoveredMergeLanes } from "../sweep/template-dispatch.js";
import { openThreadHost } from "../threads/wiring.js";
import { MERGE_VISIBILITY_MS, MergePrReconciler, observePhaseMerge } from "./merge-pr-reconcile.js";
import { reconcilePhases } from "./phase-reconcile.js";
import { PhaseStore } from "./phase-store.js";

vi.mock("node:child_process", async (original) => {
  const childProcess = await original<typeof import("node:child_process")>();
  return { ...childProcess, spawn: vi.fn(childProcess.spawn) };
});

vi.mock("../env/shell-environment.js", async (original) => ({
  ...(await original<typeof import("../env/shell-environment.js")>()),
  captureLoginShellPath: async () => ({ path: "", captured: true, failures: [] }),
}));

// REST field projections captured from Azure/osdu-spi-partition #272 and its merge commit.
// The GraphQL selection uses the public schema, with those same PR and commit identifiers.
const fixture: {
  graphql: {
    data: {
      repository: {
        nameWithOwner: string;
        pullRequest: {
          number: number;
          state: string;
          headRefOid: string;
          mergeQueueEntry?: { id: string } | null | undefined;
          autoMergeRequest?: { mergeMethod: string } | null | undefined;
          mergeCommit: { oid: string } | null;
        };
      };
    };
  };
  pull: {
    number: number;
    state: string;
    merged: boolean;
    merge_commit_sha: string;
    merged_by?: { id: number; login: string } | null;
    base: { repo: { full_name: string } };
  };
  commit: { sha: string; parents?: Array<{ sha: string }> | null };
} = JSON.parse(readFileSync(new URL("./fixtures/merge-pr-reads.json", import.meta.url), "utf8"));

const { nameWithOwner: repo, pullRequest: pr } = fixture.graphql.data.repository;
const { number, headRefOid: headSha } = pr;
const baseSha = fixture.commit.parents?.[0]?.sha ?? "";
const mergeSha = fixture.commit.sha;
const account = { id: 26447046, login: "danielscholl" };
const target = { repo, number, headSha, baseSha };
const mergeArgv = [
  "pr",
  "merge",
  String(number),
  "-R",
  repo,
  "--merge",
  "--match-head-commit",
  headSha,
];
const restPull = `repos/${repo}/pulls/${number}`;
const restCommit = `repos/${repo}/commits/${mergeSha}`;
const otherHead = "fe448fb7ca38dabccfee9cf9aa768995ea84653b";

let directory: string;
let database: string;
let replies: Record<string, { json?: unknown; stdout?: string; exit?: number; wait?: number }>;
let calls: string[];
let dispose: (() => Promise<void>) | undefined;
let sendEndedAt: number;
let now: number;

function readOpen(patch: Partial<typeof pr> = {}) {
  const graph = structuredClone(fixture.graphql);
  graph.data.repository.pullRequest = {
    ...pr,
    state: "OPEN",
    mergeCommit: null,
    ...patch,
  };
  replies.graphql = { json: graph };
}

function receipt(overrides: Partial<IntentReceipt> = {}) {
  return (intentAt: number): IntentReceipt => ({
    exitCode: 0,
    sendEndedAt: intentAt + 1,
    output: `✓ Merged pull request ${repo}#${number} (Sync Template)\n`,
    ...overrides,
  });
}

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "spi-merge-lookup-")));
  database = join(directory, "store.sqlite");
  replies = {
    graphql: { json: structuredClone(fixture.graphql) },
    [restPull]: { json: structuredClone(fixture.pull) },
    [restCommit]: { json: structuredClone(fixture.commit) },
  };
  calls = [];
  const launch = vi.mocked(spawn).getMockImplementation();
  if (!launch) throw new Error("Missing process launcher for fake gh.");
  vi.mocked(spawn).mockImplementation((file, args, options) => {
    const path = args?.[3] ?? "";
    calls.push(path);
    expect(file).toBe("gh");
    expect(args?.slice(0, 3)).toEqual(["api", "--hostname", "github.com"]);
    expect(Object.hasOwn(replies, path)).toBe(true);
    if (path === "graphql") {
      expect(args?.slice(4, 6)).toEqual(["--method", "POST"]);
      expect(args?.join(" ")).toContain("pullRequest(number: $number)");
      expect(args?.join(" ")).toContain("mergeQueueEntry");
      expect(args?.join(" ")).toContain("autoMergeRequest");
      expect(args?.slice(-6)).toEqual([
        "-f",
        "owner=Azure",
        "-f",
        "name=osdu-spi-partition",
        "-F",
        `number=${number}`,
      ]);
    } else {
      expect(args).toHaveLength(4);
    }
    const input = join(directory, `gh-input-${calls.length}.json`);
    writeFileSync(
      input,
      JSON.stringify({
        cwd: options?.cwd ?? process.cwd(),
        log: join(directory, "gh.log"),
        replies,
        dispatch: {},
        forbidden: ["GH_TOKEN", "GITHUB_TOKEN", "SPI_SKIP_GUARD"],
      }),
    );
    return launch(
      process.execPath,
      [
        fileURLToPath(new URL("./fixtures/sync-template-gh.mjs", import.meta.url)),
        input,
        ...(args ?? []),
      ],
      options,
    );
  });
});

afterEach(async () => {
  try {
    await dispose?.();
    const processes = vi.mocked(spawn).mock.calls;
    expect(processes.map(([, args]) => args?.[0])).toEqual(calls.map(() => "api"));
  } finally {
    dispose = undefined;
    vi.mocked(spawn).mockReset();
    await rm(directory, { recursive: true, force: true });
  }
});

function open(wired = false) {
  const db = openStore(database);
  const exec = new HostExec({
    appData: directory,
    capturedPath: process.env.PATH ?? "",
    installer: { binDir: async () => undefined },
    env: {},
  });
  const unavailable = () => {
    throw new Error("This test only uses the card host.");
  };
  const host = openThreadHost({
    db,
    storePath: database,
    scopes: new ScopeRegistry([]),
    savedSweep: () => undefined,
    git: unavailable,
    runtime: unavailable,
    workspaces: unavailable,
    env: {},
    ...(wired ? { exec } : {}),
  });
  const reconciler = new MergePrReconciler(host.cards, exec, () => now);
  dispose = async () => {
    reconciler.stop();
    await host.stop();
    db.close();
  };
  return { db, exec, host, cards: host.cards, reconciler };
}

it.each([
  "open",
  "closed",
  "changed",
  "merged",
  "unread",
  "refused without acknowledgment",
] as const)(
  "recovers a phase merge across End with GitHub reporting %s, without sending again",
  async (observation) => {
    const { host, db, exec } = open();
    const commit = { sha: "a".repeat(40), label: "aaaaaaa", at: new Date().toISOString() };
    const threadId = host.engine.create({ scope: "template", rollout: commit.sha });
    const phaseStore = new PhaseStore(db, host.engine, true);
    const draft = {
      kind: "merge" as const,
      commit,
      targets: [{ repo, service: "partition", number, headSha }],
    };
    const phase = phaseStore.raise(threadId, draft);
    const approval = { threadId, phaseId: phase.id, confirmation: "merge 1" };
    phaseStore.decide(approval, draft, "You");
    const intentAt = Date.now() - 10 * MERGE_VISIBILITY_MS;
    phaseStore.recordIntent(phase.id, "partition", {
      tool: "merge_pr",
      mergePr: target,
      templateMain: commit.sha,
      argv: mergeArgv,
      bindings: [],
      accountId: String(account.id),
      intentAt,
    });
    if (observation === "refused without acknowledgment")
      phaseStore.recordResult(phase.id, "partition", {
        state: "unknown",
        receipt: { exitCode: 1, sendEndedAt: intentAt + 1 },
      });
    phaseStore.operate("end", { ...approval, confirmation: "" }, "You");
    const recovered = new PhaseStore(
      db,
      host.engine,
      false,
      undefined,
      () => intentAt + MERGE_VISIBILITY_MS + 2,
    );
    if (observation === "open" || observation === "refused without acknowledgment") readOpen();
    if (observation === "closed") readOpen({ state: "CLOSED" });
    if (observation === "changed") readOpen({ headRefOid: otherHead });
    if (observation === "unread")
      replies.graphql = {
        json: { data: { repository: null }, errors: [{ message: "incomplete" }] },
      };
    const latest = vi.fn(() => undefined);
    await reconcilePhases(recovered, exec, latest, new AbortController().signal);
    expect(latest).not.toHaveBeenCalled();
    const state =
      observation === "open" || observation === "unread"
        ? "unknown"
        : observation === "merged"
          ? "applied"
          : "failed";
    expect(recovered.attempt(phase.id, "partition")).toMatchObject({
      state,
      ...(observation === "closed"
        ? { outcome: { reason: "Pull request closed without merging." } }
        : {}),
      ...(observation === "changed" ? { outcome: { reason: "Pull request head changed." } } : {}),
      ...(observation === "merged" ? { outcome: { mergeSha } } : {}),
      ...(observation === "refused without acknowledgment"
        ? { outcome: { reason: "Pull request still open at the bound head after the merge wait." } }
        : {}),
    });
    expect(!!recovered.reservation(repo)).toBe(state === "unknown");
    expect(calls[0]).toBe("graphql");
    expect(calls.slice(1).sort()).toEqual(
      observation === "merged" ? [restPull, restCommit].sort() : [],
    );
  },
);

it.each(["unacknowledged", "acknowledged"] as const)(
  "requires a read begun past the merge visibility limit for an open %s send",
  async (kind) => {
    const { exec } = open();
    readOpen();
    const intentAt = Date.now();
    const sendEndedAt = intentAt + 1;
    const deadline = sendEndedAt + MERGE_VISIBILITY_MS;
    const intent = {
      tool: "merge_pr" as const,
      mergePr: target,
      templateMain: target.baseSha,
      argv: mergeArgv,
      bindings: [],
      accountId: String(account.id),
      intentAt,
      receipt: kind === "acknowledged" ? receipt()(intentAt) : { exitCode: 1, sendEndedAt },
    };
    let readAt = deadline;
    const actual = exec.runText.bind(exec);
    vi.spyOn(exec, "runText").mockImplementation((...args) => {
      readAt += 1;
      return actual(...args);
    });
    expect(await observePhaseMerge(exec, intent, target, () => readAt)).toMatchObject({
      state: "unknown",
    });
    expect(await observePhaseMerge(exec, intent, target, () => readAt)).toMatchObject({
      state: kind === "acknowledged" ? "unknown" : "failed",
    });
  },
);

async function recorded(
  attempt: IntentReceipt | null | ((intentAt: number) => IntentReceipt) = receipt(),
) {
  const context = open();
  const { host, cards } = context;
  const threadId = host.engine.create({ scope: "service:partition" });
  const offered = cards.raise({
    threadId,
    tool: "merge_pr",
    tier: "change",
    target: { repo, label: "Partition" },
    args: null,
    bindings: [],
  });
  if (!offered.raised) throw new Error("Expected a fresh card.");
  const { id } = offered.card;
  cards.register("merge_pr", (_, writes) => {
    const intent = writes.record({
      argv: mergeArgv,
      bindings: [],
      accountId: String(account.id),
      mergePr: target,
    });
    writes.executing();
    const result = typeof attempt === "function" ? attempt(intent.intentAt) : attempt;
    sendEndedAt = result?.sendEndedAt ?? intent.intentAt + 1;
    now = Math.max(intent.intentAt, sendEndedAt);
    if (result) writes.attachReceipt(result);
  });
  await host.decideCard({ threadId, cardId: id, decision: "approve" });
  expect(cards.get(id)?.state).toBe("executing");
  return { ...context, id };
}

it("records a card receipt for a merge commit with the bound PR head and actor", async () => {
  const { cards, id, reconciler } = await recorded();
  await reconciler.reconcileCard(id);
  expect(cards.get(id)).toMatchObject({
    state: "applied",
    outcome: { mergeSha, merge: { source: "receipt", mergedBy: account } },
  });
  expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
  expect(calls[0]).toBe("graphql");
  expect(calls.slice(1).sort()).toEqual([restCommit, restPull]);
});

it("records a merge outside the app when another account merged the bound PR head", async () => {
  const { cards, id, reconciler } = await recorded();
  const other = { id: 41898282, login: "github-actions[bot]" };
  replies[restPull] = { json: { ...fixture.pull, merged_by: other } };
  await reconciler.reconcileCard(id);
  expect(cards.get(id)).toMatchObject({
    state: "applied",
    outcome: { mergeSha, merge: { source: "outside", mergedBy: other } },
  });
});

it.each([
  ["silent exit", { output: "" }],
  ["nonzero exit", { exitCode: 1 }],
  ["killed send", { exitCode: null }],
  ["wrong PR", { output: `✓ Merged pull request ${repo}#${number + 1} (Sync Template)\n` }],
  ["wrong fork", { output: `✓ Merged pull request Azure/other#${number} (Sync Template)\n` }],
  [
    "queue acknowledgment",
    {
      output: `✓ Pull request ${repo}#${number} will be added to the merge queue for main when ready\n`,
    },
  ],
  ["cut acknowledgment", { output: `✓ Merged pull request ${repo}#${number} (Sync Templ` }],
  ["empty title", { output: `✓ Merged pull request ${repo}#${number} ()` }],
] satisfies Array<[string, Partial<IntentReceipt>]>)(
  "records the same account's merge as observed after %s",
  async (_name, overrides) => {
    const { cards, id, reconciler } = await recorded(receipt(overrides));
    await reconciler.reconcileCard(id);
    expect(cards.get(id)).toMatchObject({
      state: "applied",
      outcome: { mergeSha, merge: { source: "observed", mergedBy: account } },
    });
  },
);

it.each([
  ["another head", [baseSha, otherHead]],
  ["bound head first", [headSha, otherHead]],
  ["reversed parents", [headSha, baseSha]],
  ["one parent", [headSha]],
  ["three parents", [baseSha, headSha, otherHead]],
] as const)("releases an outside merge with %s", async (_name, parents) => {
  replies[restCommit] = { json: { sha: mergeSha, parents: parents.map((sha) => ({ sha })) } };
  const { cards, id, reconciler } = await recorded();
  await reconciler.reconcileCard(id);
  expect(cards.get(id)).toMatchObject({
    state: "not applied",
    outcome: {
      mergeSha,
      reason: "Pull request merged, but not by a merge commit of the approved head.",
      merge: { source: "outside" },
    },
  });
  expect(cards.laneCharges()).toEqual([]);
});

it("names a merge at another head even after a crash with no send end", async () => {
  replies.graphql = {
    json: {
      data: {
        repository: {
          nameWithOwner: repo,
          pullRequest: {
            ...pr,
            headRefOid: otherHead,
          },
        },
      },
    },
  };
  const { cards, id, reconciler } = await recorded(receipt({ sendEndedAt: undefined }));
  await reconciler.reconcileCard(id);
  expect(cards.get(id)).toMatchObject({
    state: "not applied",
    outcome: { mergeSha, reason: "Pull request merged at another head." },
  });
  expect(cards.laneCharges()).toEqual([]);
});

it("proves the bound merge despite lingering queue and auto-merge fields", async () => {
  replies.graphql = {
    json: {
      data: {
        repository: {
          nameWithOwner: repo,
          pullRequest: {
            ...pr,
            mergeQueueEntry: { id: "MQE_1" },
            autoMergeRequest: { mergeMethod: "MERGE" },
          },
        },
      },
    },
  };
  const { cards, id, reconciler } = await recorded();
  await reconciler.reconcileCard(id);
  expect(cards.get(id)).toMatchObject({ state: "applied", outcome: { mergeSha } });
});

it.each([headSha, otherHead])(
  "keeps an acknowledged merge unknown when it still reads open at %s",
  async (headRefOid) => {
    readOpen({ headRefOid });
    const { cards, id, reconciler } = await recorded();
    now += MERGE_VISIBILITY_MS + 1;
    await reconciler.reconcileCard(id);
    expect(cards.get(id)).toMatchObject({
      state: "unknown",
      outcome: { reason: expect.stringContaining("acknowledged") },
    });
    expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
  },
);

it.each([
  [{ headRefOid: otherHead }, "head changed"],
  [{ state: "CLOSED" }, "closed without merging"],
] as const)(
  "releases an ambiguous terminated send after the bound for %j",
  async (patch, reason) => {
    readOpen(patch);
    const { cards, id, reconciler } = await recorded(receipt({ exitCode: null }));
    await reconciler.reconcileCard(id);
    expect(cards.get(id)?.state).toBe("executing");
    now += MERGE_VISIBILITY_MS + 1;
    await reconciler.reconcileCard(id);
    expect(cards.get(id)).toMatchObject({
      state: "not applied",
      outcome: { reason: expect.stringContaining(reason) },
    });
    expect(cards.laneCharges()).toEqual([]);
  },
);

it("distinguishes a later terminal closure from an open PR after an unterminated recovery", async () => {
  readOpen({ headRefOid: otherHead });
  const { cards, id, reconciler } = await recorded(
    receipt({ exitCode: null, sendEndedAt: undefined }),
  );
  now += MERGE_VISIBILITY_MS + 1;
  await reconciler.reconcileCard(id);
  expect(cards.get(id)?.state).toBe("unknown");
  expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
  readOpen({ state: "CLOSED", headRefOid: otherHead });
  await reconciler.reconcileCard(id);
  expect(cards.get(id)?.state).toBe("not applied");
  expect(cards.laneCharges()).toEqual([]);
});

it("does not close on a read begun before the bound even if it returns after the bound", async () => {
  readOpen();
  const { cards, id, exec, reconciler } = await recorded(receipt({ exitCode: null }));
  const deadline = sendEndedAt + MERGE_VISIBILITY_MS;
  now = deadline - 1;
  const run = exec.runText.bind(exec);
  vi.spyOn(exec, "runText").mockImplementationOnce(async (...args) => {
    const result = await run(...args);
    now = deadline + 1;
    return result;
  });
  await reconciler.reconcileCard(id);
  expect(cards.get(id)?.state).toBe("executing");
  await reconciler.reconcileCard(id);
  expect(cards.get(id)?.state).toBe("not applied");
});

it("does not accept an end recorded before the intent", async () => {
  readOpen();
  const { cards, id, reconciler } = await recorded((intentAt) =>
    receipt({ exitCode: null, sendEndedAt: intentAt - 1 })(intentAt),
  );
  now += 2 * MERGE_VISIBILITY_MS;
  await reconciler.reconcileCard(id);
  expect(cards.get(id)).toMatchObject({
    state: "unknown",
    outcome: { reason: expect.stringContaining("send end time") },
  });
  expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
});

it("starts the negative lookup bound only after the send ends", async () => {
  readOpen();
  const { cards, id, reconciler } = await recorded((intentAt) =>
    receipt({ exitCode: null, output: "", sendEndedAt: intentAt + 1000 })(intentAt),
  );
  const intent = cards.listIntents()[0]?.intent;
  expect(intent?.intentAt).toBeLessThan(sendEndedAt);
  now = sendEndedAt + MERGE_VISIBILITY_MS;
  await reconciler.reconcileCard(id);
  expect(cards.get(id)?.state).toBe("executing");
  expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);

  now++;
  await reconciler.reconcileCard(id);
  expect(cards.get(id)).toMatchObject({
    state: "not applied",
    outcome: { reason: expect.stringContaining("still open") },
  });
  expect(cards.laneCharges()).toEqual([]);
  expect(calls).toEqual(["graphql", "graphql"]);
});

it("leaves an in-flight send executing and does not read while it can still land", async () => {
  readOpen();
  const { cards, id, reconciler } = await recorded(null);
  now += 2 * MERGE_VISIBILITY_MS;
  await reconciler.reconcileAll();
  await reconciler.reconcileCard(id);
  expect(cards.get(id)?.state).toBe("executing");
  expect(calls).toEqual([]);
});

it("cannot prove not applied after recovering without the end of a send", async () => {
  readOpen();
  const { cards, id, reconciler } = await recorded(receipt({ sendEndedAt: undefined }));
  now += 2 * MERGE_VISIBILITY_MS;
  await reconciler.reconcileCard(id);
  expect(cards.get(id)).toMatchObject({
    state: "unknown",
    outcome: { reason: expect.stringContaining("send end time") },
  });
  expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
});

it.each([
  [
    "contradictory closure",
    { state: "CLOSED", mergeCommit: { oid: mergeSha } },
    "reported a merge commit",
  ],
  ["queued", { mergeQueueEntry: { id: "MQE_1" } }, "merge queue"],
  ["auto-merge enabled", { autoMergeRequest: { mergeMethod: "MERGE" } }, "auto-merge"],
  ["missing queue evidence", { mergeQueueEntry: undefined }, "not read"],
  ["missing auto-merge evidence", { autoMergeRequest: undefined }, "not read"],
] satisfies Array<[string, Partial<typeof pr>, string]>)(
  "keeps the card unknown when the pull request is %s",
  async (_name, patch, reason) => {
    readOpen(patch);
    const { cards, id, reconciler } = await recorded();
    now += MERGE_VISIBILITY_MS + 1;
    await reconciler.reconcileCard(id);
    expect(cards.get(id)).toMatchObject({
      state: "unknown",
      outcome: { reason: expect.stringContaining(reason) },
    });
    expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
  },
);

it.each([
  ["GraphQL null", "graphql", { json: { data: { repository: null } } }],
  [
    "GraphQL errors with data",
    "graphql",
    { json: { ...fixture.graphql, errors: [{ message: "a field was unavailable" }] } },
  ],
  ["GraphQL unread", "graphql", { exit: 1 }],
  ["GraphQL cut", "graphql", { stdout: '{"data":{"repository":' }],
  ["GraphQL non-JSON", "graphql", { stdout: "<html>Bad Gateway</html>" }],
  ["REST missing actor", restPull, { json: { ...fixture.pull, merged_by: undefined } }],
  ["REST null actor", restPull, { json: { ...fixture.pull, merged_by: null } }],
  [
    "REST different merge SHA",
    restPull,
    { json: { ...fixture.pull, merge_commit_sha: otherHead } },
  ],
  ["REST missing parents", restCommit, { json: { ...fixture.commit, parents: undefined } }],
  ["REST null parents", restCommit, { json: { ...fixture.commit, parents: null } }],
  ["REST cut", restCommit, { stdout: '{"sha":' }],
  ["REST non-JSON", restCommit, { stdout: "an upstream proxy failed" }],
] satisfies Array<[string, string, (typeof replies)[string]]>)(
  "keeps the card unknown after %s",
  async (_name, path, reply) => {
    const { cards, id, reconciler } = await recorded();
    replies[path] = reply;
    await reconciler.reconcileCard(id);
    expect(cards.get(id)).toMatchObject({ state: "unknown" });
    expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
  },
);

it("looks up the recorded attempt at host restart without another merge command", async () => {
  const { id } = await recorded();
  await dispose?.();
  const runtime = startHost({
    storePath: database,
    stub: false,
    smoke: false,
    parentPort: { on() {} },
    env: {},
    platform: process.platform,
    pid: process.pid,
    lifecycle: { once: vi.fn(), exit: vi.fn<() => never>() },
  });
  const observer = openStore(database);
  dispose = async () => {
    try {
      await runtime.stop();
    } finally {
      observer.close();
    }
  };
  const read = () => observer.prepare("SELECT card_json FROM act_cards WHERE id = ?").get(id);
  await vi.waitFor(
    () => {
      expect(JSON.parse(String(read()?.card_json))).toMatchObject({
        state: "applied",
        outcome: { mergeSha, merge: { source: "receipt", mergedBy: account } },
      });
    },
    { timeout: 4000 },
  );
  expect(calls[0]).toBe("graphql");
  expect(calls.slice(1).sort()).toEqual([restCommit, restPull]);
  expect(
    observer.prepare("SELECT charged FROM act_intents WHERE card_id = ?").get(id),
  ).toMatchObject({ charged: 1 });
});

it("looks up unknown cards after a committed sweep and releases an applied charge on fork-run evidence", async () => {
  const { id } = await recorded();
  await dispose?.();
  replies.graphql = { exit: 1 };
  const { db, exec, host, cards } = open(true);
  await vi.waitFor(() => expect(cards.get(id)?.outcome?.reason).toBe("Pull request not read."), {
    timeout: 4000,
  });
  replies.graphql = { json: fixture.graphql };

  const { context, facts, reads, runs } = syncTemplateFixture();
  const recordedRun = runs.main[0];
  if (!recordedRun) throw new Error("Missing recorded main validation run.");
  runs.main = [{ ...recordedRun, sha: mergeSha, status: "completed" }];
  async function commitSweep(direct: boolean) {
    const runReads = direct
      ? reads.runs
      : reads.runs.map((run) => ({ ...run, retainedFrom: run.observedAt }));
    let reconcile: Promise<void> | undefined;
    const service = new SweepService({
      db,
      ctx: context,
      exec,
      factsSchema,
      fleet: context.stackRepo,
      appData: directory,
      doctor: () => ({ state: "clear", problems: [] }),
      onError: (error) => {
        throw error;
      },
      onCommitted: (covered, coveredMerge) => {
        reconcile = host.reconcileAll(covered, coveredMerge);
      },
      createSweeper: (options) =>
        new Sweeper({
          ...options,
          cacheSchema,
          emptyCache,
          areas: [],
          persist: {
            ...options.persist,
            load: async () => ({
              facts,
              reads: { ...reads, runs: runReads },
              cache: emptyCache(),
            }),
          },
        }),
    });
    try {
      expect(await service.start()).toBe(true);
      await reconcile;
    } finally {
      await service.stop();
    }
  }

  await commitSweep(false);
  expect(cards.get(id)?.state).toBe("applied");
  expect(cards.laneCharges()).toEqual([repo.toLowerCase()]);
  await commitSweep(true);
  expect(cards.laneCharges()).toEqual([]);
  expect(calls.slice(0, 2)).toEqual(["graphql", "graphql"]);
  expect(calls.slice(2).sort()).toEqual([restCommit, restPull]);
});

it.each([
  ["later main push", true, false, false, true],
  ["path-filtered push", false, true, false, true],
  ["retained later push", true, false, true, false],
  ["retained path filter", false, true, true, false],
  ["a run before the merge and no path proof", false, false, false, false],
] as const)(
  "releases a charged applied merge only on direct committed evidence (%s)",
  async (_name, later, filtered, retained, released) => {
    const { cards, id, reconciler } = await recorded();
    await reconciler.reconcileCard(id);
    expect(cards.get(id)?.state).toBe("applied");
    const { context, facts, reads, runs, fork, template } = syncTemplateFixture();
    const mergedAt = new Date(context.clock.now().getTime() - 60_000).toISOString();
    const createdAt = new Date(
      context.clock.now().getTime() + (later ? -1000 : -120_000),
    ).toISOString();
    const current = runs.main[0];
    if (!current || !fork.head) throw new Error("Missing recorded fork history.");
    runs.main = [{ ...current, sha: otherHead, createdAt }];
    fork.pastPrs = [
      {
        ...fixture.graphql.data.repository.pullRequest,
        title: "Sync Template",
        head: "template-sync/example",
        base: "main",
        url: `https://github.com/${repo}/pull/${number}`,
        mergeSha,
        mergedAt,
        createdAt: mergedAt,
      },
    ];
    if (filtered) {
      const objects = { rules: "borrow:rules", delta: "borrow:merge" };
      template.borrow = {
        [repo]: {
          forkHead: fork.head.sha,
          merge: {
            number,
            sha: mergeSha,
            reads: objects,
            files: [{ path: "docs/adr.md" }],
            rules: {
              pushIgnore: ["docs/**"],
              configRegex: "",
              never: [],
              legal: [],
              pushBorrowsConfigOnly: false,
            },
          },
        },
      };
      for (const object of Object.values(objects))
        reads.template.push({
          source: "Azure/osdu-spi",
          object,
          observedAt: context.clock.now().toISOString(),
          completeness: { kind: "complete" },
        });
    }
    const records = (values: typeof reads.template) =>
      values.map((read) => (retained ? { ...read, retainedFrom: read.observedAt } : read));
    releaseCoveredMergeLanes(
      cards,
      mergeRunCoverage(
        facts,
        {
          ...reads,
          runs: records(reads.runs),
          template: records(reads.template),
        },
        context,
      ),
    );
    expect(cards.laneCharges()).toEqual(released ? [] : [repo.toLowerCase()]);
  },
);

it("covers a later push after the applied merge has left the pull history", async () => {
  const { context, facts, reads, runs, fork } = syncTemplateFixture();
  const mergedAt = new Date(context.clock.now().getTime() - 60_000).toISOString();
  replies[restPull] = { json: { ...fixture.pull, merged_at: mergedAt } };
  const { cards, id, reconciler } = await recorded();
  await reconciler.reconcileCard(id);
  expect(cards.get(id)?.outcome?.mergedAt).toBe(mergedAt);
  const current = runs.main[0];
  if (!current) throw new Error("Missing recorded main Validation run.");
  fork.pastPrs = [];
  runs.main = [{ ...current, sha: otherHead, createdAt: context.clock.now().toISOString() }];
  releaseCoveredMergeLanes(cards, mergeRunCoverage(facts, reads, context));
  expect(cards.laneCharges()).toEqual([]);
});
