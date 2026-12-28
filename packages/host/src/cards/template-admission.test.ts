// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { type ExecOptions, type ReadRecord, TEMPLATE_REPO } from "@spi-code/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commitSweep } from "../../test/committed-sweep.js";
import { sendCredential, sendToken, withSendCredential } from "../../test/send-credential.js";
import { repo, syncTemplateFixture } from "../../test/watch/sync-template-fixture.js";
import type { SendExec } from "../exec/send-credential.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import * as dispatch from "../sweep/template-dispatch.js";
import { mergeRunCoverage, templateMergeBorrow } from "../sweep/template-dispatch.js";
import { openThreadHost } from "../threads/wiring.js";
import { MergePrReconciler } from "./merge-pr-reconcile.js";
import { syncTemplateSender } from "./sync-template-send.js";
import {
  type AdmissionLanes,
  admitTemplateWrite,
  type TemplateBorrow,
} from "./template-admission.js";

const captured = JSON.parse(
  readFileSync(new URL("./fixtures/sync-template-reads.json", import.meta.url), "utf8"),
);
const signedIn = readFileSync(
  new URL("../setup/fixtures/gh-status-ok.txt", import.meta.url),
  "utf8",
);
const syncRepo = "Azure/osdu-spi-search";
const headSha = "a".repeat(40);
const mergeSha = "b".repeat(40);
const accountId = 26447046;
const runId = 50184710980;
const runUrl = `https://github.com/${syncRepo}/actions/runs/${runId}`;
const writes: string[] = [];
let directory: string;
let dispose: (() => Promise<void>) | undefined;

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing captured evidence");
  return value;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function whileBlocked<T>(pending: Promise<T>, timeout = 1500): Promise<T> {
  const cancel = new AbortController();
  try {
    return await Promise.race([
      pending,
      delay(timeout, undefined, { signal: cancel.signal }).then(() => {
        throw new Error("Admission did not finish while the other operation was blocked");
      }),
    ]);
  } finally {
    cancel.abort();
  }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "spi-admission-"));
  writes.length = 0;
});

afterEach(async () => {
  await dispose?.();
  dispose = undefined;
  await rm(directory, { recursive: true, force: true });
});

