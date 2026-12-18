// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  cacheSchema,
  type Exec,
  type ExecOptions,
  emptyCache,
  factsSchema,
  type ReadRecord,
  Sweeper,
  TEMPLATE_REPO,
} from "@spi-code/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { repo, syncTemplateFixture } from "../../test/watch/sync-template-fixture.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import { SweepService } from "../sweep/service.js";
import { templateMergeBorrow } from "../sweep/template-dispatch.js";
import { openThreadHost } from "../threads/wiring.js";
import { syncTemplateSender } from "./sync-template-send.js";
import { admitTemplateWrite, type TemplateBorrow } from "./template-admission.js";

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

async function whileBlocked<T>(pending: Promise<T>): Promise<T> {
  const cancel = new AbortController();
  try {
    return await Promise.race([
      pending,
      delay(1500, undefined, { signal: cancel.signal }).then(() => {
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

function fakeGh(before?: (args: string[], opts?: ExecOptions) => Promise<void>): Exec {
  const graph = structuredClone(captured.fork);
  for (const pr of graph.data.repository.pullRequests.nodes)
    pr.headRef.target.file.object.text = graph.data.repository.marker.text;
  return {
    async runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
      expect(cmd).toBe("gh");
      await before?.(args, opts);
      const path = args[1] === "--hostname" ? args[3] : args[1];
      const replies: Record<string, unknown> = {
        user: { id: 26447046 },
        graphql: graph,
        [`repos/${TEMPLATE_REPO}/commits/main`]: captured.main,
        [`repos/${syncRepo}`]: captured.ref,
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
    async runText(cmd, args, opts) {
      expect(cmd).toBe("gh");
      await before?.(args, opts);
      if (args[0] === "auth") return { ok: true, data: signedIn, exitCode: 0 };
      if (args[0] === "workflow" || args[0] === "pr") {
        writes.push(args[0]);
        return { ok: true, data: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    },
  };
}

function open(exec = fakeGh(), cap = 1) {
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
  });
  const { cards } = host;
  const admission = {
    cards,
    lanes: () => ({ load: { cap, inflight: [] } }),
    signal: new AbortController().signal,
  };
  cards.register("sync_template", syncTemplateSender({ ...admission, exec, reconcile: () => {} }));
  dispose = async () => {
    await host.stop();
    db.close();
  };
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
  }: {
    read?: (signal: AbortSignal) => Promise<void>;
    borrow?: TemplateBorrow;
    result?: "applied" | "not applied";
    bindingTimeoutMs?: number;
  } = {}) => {
    cards.register("merge_pr", async (card, writer) => {
      const intent = await admitTemplateWrite(
        bindingTimeoutMs === undefined ? admission : { ...admission, bindingTimeoutMs },
        writer,
        async (signal) => {
          await read?.(signal);
          return {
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
              accountId: "26447046",
            },
            borrow,
          };
        },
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
  return { cards, db, exec, host, merge, sync: () => offer("sync_template", syncRepo) };
}

it.each(["sync", "merge"] as const)(
  "shares the last lane when %s takes admission first",
  async (first) => {
    const host = open();
    const merge = host.merge();
    const sync = host.sync();
    const [admitted, refused] = await Promise.all(
      first === "sync" ? [sync.approve(), merge.approve()] : [merge.approve(), sync.approve()],
    );
    expect(writes).toEqual([first === "sync" ? "workflow" : "pr"]);
    expect(admitted.state).toBe(first === "sync" ? "unknown" : "executing");
    expect(refused).toMatchObject({
      state: "binding failed",
      outcome: { reason: "lane full (1 of 1)" },
    });
    expect(host.cards.laneCharges()).toEqual([admitted.target.repo.toLowerCase()]);
  },
);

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
    await whileBlocked(host.sync().approve());
    expect(signal.aborted).toBe(true);
    expect(await stuck).toMatchObject({
      state: "binding failed",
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

async function sweep(
  { db, exec, host }: ReturnType<typeof open>,
  variant: "other SHA" | "unread" | "retained" | "running" | "completed",
) {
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
    onCommitted: host.reconcileAll,
    createSweeper: (options) =>
      new Sweeper({
        ...options,
        cacheSchema,
        emptyCache,
        areas: [],
        persist: {
          ...options.persist,
          load: async () => ({ facts, reads: { ...reads, runs: forkReads }, cache: emptyCache() }),
        },
      }),
  });
  try {
    expect(await service.start()).toBe(true);
  } finally {
    await service.stop();
  }
}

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
    expect(restarted.cards.get(merge.cardId)).toMatchObject({ state: "unknown" });
    expect(restarted.cards.laneCharges()).toEqual([repo.toLowerCase()]);
    await sweep(restarted, status);
    expect(restarted.cards.laneCharges()).toEqual([repo.toLowerCase()]);

    restarted.cards.close(merge.cardId, { state: "applied", outcome: { mergeSha } });
    expect(restarted.cards.laneCharges()).toEqual([repo.toLowerCase()]);
    expect(restarted.cards.releaseLane(merge.cardId, headSha)).toBe(false);
    for (const variant of ["other SHA", "unread", "retained"] as const) {
      await sweep(restarted, variant);
      expect(restarted.cards.laneCharges()).toEqual([repo.toLowerCase()]);
    }
    await sweep(restarted, status);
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