function fakeGh(
  before?: (args: string[], opts?: ExecOptions) => Promise<void>,
  dispatched = "",
): SendExec {
  const graph = structuredClone(captured.fork);
  for (const pr of graph.data.repository.pullRequests.nodes)
    pr.headRef.target.file.object.text = graph.data.repository.marker.text;
  return withSendCredential({
    async runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
      expect(cmd).toBe("gh");
      await before?.(args, opts);
      const path = args[1] === "--hostname" ? args[3] : args[1];
      const replies: Record<string, unknown> = {
        user: { id: accountId },
        graphql: graph,
        [`repos/${TEMPLATE_REPO}/commits/main`]: captured.main,
        [`repos/${syncRepo}`]: captured.ref,
        [`repos/${syncRepo}/actions/runs/${runId}`]: {
          id: runId,
          path: ".github/workflows/sync-template.yml",
          event: "workflow_dispatch",
          status: "completed",
          conclusion: "success",
          created_at: "2026-12-17T23:36:51Z",
          html_url: runUrl,
          run_attempt: 1,
          actor: { id: accountId },
          repository: { full_name: syncRepo },
        },
        [`repos/${syncRepo}/actions/variables?per_page=100&page=1`]: captured.vars,
        [`repos/${TEMPLATE_REPO}/compare/${graph.data.repository.marker.text.trim()}...${captured.main.sha}`]:
          captured.compare,
        ...Object.fromEntries(
          ["queued", "in_progress", "waiting", "requested", "pending"].map((status) => [
            `repos/${syncRepo}/actions/workflows/sync-template.yml/runs?status=${status}&per_page=100&page=1`,
            captured.active,
          ]),
        ),
      };
      if (!path || !Object.hasOwn(replies, path))
        throw new Error(`Unexpected read: ${args.join(" ")}`);
      return { ok: true, data: replies[path] as T };
    },
    async runText(cmd: string, args: string[], opts?: ExecOptions) {
      expect(cmd).toBe("gh");
      await before?.(args, opts);
      if (args[1] === "token") return { ok: true, data: `${sendToken}\n`, exitCode: 0 };
      if (args[0] === "auth") return { ok: true, data: signedIn, exitCode: 0 };
      if (args[0] === "workflow" || args[0] === "pr") {
        writes.push(args[0]);
        return { ok: true, data: args[0] === "workflow" ? dispatched : "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    },
  });
}

function openHost(options: Partial<Parameters<typeof openThreadHost>[0]> = {}) {
  const database = join(directory, "store.sqlite");
  const db = openStore(database);
  const unavailable = () => {
    throw new Error("This test only uses the card host.");
  };
  const host = openThreadHost({
    db,
    storePath: database,
    scopes: new ScopeRegistry(syncTemplateFixture().context.fleet.services),
    savedSweep: () => undefined,
    git: unavailable,
    runtime: unavailable,
    workspaces: unavailable,
    env: {},
    ...options,
  });
  dispose = async () => {
    await host.stop();
    db.close();
  };
  return { db, host };
}

function open(
  exec = fakeGh(),
  cap = 1,
  laneSource: () => AdmissionLanes = () => ({ load: { cap, inflight: [] } }),
  controller = new AbortController(),
) {
  const { db, host } = openHost();
  const { cards } = host;
  const admission = {
    cards,
    lanes: laneSource,
    signal: controller.signal,
  };
  cards.register("sync_template", syncTemplateSender({ ...admission, exec, reconcile: () => {} }));
  const offer = (tool: string, target: string) => {
    const threadId = host.engine.create({ scope: "service:search" });
    const result = cards.raise({
      threadId,
      tool,
      target: { repo: target, label: target },
      tier: "change",
      args: null,
      bindings: [
        { name: "templateMain", value: captured.main.sha },
        { name: "templateTarget", value: captured.main.sha },
        { name: "workflowRef", value: "main" },
        { name: "laneRoom", value: "checked on approval" },
      ],
    });
    if (!result.raised) throw new Error("Expected a fresh card");
    const { id: cardId } = result.card;
    return {
      cardId,
      threadId,
      decline: () => host.decideCard({ threadId, cardId, decision: "decline" }),
      async approve() {
        const decision = await host.decideCard({ threadId, cardId, decision: "approve" });
        if (!decision.decided) throw new Error(decision.reason);
        return decision.card;
      },
    };
  };
  const merge = ({
    read,
    borrow = "unread",
    result,
    bindingTimeoutMs,
    wakeBorrow,
  }: {
    read?: (signal: AbortSignal) => Promise<void>;
    borrow?: TemplateBorrow;
    result?: "applied" | "not applied";
    bindingTimeoutMs?: number;
    wakeBorrow?: () => TemplateBorrow;
  } = {}) => {
    cards.register("merge_pr", async (card, writer) => {
      const intent = await admitTemplateWrite(
        bindingTimeoutMs === undefined ? admission : { ...admission, bindingTimeoutMs },
        card,
        writer,
        async (signal) => {
          await read?.(signal);
          return {
            kind: "holds",
            intent: {
              argv: [
                "pr",
                "merge",
                "267",
                "-R",
                card.target.repo,
                "--merge",
                "--match-head-commit",
                headSha,
              ],
              bindings: card.bindings,
              accountId: String(accountId),
            },
            borrow,
            credential: sendCredential,
          };
        },
        wakeBorrow,
      );
      if (!intent) return;
      writer.executing();
      await exec.runText("gh", intent.argv);
      if (result === "applied") writer.close({ state: result, outcome: { mergeSha } });
      if (result === "not applied")
        writer.close({ state: result, outcome: { reason: "merge refused" } });
    });
    return offer("merge_pr", repo);
  };
  const wake = async () => {
    await host.reconcileAll(() => false);
  };
  return {
    cards,
    db,
    exec,
    host,
    merge,
    wake,
    offer,
    sync: () => offer("sync_template", syncRepo),
  };
}

it.each(["sync", "merge"] as const)(
  "shares the last lane when %s takes admission first",
  async (first) => {
    const host = open();
    const merge = host.merge();
    const sync = host.sync();
    const [admitted, waiting] = await Promise.all(
      first === "sync" ? [sync.approve(), merge.approve()] : [merge.approve(), sync.approve()],
    );
    expect(writes).toEqual([first === "sync" ? "workflow" : "pr"]);
    expect(admitted.state).toBe(first === "sync" ? "unknown" : "executing");
    expect(waiting).toMatchObject({
      state: "waiting",
      outcome: { reason: "lane full (1 of 1)" },
    });
    expect(host.cards.laneCharges()).toEqual([admitted.target.repo.toLowerCase()]);
  },
);

it("subtracts charged forks from the room shown on the rollout board", async () => {
  const { cards, host, sync } = open();
  const pending = sync();
  await pending.approve();
  expect(cards.laneCharges()).toEqual([syncRepo.toLowerCase()]);
  const load = vi.spyOn(dispatch, "admissionLanes").mockReturnValue({
    load: { cap: 2, inflight: [] },
  });
  try {
    expect(host.rollouts(pending.threadId).boards[0]?.laneRoom).toEqual({ available: 1, cap: 2 });
    load.mockReturnValue({
      load: {
        cap: 2,
        inflight: [{ repo: syncRepo, service: "search", what: "Sync Template running" }],
      },
    });
    expect(host.rollouts(pending.threadId).boards[0]?.laneRoom).toEqual({ available: 1, cap: 2 });
  } finally {
    load.mockRestore();
  }
});

it("subtracts a rollout phase's sends from the room on the board, each fork once", () => {
  const { db, host } = openHost({ exec: fakeGh(), env: { SPI_CODE_ROLLOUT_PHASES: "1" } });
  const { sha } = captured.main;
  const threadId = host.engine.create({ scope: "template", rollout: sha });
  const draft = {
    kind: "deliver" as const,
    commit: { sha, label: sha.slice(0, 7), at: "2026-12-17T23:36:51Z" },
    targets: [
      { repo: syncRepo, service: "search" },
      { repo, service: "partition" },
    ],
  };
  const { id: phaseId } = host.phases.raise(threadId, draft);
  host.phases.decide({ threadId, phaseId, confirmation: "" }, draft, "You");
  using _load = vi.spyOn(dispatch, "admissionLanes").mockReturnValue({
    load: { cap: 5, inflight: [{ repo: syncRepo, service: "search", what: "Sync Template" }] },
  });
  const room = () => host.rollouts(threadId).boards[0]?.laneRoom;
  expect(room()).toEqual({ available: 4, cap: 5 });
  for (const { repo, service } of draft.targets)
    host.phases.recordIntent(phaseId, service, {
      tool: "sync_template",
      templateMain: sha,
      argv: ["workflow", "run", "sync-template.yml", "-R", repo, "--ref", "main"],
      accountId: String(accountId),
      intentAt: Date.now(),
      bindings: [{ name: "repo", value: repo }],
    });
  expect(room()).toEqual({ available: 3, cap: 5 });
  db.exec("UPDATE phase_targets SET state = 'sent', intent_json = '{}'");
  using error = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(room()).toBe("not read");
  expect(error).toHaveBeenCalledWith(
    "Could not count the rollout board's lanes.",
    expect.anything(),
  );
});

it("admits a merge while the sync send is stalled", async () => {
  const sent = deferred<void>();
  const unblock = deferred<void>();
  const host = open(
    fakeGh(async (args) => {
      if (args[0] === "workflow") {
        sent.resolve();
        await unblock.promise;
      }
    }),
    2,
  );
  const sync = host.sync().approve();
  try {
    await whileBlocked(sent.promise);
    const merge = await whileBlocked(host.merge({ result: "applied" }).approve());
    expect(merge.state).toBe("applied");
    expect(writes).toEqual(["pr"]);
  } finally {
    unblock.resolve();
    await sync;
  }
});

it("times out a stalled binding and ignores its late result", async () => {
  const started = deferred<AbortSignal>();
  const unblock = deferred<void>();
  const host = open();
  const merge = host.merge({
    bindingTimeoutMs: 30,
    read: async (signal) => {
      started.resolve(signal);
      await unblock.promise;
    },
  });
  const stuck = merge.approve();
  try {
    const signal = await whileBlocked(started.promise);
    const sync = await whileBlocked(host.sync().approve());
    expect(sync.state).toBe("waiting");
    expect(writes).toEqual([]);
    await host.wake();
    expect(host.cards.get(sync.id)?.state).toBe("unknown");
    expect(signal.aborted).toBe(true);
    expect(await stuck).toMatchObject({
      state: "waiting",
      outcome: { reason: "binding reads timed out" },
    });
    expect(host.cards.laneCharges()).toEqual([syncRepo.toLowerCase()]);
  } finally {
    unblock.resolve();
    await stuck;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(host.cards.listIntents().map(({ card }) => card.tool)).toEqual(["sync_template"]);
  expect(host.cards.laneCharges()).toEqual([syncRepo.toLowerCase()]);
  expect(writes).toEqual(["workflow"]);
});

it.each([
  ["docs/adr.md", "no run", false],
  [".github/CODEOWNERS", "no borrow", false],
  ["build/Dockerfile", "borrows", true],
  [null, "unread", true],
] as const)("charges the binding according to T7 for %s", async (path, expected, charged) => {
  const { facts, fork, pr, template, reads, context } = syncTemplateFixture();
  const baseSha = required(fork.head).sha;
  const proof = { repo, baseSha, headSha: pr.headSha, number: pr.number };
  const observedAt = context.clock.now().toISOString();
  const delta = "pr-delta";
  const workflow = "workflow-at-base";
  const read = (object: string): ReadRecord => ({
    source: TEMPLATE_REPO,
    object,
    observedAt,
    completeness: { kind: "complete" },
  });
  reads.template.push(read(delta), read(workflow));
  template.proofs = {
    [`${repo}#${pr.number}`]: {
      ...proof,
      mergeBaseSha: baseSha,
      ...(path ? { delta: [{ path, status: "modified" }] } : {}),
      reads: {
        pull: "pr",
        delta: [delta],
        rules: "rules",
        reviews: "reviews",
        checks: [],
        owner: [],
      },
    },
  };
  template.borrow = {
    [repo]: {
      forkHead: baseSha,
      main: {
        read: workflow,
        rules: {
          pushIgnore: ["docs/**"],
          configRegex: "^(\\.github/|devops/|docs/|\\.)|\\.md$",
          never: [".mvn/", ".spi/"],
          legal: ["LICENSE", "NOTICE", "NOTICE-OSDU-SPI"],
          pushBorrowsConfigOnly: false,
        },
      },
    },
  };
  const source = { facts, reads, context };
  const borrow = templateMergeBorrow(source, proof);
  expect(borrow).toBe(expected);
  expect(templateMergeBorrow(source, { ...proof, baseSha: mergeSha })).toBe("unread");
  expect(templateMergeBorrow(source, { ...proof, headSha: mergeSha })).toBe("unread");
  expect(templateMergeBorrow(source, { ...proof, number: proof.number + 1 })).toBe("unread");
  expect(
    templateMergeBorrow(
      {
        ...source,
        reads: { ...reads, template: [...reads.template, { ...read(workflow), inferred: true }] },
      },
      proof,
    ),
  ).toBe("unread");
  const host = open();
  expect((await host.merge({ borrow, result: "applied" }).approve()).state).toBe("applied");
  expect(host.cards.laneCharges()).toEqual(charged ? [repo.toLowerCase()] : []);
});

type SweepVariant = "other SHA" | "unread" | "retained" | "running" | "completed";

function sweepEvidence(variant: SweepVariant) {
  const { context, facts, reads, runs } = syncTemplateFixture();
  runs.main = [
    {
      ...required(runs.main[0]),
      sha: variant === "other SHA" ? headSha : mergeSha,
      status: variant === "running" ? "in_progress" : "completed",
    },
  ];
  const record = required(reads.runs[0]);
  const forkReads =
    variant === "unread"
      ? [{ ...record, failure: "not read" }]
      : variant === "retained"
        ? [{ ...record, retainedFrom: record.observedAt }]
        : reads.runs;
  return { context, facts, reads: { ...reads, runs: forkReads } };
}

const sweep = ({ db, exec, host }: ReturnType<typeof open>, variant: SweepVariant) =>
  commitSweep({ db, exec, host, appData: directory }, sweepEvidence(variant));

it.each(["running", "completed"] as const)(
  "covers only the exact merge SHA positively read as %s",
  async (status) => {
    const original = open();
    const merge = original.merge();
    await merge.approve();
    expect(original.cards.laneCharges()).toEqual([repo.toLowerCase()]);
    expect(original.cards.listIntents()).toMatchObject([{ charged: true, closedAs: null }]);
    await dispose?.();

    const restarted = open();
    const reconcile = (variant: SweepVariant) => {
      const { context, facts, reads } = sweepEvidence(variant);
      return restarted.host.reconcileAll(() => false, mergeRunCoverage(facts, reads, context));
    };
    expect(restarted.cards.get(merge.cardId)).toMatchObject({ state: "unknown" });
    expect(restarted.cards.laneCharges()).toEqual([repo.toLowerCase()]);
    await reconcile(status);
    expect(restarted.cards.laneCharges()).toEqual([repo.toLowerCase()]);

    restarted.cards.close(merge.cardId, { state: "applied", outcome: { mergeSha } });
    expect(restarted.cards.laneCharges()).toEqual([repo.toLowerCase()]);
    expect(restarted.cards.releaseLane(merge.cardId, headSha)).toBe(false);
    for (const variant of ["other SHA", "unread", "retained"] as const) {
      await reconcile(variant);
      expect(restarted.cards.laneCharges()).toEqual([repo.toLowerCase()]);
    }
    await reconcile(status);
    expect(restarted.cards.laneCharges()).toEqual([]);
    expect(restarted.cards.get(merge.cardId)).toMatchObject({
      state: "applied",
      outcome: { mergeSha },
    });
    expect(writes).toEqual(["pr"]);
  },
);

it("releases a conclusive refusal independently of a sweep", async () => {
  const host = open();
  const card = await host.merge({ result: "not applied" }).approve();
  expect(card.state).toBe("not applied");
  expect(host.cards.laneCharges()).toEqual([]);
});

it("releases a covered lane before waking and rereading a waiting dispatch", async () => {
  let reads = 0;
  const bindingRead = deferred<void>();
  const finishBinding = deferred<void>();
  const env = open(
    fakeGh(async (args) => {
      if (args[0] === "auth" && ++reads === 2) {
        bindingRead.resolve();
        await finishBinding.promise;
      }
    }),
  );
  await env.merge({ result: "applied" }).approve();
  const sync = env.sync();
  expect(await sync.approve()).toMatchObject({ state: "waiting" });
  expect(reads).toBe(1);
  const { context, facts, reads: coverage } = sweepEvidence("other SHA");
  await env.host.reconcileAll(() => false, mergeRunCoverage(facts, coverage, context));
  expect(reads).toBe(1);
  expect(writes).toEqual(["pr"]);

  const released = deferred<void>();
  const reconciling = deferred<void>();
  const original = MergePrReconciler.prototype.reconcileAll;
  const reconcile = vi
    .spyOn(MergePrReconciler.prototype, "reconcileAll")
    .mockImplementation(async function (this: MergePrReconciler) {
      reconciling.resolve();
      await released.promise;
      await original.call(this);
    });
  const wake = vi.spyOn(env.cards, "wakeWaiting");
  const pending = sweep(env, "completed");
  try {
    await whileBlocked(reconciling.promise, 60_000);
    expect(env.db.isTransaction).toBe(false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(wake).not.toHaveBeenCalled();
    expect(reads).toBe(1);
    released.resolve();
    await whileBlocked(bindingRead.promise, 10_000);
    expect(env.db.isTransaction).toBe(false);
    const contender = new DatabaseSync(join(directory, "store.sqlite"), { timeout: 0 });
    try {
      contender.exec("BEGIN IMMEDIATE");
      contender.exec("ROLLBACK");
    } finally {
      contender.close();
    }
  } finally {
    finishBinding.resolve();
    released.resolve();
    await pending;
    reconcile.mockRestore();
    wake.mockRestore();
  }
  expect(reads).toBe(2);
  expect(env.cards.get(sync.cardId)?.state).toBe("unknown");
  expect(env.cards.laneCharges()).toEqual([syncRepo.toLowerCase()]);
  expect(writes).toEqual(["pr", "workflow"]);
}, 90_000);

it("leaves unread lane load waiting without starting binding reads on wake", async () => {
  let reads = 0;
  let load: AdmissionLanes = {};
  const env = open(
    fakeGh(async (args) => {
      if (args[0] === "auth") reads++;
    }),
    1,
    () => load,
  );
  const sync = env.sync();
  expect(await sync.approve()).toMatchObject({
    state: "waiting",
    outcome: { reason: "lanes not read since never" },
  });
  await env.wake();
  expect(reads).toBe(1);
  expect(writes).toEqual([]);
  load = { load: { cap: 1, inflight: [] } };
  await env.wake();
  expect(reads).toBe(2);
  expect(writes).toEqual(["workflow"]);
});

it.each(["unread", "moved"] as const)(
  "rereads the template binding on wake when main is %s",
  async (variant) => {
    let free = false;
    let read: "hold" | typeof variant = "hold";
    const original = fakeGh();
    const env = open(
      {
        ...original,
        async runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
          if (args.includes(`repos/${TEMPLATE_REPO}/commits/main`)) {
            if (read === "unread") throw new Error("read interrupted");
            if (read === "moved") return { ok: true, data: { sha: headSha } as T };
          }
          return original.runJSON<T>(cmd, args, opts);
        },
      },
      1,
      () => ({ load: { cap: free ? 1 : 0, inflight: [] } }),
    );
    const sync = env.sync();
    expect(await sync.approve()).toMatchObject({ state: "waiting" });
    free = true;
    read = variant;
    await env.wake();
    expect(env.cards.get(sync.cardId)).toMatchObject({
      state: variant === "unread" ? "waiting" : "binding failed",
      outcome: { reason: expect.stringContaining(variant === "unread" ? "not read" : "moved") },
    });
    expect(writes).toEqual([]);
    expect(env.cards.listIntents()).toEqual([]);
    read = "hold";
    await env.wake();
    expect(writes).toEqual(variant === "unread" ? ["workflow"] : []);
  },
);

it("ignores a binding read that returns after shutdown interrupts the wake", async () => {
  let cap = 0;
  const controller = new AbortController();
  const blocked = deferred<void>();
  const resume = deferred<void>();
  let reads = 0;
  const env = open(fakeGh(), cap, () => ({ load: { cap, inflight: [] } }), controller);
  const merge = env.merge({
    read: async () => {
      if (++reads < 2) return;
      blocked.resolve();
      await resume.promise;
    },
  });
  expect(await merge.approve()).toMatchObject({ state: "waiting" });
  cap = 1;
  const wake = env.wake();
  try {
    await whileBlocked(blocked.promise);
    controller.abort();
    await whileBlocked(wake);
    expect(env.cards.get(merge.cardId)).toMatchObject({ state: "waiting" });
    expect(env.cards.listIntents()).toEqual([]);
  } finally {
    resume.resolve();
    await wake;
  }
  expect(writes).toEqual([]);
});

it.each(["no borrow", "no run", "no cap"] as const)(
  "wakes a write with %s without needing lane room",
  async (variant) => {
    let cap: number | null = 0;
    const borrow = variant === "no cap" ? "unread" : variant;
    let read = false;
    const env = open(fakeGh(), 1, () => ({ load: { cap, inflight: [] } }));
    env.cards.register("merge_pr", async (card, writer) => {
      const intent = await admitTemplateWrite(
        {
          cards: env.cards,
          lanes: () => ({ load: { cap, inflight: [] } }),
          signal: new AbortController().signal,
        },
        card,
        writer,
        async () =>
          read
            ? {
                kind: "holds",
                borrow,
                credential: sendCredential,
                intent: { argv: ["pr"], accountId: "123", bindings: card.bindings },
              }
            : { kind: "unread", reason: "Proof not read." },
        () => borrow,
      );
      if (!intent) return;
      writer.executing();
      writer.close({ state: "applied", outcome: { mergeSha } });
    });
    const merge = env.offer("merge_pr", repo);
    expect(await merge.approve()).toMatchObject({ state: "waiting" });
    read = true;
    if (variant === "no cap") cap = null;
    await env.wake();
    expect(env.cards.get(merge.cardId)?.state).toBe("applied");
    expect(env.cards.laneCharges()).toEqual(variant === "no cap" ? [repo.toLowerCase()] : []);
  },
);

it("wakes in approval order through the cap, before a new approval", async () => {
  let cap = 0;
  const env = open(fakeGh(), 1, () => ({ load: { cap, inflight: [] } }));
  const raisedFirst = env.offer("merge_pr", "Azure/osdu-spi-a");
  const approvedFirst = env.merge({ result: "applied" });
  const newApproval = env.offer("merge_pr", "Azure/osdu-spi-b");
  expect(await approvedFirst.approve()).toMatchObject({ state: "waiting" });
  expect(await raisedFirst.approve()).toMatchObject({ state: "waiting" });
  cap = 1;
  expect(await newApproval.approve()).toMatchObject({ state: "waiting" });
  expect(writes).toEqual([]);
  await env.wake();
  expect(env.cards.listIntents().map(({ card }) => card.id)).toEqual([approvedFirst.cardId]);
  expect(env.cards.get(raisedFirst.cardId)?.state).toBe("waiting");
  expect(env.cards.get(newApproval.cardId)?.state).toBe("waiting");
  expect(env.cards.releaseLane(approvedFirst.cardId, mergeSha)).toBe(true);
  await env.wake();
  expect(env.cards.listIntents().map(({ card }) => card.id)).toEqual([
    approvedFirst.cardId,
    raisedFirst.cardId,
  ]);
  expect(writes).toEqual(["pr", "pr"]);
});

it("keeps the waiting approval and its timestamp across a restart", async () => {
  const initial = open(fakeGh(), 0);
  const sync = initial.sync();
  const waiting = await sync.approve();
  expect(waiting).toMatchObject({ state: "waiting", approvedAt: expect.any(Number) });
  await dispose?.();
  const reopened = open();
  expect(reopened.cards.get(sync.cardId)).toEqual(waiting);
  expect(reopened.host.engine.read(sync.threadId).cards).toEqual([waiting]);
  expect(reopened.cards.listIntents()).toEqual([]);
  await reopened.wake();
  expect(writes).toEqual(["workflow"]);
});

it.each([
  ["SPI_CODE_SYNC_TEMPLATE", "sync_template", ["workflow"]],
  ["SPI_CODE_ROLLOUT", "merge_pr", []],
] as const)(
  "starts with %s=0 without an executor for its %s cards",
  async (name, tool, resumed) => {
    const initial = open(fakeGh(), 0);
    const waiting = tool === "merge_pr" ? initial.merge() : initial.sync();
    expect((await waiting.approve()).state).toBe("waiting");
    const pending = initial.offer(tool, "Azure/osdu-spi-legal");
    await dispose?.();
    using _load = vi.spyOn(dispatch, "admissionLanes").mockReturnValue({
      load: { cap: 5, inflight: [] },
    });
    const states = ({ cards }: ReturnType<typeof openThreadHost>) =>
      [waiting, pending].map(({ cardId }) => cards.get(cardId)?.state);
    const { signal } = new AbortController();

    const off = openHost({ exec: fakeGh(), env: { [name]: "0" } }).host;
    const { threadId, cardId } = pending;
    expect(await off.decideCard({ threadId, cardId, decision: "approve" })).toMatchObject({
      decided: false,
      reason: "This card's executor is unavailable.",
    });
    await off.cards.wakeWaiting(signal);
    expect(states(off)).toEqual(["waiting", "pending"]);
    expect(writes).toEqual([]);
    await dispose?.();

    const on = openHost({ exec: fakeGh() }).host;
    await on.cards.wakeWaiting(signal);
    expect(on.cards.get(cardId)?.state).toBe("pending");
    expect(writes).toEqual(resumed);
  },
);

it("reads the result of a Sync Template sent before a start with delivery off", async () => {
  const sync = open(fakeGh(undefined, runUrl)).sync();
  expect((await sync.approve()).state).toBe("executing");
  await dispose?.();
  const { cards } = openHost({ exec: fakeGh(), env: { SPI_CODE_SYNC_TEMPLATE: "0" } }).host;
  await vi.waitFor(() =>
    expect(cards.get(sync.cardId)).toMatchObject({ state: "applied", outcome: { runUrl } }),
  );
  expect(writes).toEqual(["workflow"]);
});

it.each([
  ["decline", "holds"],
  ["delete", "holds"],
  ["decline", "unread"],
  ["delete", "unread"],
] as const)(
  "prevents a send after %s during re-read when the binding result is %s",
  async (decision, result) => {
    const blocked = deferred<void>();
    const resume = deferred<void>();
    let cap = 0;
    let reading = false;
    const env = open(fakeGh(), 1, () => ({ load: { cap, inflight: [] } }));
    const merge = env.merge({
      read: async () => {
        if (!reading) return;
        blocked.resolve();
        await resume.promise;
        if (result === "unread") throw new Error("Binding not read.");
      },
    });
    const waiting = await merge.approve();
    expect(waiting.state).toBe("waiting");
    expect(() => env.offer("sync_template", repo.toUpperCase())).toThrow("Expected a fresh card");
    cap = 1;
    reading = true;
    const wake = env.wake();
    try {
      await whileBlocked(blocked.promise);
      if (decision === "decline") {
        expect(await merge.decline()).toMatchObject({ decided: true, card: { state: "declined" } });
      } else {
        env.db.exec("BEGIN");
        env.cards.deleteThread(merge.threadId);
        env.db.exec("COMMIT");
      }
    } finally {
      resume.resolve();
      await wake;
    }
    expect(env.cards.get(merge.cardId)?.state).toBe(
      decision === "delete" ? "invalidated" : "declined",
    );
    expect(env.cards.liveCard(repo)).toBeUndefined();
    reading = false;
    await env.wake();
    expect(env.cards.listIntents()).toEqual([]);
    expect(writes).toEqual([]);
  },
);

it("expires a two-hour wait even when the lane is never read again", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const env = open(fakeGh(), 0);
    const sync = env.sync();
    const approved = await sync.approve();
    expect(approved).toMatchObject({ state: "waiting", approvedAt: Date.now() });
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000 - 1);
    expect(env.cards.get(sync.cardId)?.state).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    expect(env.cards.get(sync.cardId)).toMatchObject({
      state: "invalidated",
      outcome: { reason: "Expired after waiting 2 hours." },
    });
    await env.wake();
    expect(env.cards.listIntents()).toEqual([]);
    expect(writes).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("ends a wait that expires during a successful re-read before committing an intent", async () => {
  const clock = vi.spyOn(Date, "now");
  let cap = 0;
  let reading = false;
  try {
    const env = open(fakeGh(), 1, () => ({ load: { cap, inflight: [] } }));
    const merge = env.merge({
      read: async () => {
        if (reading) clock.mockReturnValue(approvedAt + 2 * 60 * 60 * 1000);
      },
    });
    const approved = await merge.approve();
    const approvedAt = required(approved.approvedAt);
    expect(approved.state).toBe("waiting");
    cap = 1;
    reading = true;
    await env.wake();
    expect(env.cards.get(merge.cardId)).toMatchObject({
      state: "invalidated",
      outcome: { reason: "Expired after waiting 2 hours." },
    });
    expect(env.cards.listIntents()).toEqual([]);
    expect(writes).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it("journals an interrupted approval before closing the thread engine", async () => {
  const env = open();
  const entered = deferred<void>();
  const interrupt = deferred<void>();
  env.cards.register("probe", async (_card, writes) => {
    entered.resolve();
    await interrupt.promise;
    writes.wait("Binding reads interrupted.");
  });
  const card = env.offer("probe", repo);
  const pending = card.approve();
  await entered.promise;
  const closing = env.host.stop();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    interrupt.resolve();
  }
  try {
    expect(await pending).toMatchObject({ state: "waiting" });
    expect(env.host.engine.read(card.threadId).cards).toMatchObject([{ state: "waiting" }]);
  } finally {
    await closing;
  }
});

it.each(["full", "unread"] as const)(
  "checks %s lane load when a wake's fresh binding borrows despite the saved proof",
  async (variant) => {
    let ready = false;
    let reads = 0;
    const env = open(fakeGh(), 1, () =>
      variant === "full" ? { load: { cap: 0, inflight: [] } } : {},
    );
    const merge = env.merge({
      borrow: "borrows",
      wakeBorrow: () => "no borrow",
      read: async () => {
        reads++;
        if (!ready) throw new Error("Binding not read.");
      },
    });
    expect((await merge.approve()).state).toBe("waiting");
    ready = true;
    await env.wake();
    expect(reads).toBe(2);
    expect(env.cards.get(merge.cardId)?.state).toBe("waiting");
    expect(env.cards.listIntents()).toEqual([]);
    expect(writes).toEqual([]);
  },
);

it("refuses another approval on a waiting card", async () => {
  let reads = 0;
  const env = open(
    fakeGh(async ([command]) => {
      if (command === "auth") reads++;
    }),
    0,
  );
  const sync = env.sync();
  const waiting = await sync.approve();
  expect(waiting.state).toBe("waiting");
  const { threadId, cardId } = sync;
  expect(await env.host.decideCard({ threadId, cardId, decision: "approve" })).toMatchObject({
    decided: false,
  });
  expect(reads).toBe(1);
  expect(env.cards.get(cardId)).toEqual(waiting);
  expect(writes).toEqual([]);
});

it("persists an approval interrupted during its first binding read", async () => {
  const controller = new AbortController();
  const blocked = deferred<void>();
  const resume = deferred<void>();
  const env = open(
    fakeGh(async ([command]) => {
      if (command !== "auth") return;
      blocked.resolve();
      await resume.promise;
    }),
    1,
    undefined,
    controller,
  );
  const sync = env.sync();
  const pending = sync.approve();
  try {
    await whileBlocked(blocked.promise);
    controller.abort();
    expect(await pending).toMatchObject({
      state: "waiting",
      outcome: { reason: "Binding reads interrupted." },
    });
    expect(env.cards.listIntents()).toEqual([]);
    expect(writes).toEqual([]);
  } finally {
    resume.resolve();
    await pending;
  }
  await dispose?.();
  const reopened = open();
  expect(reopened.cards.get(sync.cardId)?.state).toBe("waiting");
  await reopened.wake();
  expect(writes).toEqual(["workflow"]);
});

it.each(["no borrow", "no run"] as const)(
  "admits a fresh approval proved %s while another card waits",
  async (borrow) => {
    const env = open(fakeGh(), 0);
    const sync = env.sync();
    expect((await sync.approve()).state).toBe("waiting");
    const merge = env.merge({ borrow, result: "applied" });
    expect((await merge.approve()).state).toBe("applied");
    expect(writes).toEqual(["pr"]);
    expect(env.cards.laneCharges()).toEqual([]);
    expect(env.cards.get(sync.cardId)?.state).toBe("waiting");
  },
);

it("retries a failed expiry write and leaves no timer for an unreadable row", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const report = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const env = open(fakeGh(), 0);
    const sync = env.sync();
    const merge = env.merge();
    expect((await sync.approve()).state).toBe("waiting");
    expect((await merge.approve()).state).toBe("waiting");
    env.db.prepare("UPDATE act_cards SET card_json = '{}' WHERE id = ?").run(merge.cardId);
    const exec = env.db.exec.bind(env.db);
    const transaction = vi.spyOn(env.db, "exec").mockImplementationOnce((sql) => {
      expect(sql).toBe("BEGIN IMMEDIATE");
      throw new Error("Database is busy.");
    });
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(report).toHaveBeenCalledOnce();
    expect(env.cards.get(sync.cardId)?.state).toBe("waiting");
    transaction.mockImplementation(exec);
    await vi.advanceTimersByTimeAsync(1000);
    expect(env.cards.get(sync.cardId)).toMatchObject({
      state: "invalidated",
      outcome: { reason: "Expired after waiting 2 hours." },
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(writes).toEqual([]);
  } finally {
    report.mockRestore();
    vi.useRealTimers();
  }
});
