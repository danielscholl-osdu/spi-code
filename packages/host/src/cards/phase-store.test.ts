// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  type Message,
  type PhaseButton,
  PhaseDecisionSchema,
  PhaseHoldSchema,
  PhaseOperatorSchema,
  PROTOCOL_VERSION,
  type RolloutPhaseView,
} from "@spi-code/contracts";
import {
  createContext,
  type ExecOptions,
  emptyFacts,
  forkBorrow,
  type PrFact,
  type ReadRecord,
  type RolloutFork,
  type RolloutModel,
  TEMPLATE_REPO,
} from "@spi-code/core";
import { ThreadEngine } from "@spi-code/threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendCredential, sendToken, withSendCredential } from "../../test/send-credential.js";
import type { SendExec } from "../exec/send-credential.js";
import { attachHostPort } from "../process/port.js";
import { ScopeRegistry } from "../scopes/registry.js";
import { openStore } from "../store/open.js";
import { rolloutNotice } from "../threads/rollout-notice.js";
import { rolloutThread } from "../threads/rollout-thread.js";
import { ThreadRoutes } from "../threads/routes.js";
import { openThreadHost } from "../threads/wiring.js";
import { phaseSilence } from "./phase-alerts.js";
import { currentPhasePlan, type PhaseEvidence } from "./phase-evidence.js";
import { reconcilePhases } from "./phase-reconcile.js";
import { PhaseRunner } from "./phase-runner.js";
import {
  type PhaseDraft,
  type PhaseLine,
  PhaseRefused,
  PhaseStore,
  phaseBlocksSettlement,
} from "./phase-store.js";
import { CardStore } from "./store.js";
import { syncTemplateSender } from "./sync-template-send.js";

const wiredRead = vi.hoisted(() => ({ value: undefined as unknown, reads: 0 }));
vi.mock("./phase-evidence.js", async (original) => {
  const actual = await original<typeof import("./phase-evidence.js")>();
  return {
    ...actual,
    phaseEvidence: (saved: Parameters<typeof actual.phaseEvidence>[0]) => {
      wiredRead.reads++;
      return (
        (wiredRead.value as ReturnType<typeof actual.phaseEvidence>) ?? actual.phaseEvidence(saved)
      );
    },
  };
});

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
function delivery(repo: string) {
  return {
    tool: "sync_template" as const,
    templateMain: "c".repeat(40),
    intentAt: Date.parse(commit.at),
    accountId: "123",
    argv: ["workflow", "run", "sync-template.yml", "-R", repo, "--ref", "main"],
    bindings: [{ name: "repo", value: repo }],
  };
}
const intent = delivery(targets[0].repo);
function mergeIntent(
  { repo, number, headSha }: { repo: string; number: number; headSha: string },
  intentAt = intent.intentAt,
) {
  return {
    ...intent,
    intentAt,
    tool: "merge_pr" as const,
    mergePr: { repo, number, headSha, baseSha: "0".repeat(40) },
    argv: ["pr", "merge", String(number), "-R", repo, "--merge", "--match-head-commit", headSha],
  };
}
function syncDraft(threadId: string, { repo, service }: { repo: string; service: string }) {
  return {
    threadId,
    tier: "change" as const,
    target: { repo, label: service },
    tool: "sync_template",
    args: {},
    bindings: [
      { name: "templateMain", value: commit.sha },
      { name: "templateTarget", value: commit.sha },
      { name: "workflowRef", value: "main" },
    ],
  };
}
const firstFork = { repo: "Azure/first", service: "first" };
const extraFork = { repo: "Azure/extra", service: "extra" };
const baseline = "0".repeat(40);
const clock = Date.parse(commit.at);
const stamp = (ms: number) => new Date(ms).toISOString();
const cell = { text: "", tone: "idle" } as const;
function fork(
  target: { repo: string; service: string },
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
  past: [
    {
      number: 31,
      title: "Sync Template",
      url: "https://github.com/Azure/first/pull/31",
      head: "template-sync/rollout",
      base: "main",
      createdAt: commit.at,
      mergedAt: commit.at,
      mergeSha: baseline,
      templateCommit: commit.sha,
    },
  ],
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
function evidence(
  forks: RolloutFork[],
  started: number,
  observed: number,
  target = commit,
): NonNullable<PhaseEvidence> & { model: RolloutModel } {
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
  const templateRead: ReadRecord = {
    object: TEMPLATE_REPO,
    source: "github",
    completeness: { kind: "complete" },
    observedAt: stamp(observed),
  };
  return {
    model,
    now: new Date(Math.max(observed, clock + 10 * 60_000)),
    targetRead: true,
    environment: "free",
    schedule: { crons: undefined },
    merges: () => ({ forksNotRead: [], pullRequests: [] }),
    source: {
      context: createContext(),
      reads: {
        github: [templateRead, ...reads],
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
              [templateRead, ...reads].map(({ object: repo }) => [
                repo,
                {
                  repo,
                  url: `https://github.com/${repo}`,
                  ...(repo === TEMPLATE_REPO
                    ? { head: { sha: target.sha, at: target.at } }
                    : { syncCrons: [] }),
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
const readsNothing = withSendCredential({
  runText: async () => ({ ok: false as const, error: "not read", code: null }),
  runJSON: async () => ({ ok: false as const, error: "not read", code: null }),
});
const signal = new AbortController().signal;
let dir: string;
let close: (() => Promise<void>) | undefined;
let now: number;
let lines: PhaseLine[] = [];
const notices = () =>
  lines.flatMap((line) => {
    const notice = rolloutNotice(line);
    return notice ? [`${notice.title} | ${notice.body}`] : [];
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "spi-phase-"));
  now = Date.now();
  lines = [];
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
    blocksSettlement: (id) =>
      phases?.blocksSettlement(id) ?? phaseBlocksSettlement(db, id, enabled),
  });
  close = async () => {
    await engine.shutdown();
    db.close();
  };
  phases = new PhaseStore(
    db,
    engine,
    enabled,
    undefined,
    () => now,
    (line) => lines.push(line),
  );
  return {
    db,
    engine,
    phases,
    cards: new CardStore(db, engine, undefined, undefined, undefined, enabled),
  };
}

const unavailable = () => {
  throw new Error("Not used by this host.");
};
const hostOptions = (db: ReturnType<typeof openStore>, storePath: string) => ({
  db,
  storePath,
  scopes: new ScopeRegistry([]),
  savedSweep: () => undefined,
  env: { SPI_CODE_ROLLOUT_PHASES: "1" },
  git: unavailable,
  runtime: unavailable,
  workspaces: unavailable,
  exec: { runText: unavailable, runJSON: unavailable },
});

function thread(engine: Awaited<ReturnType<typeof open>>["engine"], sha = commit.sha) {
  return engine.create({ scope: "template", rollout: sha });
}

function ready(
  phases: PhaseStore,
  threadId: string,
  draft: PhaseDraft = { kind: "deliver", commit, targets: [...targets] },
) {
  const card = phases.raise(threadId, draft);
  const confirmation = card.kind === "merge" ? card.confirmation : "";
  phases.decide({ threadId, phaseId: card.id, confirmation }, draft, "You");
  return { card, draft, input: { threadId, phaseId: card.id, confirmation: "" as const } };
}

function storedPhase(phases: PhaseStore, id: string) {
  const phase = phases.read(id);
  if (!phase) throw new Error("Expected a stored phase.");
  return phase;
}

it("keeps the approved scope and pending ledger across restart", async () => {
  let host = await open();
  const id = thread(host.engine);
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
});

it("reopens an eight-day-old rollout thread with its phase still paused", async () => {
  const { engine, phases } = await open();
  const { card, input } = ready(phases, thread(engine));
  phases.operate("pause", input, "You");
  await close?.();
  close = undefined;

  const storePath = join(dir, "host.sqlite");
  const db = openStore(storePath);
  close = async () => db.close();
  const date = vi.spyOn(Date, "now").mockReturnValue(now + 8 * 86400_000);
  try {
    const host = openThreadHost(hostOptions(db, storePath));
    close = async () => {
      await host.stop();
      db.close();
    };
    expect(host.phases.read(card.id)).toMatchObject({
      state: "paused",
      ledger: { search: { state: "pending" }, storage: { state: "pending" } },
    });
    expect(host.engine.read(input.threadId).status).not.toBe("Settled");
  } finally {
    date.mockRestore();
  }
});

it("refuses a sent delivery receipt without the end of the dispatch", async () => {
  const { phases, engine } = await open();
  const { card } = ready(phases, thread(engine));
  phases.recordIntent(card.id, "search", intent);
  expect(() =>
    phases.recordResult(card.id, "search", { state: "sent", receipt: { exitCode: 0 } }),
  ).toThrow(/result/);
  expect(phases.attempt(card.id, "search")?.state).toBe("sending");
  phases.recordResult(card.id, "search", {
    state: "sent",
    receipt: { exitCode: 0, sendEndedAt: intent.intentAt + 1 },
  });
  expect(phases.attempt(card.id, "search")?.state).toBe("sent");
});

function deliverRead(at = clock): NonNullable<PhaseEvidence> & { model: RolloutModel } {
  const found = evidence(
    [structuredClone(firstGreen), fork(targets[0]), fork(targets[1])],
    at,
    at + 1,
  );
  return {
    ...found,
    model: { ...found.model, head: { sha: commit.sha } },
    source: { ...found.source, context: createContext({ clock: { now: () => found.now } }) },
  };
}

function deliverGh(
  writes: string[],
  main: () => string = () => commit.sha,
  onDispatch?: (repo: string) => void,
  repos: readonly string[] = targets.map(({ repo }) => repo),
): SendExec {
  const signedIn = readFileSync(
    new URL("../setup/fixtures/gh-status-ok.txt", import.meta.url),
    "utf8",
  );
  return withSendCredential({
    async runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
      expect(cmd).toBe("gh");
      expect(opts?.credential).toBe(args.includes("user") ? sendCredential : undefined);
      const path = args[1] === "--hostname" ? args[3] : args[1];
      let data: unknown;
      if (path === `repos/${TEMPLATE_REPO}/commits/main`) data = { sha: main() };
      else if (path === "user") data = { id: 123 };
      else if (path === "graphql")
        data = {
          data: {
            repository: {
              marker: { text: baseline },
              pullRequests: { totalCount: 0, nodes: [] },
            },
          },
        };
      else if (path?.includes("/compare/")) data = { status: "ahead" };
      else if (path?.includes("/actions/variables")) data = { total_count: 0, variables: [] };
      else if (path?.includes("/actions/workflows/")) data = { total_count: 0, workflow_runs: [] };
      else if (repos.some((repo) => path === `repos/${repo}`)) data = { default_branch: "main" };
      else if (repos.some((repo) => path === `repos/${repo}/actions/runs/99`))
        return { ok: false, code: 404, error: "Run not read by this fixture." };
      else throw new Error(`Unexpected fixture request: ${path}`);
      return { ok: true, data: data as T };
    },
    async runText(cmd: string, args: string[], opts?: ExecOptions) {
      expect(cmd).toBe("gh");
      expect(opts?.credential).toBe(args[0] === "workflow" ? sendCredential : undefined);
      if (args[1] === "token") return { ok: true, data: `${sendToken}\n`, exitCode: 0 };
      if (args[0] === "auth") return { ok: true, data: signedIn, exitCode: 0 };
      const repo = args[4];
      expect(args).toEqual(["workflow", "run", "sync-template.yml", "-R", repo, "--ref", "main"]);
      if (!repo) throw new Error("Missing repo in fixture dispatch");
      writes.push(repo);
      onDispatch?.(repo);
      return { ok: true, exitCode: 0, data: `https://github.com/${repo}/actions/runs/99\n` };
    },
  });
}

it("sends only after that read has reconciled the phase", async () => {
  const { phases, cards, engine } = await open();
  ready(phases, thread(engine));
  const writes: string[] = [];
  vi.spyOn(phases, "retireTargets").mockImplementationOnce(() => {
    throw new Error("The committed read could not reconcile.");
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const runner = new PhaseRunner(phases, cards, deliverGh(writes), signal, () => {});
    await runner.afterRead(deliverRead);
    expect(log).toHaveBeenCalledOnce();
    expect(writes).toEqual([]);
    await runner.afterRead(deliverRead);
    expect(writes).toEqual(targets.map(({ repo }) => repo));
  } finally {
    log.mockRestore();
  }
});

it.each([78, 179, 280])(
  "paces Deliver through in-batch reads and restart: seed %i",
  async (seed) => {
    now = clock;
    let host = await open();
    const scope = [
      "partition",
      "entitlements",
      "legal",
      "schema",
      "file",
      "storage",
      "indexer",
      "search",
    ].map((service) => ({ service, repo: `Azure/osdu-spi-${service}` }));
    const id = thread(host.engine);
    const { card } = ready(host.phases, id, {
      kind: "deliver",
      commit,
      targets: scope,
    });
    const writes: string[] = [];
    let latest: ReturnType<typeof evidence>;
    let word = seed;
    let commits = 0;
    const exec = deliverGh(
      writes,
      () => commit.sha,
      (repo) => {
        const target = scope.find((entry) => entry.repo === repo);
        if (!target) throw new Error("Dispatch is outside the approved fleet.");
        expect(host.phases.attempt(card.id, target.service)?.state).toBe("sending");
        word = (Math.imul(word, 1664525) + 1013904223) >>> 0;
        if (writes.length > 1 && (commits === 0 || word % 3 !== 0)) {
          const found = latest;
          const observed = new Date(+found.now + 1);
          latest = {
            ...found,
            now: observed,
            source: {
              ...found.source,
              facts: structuredClone(found.source.facts),
              context: createContext({ clock: { now: () => observed } }),
            },
          };
          commits++;
        }
      },
      scope.map(({ repo }) => repo),
    );
    for (const [step, passed, sent] of [
      [0, 0, 1],
      [1, 1, 6],
      [2, 6, 7],
      [3, 7, 8],
    ] as const) {
      const at = clock + (step + 1) * 60_000;
      now = at;
      if (step === 2) host = await open();
      const runner = new PhaseRunner(host.phases, host.cards, exec, signal, () => {});
      const found = evidence(
        [...scope, extraFork].map((target, i) =>
          fork(target, i < passed ? { pr: openPr(target.repo, i + 30, newer.sha) } : {}),
        ),
        at,
        at + 1,
      );
      found.now.setTime(at + 1);
      found.source = {
        ...found.source,
        context: createContext({ clock: { now: () => found.now } }),
      };
      found.model = {
        ...found.model,
        head: { sha: commit.sha },
        lanes: { ...found.model.lanes, cap: 5 },
        phaseEvidence: {
          history: [newer.sha, commit.sha, baseline],
          ahead: {},
          laneLoad: { cap: 5, inflight: [] },
        },
        ordering: [{ service: "search", after: ["storage", "indexer"] }],
      };
      latest = found;
      await runner.afterRead(() => latest);
      expect(writes).toEqual(scope.slice(0, sent).map(({ repo }) => repo));
    }
    expect(commits).toBeGreaterThan(0);
    expect(new Set(writes).size).toBe(scope.length);
    const notes = host.engine.eventsSince(id, 0).filter((entry) => entry.type === "thread.note");
    expect(notes).toContainEqual(
      expect.objectContaining({ text: "5 pull requests opened and passed their checks." }),
    );
  },
);

it.each(["pause", "end", "hold", "new target", "last lane"] as const)(
  "replans after the committed dispatch: %s",
  async (interruption) => {
    const { phases, cards, engine } = await open();
    const { card, input } = ready(phases, thread(engine));
    const found = deliverRead();
    if (interruption === "last lane")
      found.model = {
        ...found.model,
        lanes: { ...found.model.lanes, cap: 1 },
      };
    const writes: string[] = [];
    const exec = deliverGh(writes, undefined, (repo) => {
      const target = card.targets.find((entry) => entry.repo === repo);
      expect(target && phases.attempt(card.id, target.service)).toMatchObject({
        state: "sending",
        intent: { templateMain: commit.sha },
      });
      if (interruption === "pause" || interruption === "end")
        phases.operate(interruption, input, "You");
      else if (interruption === "new target")
        found.model.target = { ...found.model.target, ...newer };
      else if (interruption === "hold") {
        const hold = { ...stop, ...targets[1] };
        phases.operate("hold", { ...input, stopId: hold.id }, "You", [hold]);
      }
    });
    const runner = new PhaseRunner(phases, cards, exec, signal, () => {});
    await runner.afterRead(() => found);
    expect(writes).toEqual([targets[0].repo]);
    expect(phases.attempt(card.id, targets[0].service)).toMatchObject({
      state: "sent",
      intent: { receipt: { sendEndedAt: +found.now } },
    });
    if (interruption === "new target") {
      await runner.afterRead(() => found);
      expect(writes).toEqual([targets[0].repo]);
      expect(phases.queued(card.id)).toEqual([targets[1]]);
      expect(engine.eventsSince(card.threadId, 0)).toContainEqual(
        expect.objectContaining({
          type: "thread.note",
          kind: "stop",
          text: "bbbbbbb is on osdu-spi main. Paused: nothing more is sent.",
        }),
      );
    }
  },
);

it("waits for core to judge a moved main, then binds that main and the unchanged rollout commit", async () => {
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const found = deliverRead();
  const writes: string[] = [];
  const exec = deliverGh(writes, () => newer.sha);
  const runner = new PhaseRunner(phases, cards, exec, signal, () => {});
  await runner.afterRead(() => found);
  expect(writes).toEqual([]);
  expect(phases.queued(card.id)).toEqual(targets);
  found.model.head = { sha: newer.sha };
  await runner.afterRead(() => found);
  expect(writes).toEqual(targets.map(({ repo }) => repo));
  expect(phases.attempt(card.id, targets[0].service)?.intent).toMatchObject({
    templateMain: newer.sha,
    bindings: expect.arrayContaining([{ name: "templateTarget", value: commit.sha }]),
  });
});

it.each(["pause", "end", "hold", "newer commit", "moved main", "scheduled sync"] as const)(
  "does not dispatch when %s arrives during the binding read",
  async (cut) => {
    const { phases, cards, engine } = await open();
    const { card, input } = ready(phases, thread(engine));
    let found = deliverRead();
    let main = commit.sha;
    const writes: string[] = [];
    const exec = deliverGh(writes, () => main);
    let cutAtRead = false;
    const forge: SendExec = {
      ...exec,
      async runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
        if (!cutAtRead && args.at(-1)?.startsWith("repos/Azure/search/actions/variables")) {
          cutAtRead = true;
          if (cut === "pause" || cut === "end") phases.operate(cut, input, "You");
          else if (cut === "hold") {
            phases.updateStops(card.id, [stop]);
            phases.operate("hold", { ...input, stopId: stop.id }, "You", [stop], undefined, [
              { target: targets[0], retire: { code: "held", forks: ["search"] } },
            ]);
          } else if (cut === "scheduled sync") {
            found = evidence(
              [firstGreen, fork(targets[0], { sync: "active" }), fork(targets[1])],
              clock + 2,
              clock + 3,
            );
            found.model.head = { sha: main };
          } else {
            main = newer.sha;
            if (cut === "newer commit") {
              const next = deliverRead();
              next.model.head = { sha: newer.sha };
              next.model.target = { ...next.model.target, ...newer };
              found = next;
            }
          }
        }
        return exec.runJSON<T>(cmd, args, opts);
      },
    };
    const runner = new PhaseRunner(phases, cards, forge, signal, () => {});
    await runner.afterRead(() => found);
    expect(cutAtRead).toBe(true);
    expect(writes).toEqual([]);
    expect(phases.attempt(card.id, "search")?.intent).toBeNull();
  },
);

it("keeps a sent lane charged even when the minute read alone sees green checks", async () => {
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const [search, storage] = targets;
  const at = clock + 1_000;
  const modelForks = [
    firstGreen,
    fork(search, { pr: openPr(search.repo, 40, newer.sha) }),
    fork(storage),
  ];
  const scoped = {
    ...evidence(modelForks, clock, clock + 1),
    schedule: {
      crons: undefined,
      currentReadAt: stamp(at),
      read: {
        at: stamp(at),
        templateMain: commit.sha,
        forks: {
          [search.repo]: {
            repo: search.repo,
            slot: null,
            readAt: stamp(at),
            scheduledRun: "not read" as const,
            checksEnded: true,
          },
        },
      },
    },
  };
  const pullRequests = scoped.source.facts.github.data?.lists?.[search.repo]?.pullRequests;
  if (!pullRequests) throw new Error("Missing pull request fixture.");
  pullRequests.read = { ...pullRequests.read, observedAt: stamp(at) };
  phases.recordIntent(card.id, search.service, intent);
  phases.recordResult(card.id, search.service, {
    state: "sent",
    receipt: { exitCode: 0, sendEndedAt: clock + 2 },
  });
  const runner = new PhaseRunner(phases, cards, readsNothing, signal, () => {});
  await runner.afterRead(() => scoped);
  expect(phases.attempt(card.id, search.service)?.state).toBe("sent");
  expect(runner.charges(scoped)).toEqual([search.repo.toLowerCase()]);
  const full = evidence(modelForks, at + 1, at + 2);
  await runner.afterRead(() => full);
  expect(phases.attempt(card.id, search.service)?.state).toBe("applied");
  expect(runner.charges(full)).toEqual([]);
});

it("records a refused fork binding and continues with another fork the plan allows", async () => {
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const writes: string[] = [];
  const exec = deliverGh(writes);
  const fixture: SendExec = {
    ...exec,
    async runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
      if (args.at(-1)?.startsWith("repos/Azure/search/actions/variables"))
        return {
          ok: true,
          data: { total_count: 1, variables: [{ name: "SYNC_MODE", value: "mirror" }] } as T,
        };
      return exec.runJSON<T>(cmd, args, opts);
    },
  };
  await new PhaseRunner(phases, cards, fixture, signal, () => {}).afterRead(deliverRead);
  expect(writes).toEqual([targets[1].repo]);
  expect(phases.attempt(card.id, "search")).toMatchObject({
    state: "failed",
    intent: null,
    outcome: { reason: "SYNC_MODE changed to mirror" },
  });
});

it("fails a fork whose dispatch never started, and does not send it again", async () => {
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const writes: string[] = [];
  const exec = deliverGh(writes);
  const search = vi.fn();
  const fixture: SendExec = {
    ...exec,
    async runText(cmd, args, opts) {
      if (args[4] !== "Azure/search") return exec.runText(cmd, args, opts);
      search();
      return { ok: false, error: "Command aborted.", code: null, notStarted: true };
    },
  };
  const runner = new PhaseRunner(phases, cards, fixture, signal, () => {});
  await runner.afterRead(deliverRead);
  await runner.afterRead(deliverRead);
  expect(phases.attempt(card.id, "search")).toMatchObject({
    state: "failed",
    outcome: { reason: "stopped before sending" },
  });
  expect(phases.attempt(card.id, "search")?.intent?.receipt).toBeUndefined();
  expect(search).toHaveBeenCalledOnce();
  expect(writes).toEqual([targets[1].repo]);
});

it("gives up the token read with the other send checks when their time is up", async () => {
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const writes: string[] = [];
  const expired = new AbortController();
  using _limit = vi.spyOn(AbortSignal, "timeout").mockReturnValue(expired.signal);
  const fixture: SendExec = {
    ...deliverGh(writes),
    sendCredential: (_host, given) =>
      new Promise((resolve) => {
        given?.addEventListener("abort", () =>
          resolve({ ok: false, error: "Command aborted.", code: null }),
        );
        expired.abort();
      }),
  };
  await new PhaseRunner(phases, cards, fixture, signal, () => {}).afterRead(deliverRead);
  expect(writes).toEqual([]);
  expect(phases.attempt(card.id, "search")).toMatchObject({ state: "pending", intent: null });
});

it("records no intent for a fork while the token is not read", async () => {
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const writes: string[] = [];
  const fixture: SendExec = {
    ...deliverGh(writes),
    sendCredential: async () => ({ ok: false, error: "gh gave no token.", code: null }),
  };
  await new PhaseRunner(phases, cards, fixture, signal, () => {}).afterRead(deliverRead);
  expect(writes).toEqual([]);
  expect(phases.attempt(card.id, "search")).toMatchObject({ state: "pending", intent: null });
  expect(phases.bindingFact(card.id, "Azure/search:binding:live")).toBe("GitHub token not read.");
});

it("tells send checks unread for 10 minutes once across a restart, and again only after they were read", async () => {
  let host = await open();
  const { card } = ready(host.phases, thread(host.engine));
  let tokenRead = false;
  const attempt = () => {
    const gh = deliverGh([]);
    const fixture: SendExec = {
      ...gh,
      ...(tokenRead
        ? {}
        : { sendCredential: async () => ({ ok: false, error: "No token.", code: null }) }),
    };
    return new PhaseRunner(host.phases, host.cards, fixture, signal, () => {}).afterRead(() =>
      deliverRead(now),
    );
  };
  let silence = phaseSilence(host.phases);
  const beat = async (minutes: number) => {
    for (let i = 0; i < minutes; i++) {
      now += 60_000;
      await attempt();
      silence();
    }
  };
  await beat(9);
  expect(notices()).toEqual([]);
  await beat(3);
  expect(notices()).toEqual([
    `Rollout ${commit.label} | search's send checks have not been read for 10 minutes. GitHub token not read. It is not sent until they are.`,
  ]);
  host = await open();
  silence = phaseSilence(host.phases);
  await beat(15);
  expect(notices()).toHaveLength(1);
  tokenRead = true;
  await beat(1);
  expect(host.phases.bindingFact(card.id, "Azure/search:binding:live")).toBeUndefined();
  expect(notices()).toHaveLength(1);
});

it("waits for the next read when a binding request is unread", async () => {
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const writes: string[] = [];
  const exec = deliverGh(writes);
  let unread = true;
  const fixture: SendExec = {
    ...exec,
    async runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
      if (unread && args.at(-1)?.startsWith("repos/Azure/search/actions/workflows/")) {
        unread = false;
        return { ok: false, code: 502, error: "Bad Gateway" };
      }
      return exec.runJSON<T>(cmd, args, opts);
    },
  };
  const runner = new PhaseRunner(phases, cards, fixture, signal, () => {});
  await runner.afterRead(deliverRead);
  expect(writes).toEqual([]);
  expect(phases.attempt(card.id, "search")).toMatchObject({
    state: "pending",
    intent: null,
    outcome: null,
  });
  await runner.afterRead(deliverRead);
  expect(writes).toEqual(targets.map(({ repo }) => repo));
});

it("stops a binding that stays unread and starts the same clock again on Keep waiting", async () => {
  const { phases, cards, engine } = await open();
  const { card, input } = ready(phases, thread(engine));
  const start = now;
  const writes: string[] = [];
  const exec = deliverGh(writes);
  const runner = new PhaseRunner(
    phases,
    cards,
    {
      ...exec,
      async runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
        const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
        if (path.includes("status=success")) return { ok: true, data: { total: 0, runs: [] } as T };
        if (path.startsWith("repos/Azure/search/actions/workflows/"))
          return { ok: false, code: 502, error: "Bad Gateway" };
        return exec.runJSON<T>(cmd, args, opts);
      },
    },
    signal,
    () => {},
  );
  const read = async () => {
    const snapshot = { ...deliverRead(), now: new Date(now) };
    await runner.afterRead(() => snapshot);
    return runner.view(snapshot, storedPhase(phases, card.id));
  };
  expect((await read()).plan.stops).toEqual([]);
  for (let minute = 1; minute <= 60; minute++) {
    now = start + minute * 60_000;
    phases.markSeen();
  }
  const { plan, limits } = await read();
  expect(plan.stops, JSON.stringify({ writes, limits })).toMatchObject([
    { code: "step-limit", step: "binding", service: "search" },
  ]);
  const limit = limits.find(({ step }) => step === "binding");
  if (!limit) throw new Error("Missing binding limit");
  phases.operate(
    "keep-waiting",
    { ...input, stopId: limit.id },
    "Operator",
    plan.stops,
    undefined,
    [],
    limit,
  );
  expect(engine.eventsSince(card.threadId, 0)).toContainEqual(
    expect.objectContaining({
      type: "thread.note",
      text: expect.stringMatching(/^Keeping the wait for search/),
    }),
  );
  expect((await read()).limits).toContainEqual(
    expect.objectContaining({
      step: "binding",
      deadline: stamp(now + 60 * 60_000),
    }),
  );
  expect(writes).toEqual([]);
});

it("holds an already waiting single-fork card while delivery is paused", async () => {
  const { phases, cards, engine } = await open();
  const { card, input } = ready(phases, thread(engine));
  const writes: string[] = [];
  const exec = deliverGh(writes, undefined, undefined, [extraFork.repo]);
  const found = deliverRead();
  found.model.forks.push(fork(extraFork));
  const runner = new PhaseRunner(phases, cards, exec, signal, () => {});
  let cap = 0;
  cards.register(
    "sync_template",
    syncTemplateSender({
      cards,
      signal,
      exec,
      reconcile: () => {},
      lanes: () => ({ load: { cap, inflight: [] } }),
      hold: (single) => runner.holdSingle(single, found),
    }),
  );
  const legacy = cards.raise(syncDraft(card.threadId, extraFork));
  if (!legacy.raised) throw new Error("Missing fixture card.");
  await cards.decide({ threadId: card.threadId, cardId: legacy.card.id, decision: "approve" });
  const pending = cards.get(legacy.card.id);
  if (pending?.state !== "waiting") throw new Error("Expected a waiting card.");
  phases.operate("pause", input, "You");
  cap = 2;
  await runner.afterRead(() => found);
  expect(cards.get(pending.id)).toMatchObject({
    state: "waiting",
    outcome: { reason: expect.stringMatching(/paused/) },
  });
  expect(writes).toEqual([]);
  phases.operate("end", input, "You");
  await runner.afterRead(() => found);
  expect(writes).toEqual([extraFork.repo]);
});

async function firstSingle(
  result: "accepted" | "refused" | "unknown" = "accepted",
  beforeReceipt?: () => Promise<void>,
  approve: boolean | "rollout" = true,
) {
  let host = await open();
  const writes: string[] = [];
  const [search, storage] = targets;
  const snapshot = (first = fork(firstFork), at = now, searchFork = fork(search)) => {
    const read = evidence([first, searchFork, fork(storage), fork(extraFork)], at, at + 1);
    read.model.head = { sha: commit.sha };
    read.model.lanes.cap = 1;
    if (read.model.phaseEvidence) read.model.phaseEvidence.laneLoad.cap = 1;
    return {
      ...read,
      source: { ...read.source, context: createContext({ clock: { now: () => read.now } }) },
    };
  };
  let found = snapshot();
  let capacity = 0;
  const fixture = deliverGh(writes, undefined, undefined, [
    firstFork.repo,
    search.repo,
    storage.repo,
  ]);
  const exec: SendExec = {
    ...fixture,
    async runText(cmd, args, opts) {
      const response = await fixture.runText(cmd, args, opts);
      if (args[0] !== "workflow" || args[4] !== firstFork.repo) return response;
      await beforeReceipt?.();
      if (result === "refused")
        return {
          ok: true,
          exitCode: 1,
          data: "",
          stderr: "could not create workflow dispatch event: HTTP 422 (refused)",
        };
      return result === "unknown" ? { ok: true, exitCode: 0, data: "" } : response;
    },
  };
  function make() {
    const runner = new PhaseRunner(host.phases, host.cards, exec, signal, () => {});
    host.cards.register(
      "sync_template",
      syncTemplateSender({
        cards: host.cards,
        exec,
        signal,
        reconcile: () => {},
        lanes: () => ({ load: { cap: capacity, inflight: [] } }),
        hold: (card) => runner.holdSingle(card, found),
        phaseCharges: () => runner.charges(found),
      }),
    );
    return runner;
  }
  let runner = make();
  const singleThread = host.engine.create({ scope: "template", rollout: commit.sha });
  const raised = host.cards.raise(syncDraft(singleThread, firstFork));
  if (!raised.raised) throw new Error("Missing first-fork card.");
  const single = { threadId: singleThread, cardId: raised.card.id };
  if (approve === true) {
    await host.cards.decide({ ...single, decision: "approve" });
    expect(host.cards.get(single.cardId)?.state).toBe("waiting");
  } else if (approve === "rollout") await host.cards.decide({ ...single, decision: "decline" });
  const draft = {
    kind: "deliver" as const,
    commit,
    targets: approve === "rollout" ? [...targets] : [firstFork, ...targets],
    ...(approve === "rollout"
      ? { leftOut: [{ ...firstFork, reason: "Rollout bbbbbbb holds this fork." }] }
      : {}),
  };
  const card = host.phases.raise(thread(host.engine), draft);
  expect(card.targets).toEqual(targets);
  const input = { threadId: card.threadId, phaseId: card.id, confirmation: "" as const };
  host.phases.decide(input, draft, "You");
  const read = async (value = found) => {
    found = value;
    await runner.afterRead(() => found);
  };
  return {
    get host() {
      return host;
    },
    get runner() {
      return runner;
    },
    async restart() {
      host.cards.stopWaiting();
      host = await open();
      runner = make();
    },
    card,
    input,
    single,
    snapshot,
    read,
    writes,
    allow: (cap = 1) => {
      capacity = cap;
    },
    state: () => host.phases.read(card.id)?.state,
    singleState: () => host.cards.get(single.cardId)?.state,
    receipt: () => host.cards.listIntents().find(({ card }) => card.id === single.cardId)?.intent,
    applied() {
      const runUrl = `https://github.com/${firstFork.repo}/actions/runs/99`;
      host.cards.close(single.cardId, { state: "applied", outcome: { runUrl } });
      host.cards.releaseLane(single.cardId, runUrl);
    },
  };
}

it.each([
  [false, "a Sync Template card is open in another thread"],
  ["rollout", "rollout bbbbbbb holds it"],
] as const)(
  "names the first fork and what holds it when a delivery ends with nothing sent: %s",
  async (holder, words) => {
    const ctx = await firstSingle("accepted", undefined, holder);
    ctx.allow();
    await ctx.read();
    expect(ctx.state()).toBe("finished");
    expect(ctx.writes).toEqual([]);
    expect(
      ctx.host.engine
        .eventsSince(ctx.card.threadId, 0)
        .flatMap((event) => (event.type === "thread.note" ? [event.text] : [])),
    ).toContain(
      `Delivery ended. Nothing was sent. ${firstFork.service} goes first and ${words}. No pull requests open on ${commit.sha.slice(0, 7)}.`,
    );
  },
);

it("keeps delivery open until the single first fork is through, then sends only named forks at cap", async () => {
  let dispatch!: () => void;
  let receipt!: () => void;
  const started = new Promise<void>((resolve) => {
    dispatch = resolve;
  });
  const released = new Promise<void>((resolve) => {
    receipt = resolve;
  });
  const ctx = await firstSingle("accepted", () => {
    dispatch();
    return released;
  });
  await ctx.read();
  expect(ctx.state()).toBe("active");
  expect(ctx.writes).toEqual([]);
  ctx.allow();
  const waking = ctx.read();
  try {
    await started;
    expect(ctx.singleState()).toBe("executing");
    await ctx.read();
    expect(ctx.state()).toBe("active");
    expect(ctx.writes).toEqual([firstFork.repo]);
  } finally {
    receipt();
    await waking;
  }
  const sent = ctx.receipt()?.receipt;
  if (sent?.sendEndedAt === undefined) throw new Error("Missing the send receipt.");
  const firstPr = openPr(firstFork.repo, 99, baseline);
  const green = fork(firstFork, { pr: firstPr });
  await ctx.read(ctx.snapshot(green, sent.sendEndedAt));
  expect(ctx.singleState()).toBe("executing");
  expect(ctx.writes).toEqual([firstFork.repo]);
  ctx.applied();
  await ctx.read(ctx.snapshot(green, sent.sendEndedAt));
  expect(ctx.state()).toBe("active");
  expect(ctx.writes).toEqual([firstFork.repo]);
  const pending = {
    ...firstPr,
    checks: firstPr.checks.map((check) => ({ ...check, status: "IN_PROGRESS" as const })),
  };
  await ctx.read(ctx.snapshot(fork(firstFork, { pr: pending }), sent.sendEndedAt + 1));
  expect(ctx.writes).toEqual([firstFork.repo]);
  await ctx.read(ctx.snapshot(green, sent.sendEndedAt + 2));
  expect(ctx.writes).toEqual([firstFork.repo, targets[0].repo]);
  const searchSend = ctx.host.phases.attempt(ctx.card.id, targets[0].service)?.intent?.receipt;
  if (searchSend?.sendEndedAt === undefined) throw new Error("Missing the phase send receipt.");
  await ctx.read(
    ctx.snapshot(
      green,
      searchSend.sendEndedAt + 1,
      fork(targets[0], {
        pr: openPr(targets[0].repo, 100, baseline),
      }),
    ),
  );
  expect(ctx.writes).toEqual([firstFork.repo, ...targets.map(({ repo }) => repo)]);
  expect(ctx.host.phases.read(ctx.card.id)?.targets).toEqual(targets);
});

function wiredFirstSingle() {
  const db = openStore(join(dir, "wired.sqlite"));
  const [search, storage] = targets;
  const deploys = (f: RolloutFork): RolloutFork => ({
    ...f,
    borrow: { pr: true, merge: false, run: false, proved: { pr: true, merge: true, run: true } },
  });
  const setRead = (first: RolloutFork, at = now) => {
    const read = evidence([first, fork(search), fork(storage)].map(deploys), at, at + 1);
    read.model.head = { sha: commit.sha };
    wiredRead.value = {
      ...read,
      source: { ...read.source, context: createContext({ clock: { now: () => read.now } }) },
    };
  };
  setRead(fork(firstFork));
  const writes: string[] = [];
  const exec = deliverGh(writes, undefined, undefined, [firstFork.repo, search.repo, storage.repo]);
  const host = openThreadHost({ ...hostOptions(db, join(dir, "wired.sqlite")), exec });
  close = async () => {
    wiredRead.value = undefined;
    await host.stop();
    db.close();
  };
  const singleThread = host.engine.create({ scope: "template", rollout: commit.sha });
  const raised = host.cards.raise(syncDraft(singleThread, firstFork));
  if (!raised.raised) throw new Error("Missing first-fork card.");
  const threadId = thread(host.engine);
  const card = host.raisePhase(threadId, "deliver");
  expect(card.targets).toEqual(targets);
  expect(host.phases.get(card.id)?.leftOut).toMatchObject([{ cardId: raised.card.id }]);
  const sendEndedAt = now + 1000;
  const runUrl = `https://github.com/${firstFork.repo}/actions/runs/99`;
  const sender = new CardStore(db, host.engine, undefined, undefined, undefined, true);
  sender.register("sync_template", (single, send) => {
    send.record({
      argv: delivery(firstFork.repo).argv,
      bindings: single.bindings,
      accountId: "123",
    });
    send.executing();
    send.close({ state: "applied", outcome: { runUrl } }, { exitCode: 0, sendEndedAt });
  });
  const green = fork(firstFork, { pr: openPr(firstFork.repo, 99, baseline) });
  return {
    host,
    setRead,
    writes,
    input: { threadId, phaseId: card.id, confirmation: "" as const },
    words() {
      const found = host.readPhase({ threadId }).words;
      if (!found) throw new Error("Expected the card's words.");
      return found;
    },
    async sendSingle() {
      await sender.decide({ threadId: singleThread, cardId: raised.card.id, decision: "approve" });
      expect(host.cards.get(raised.card.id)?.state).toBe("applied");
      host.cards.releaseLane(raised.card.id, runUrl);
      setRead(green);
    },
    readSent: (observed = green) => setRead(observed, sendEndedAt + 1),
    runner: () => new PhaseRunner(host.phases, host.cards, exec, signal, () => {}),
    latest: () => wiredRead.value as PhaseEvidence,
  };
}

it("offers only current stop choices and reads the failed PR check for its approved head", async () => {
  const ctx = wiredFirstSingle();
  const { host } = ctx;
  const { threadId, phaseId } = ctx.input;
  host.decidePhase({ ...ctx.input, revision: ctx.words().revision });
  const t = targets[0];
  const pr = openPr(t.repo, 8, baseline);
  pr.checks = pr.checks.map((check) => ({ ...check, conclusion: "FAILURE" }));
  const read = evidence([fork(t, { pr }), fork(targets[1])], now, now);
  read.source.facts.details.data = {
    [`${t.repo}#8`]: {
      id: 8,
      name: "Build",
      failedStep: "Compile",
      reason: "Compilation failed.",
      status: "completed",
      conclusion: "failure",
      steps: [],
      url: pr.url,
    },
  };
  wiredRead.value = read;
  const raised = host.readPhase({ threadId }).raised?.card;
  expect(raised).toMatchObject({
    kind: "stop",
    phaseId,
    phaseKind: "deliver",
    failedJob: "Build",
    failedStep: "Compile",
    failureReason: "Compilation failed.",
    ways: ["hold", "end"],
    stop: { code: "pr-failed", number: 8, headSha: baseline },
  });
  if (!raised) throw new Error("Missing stop");
  const choice = { ...ctx.input, stopId: raised.id };
  expect(() => host.operatePhase("end", { ...choice, stopId: "another-stop" })).toThrow(
    /no longer offered/,
  );
  expect(() => host.operatePhase("hold", { ...choice, phaseId: "another-phase" })).toThrow(
    /Unknown phase/,
  );
  host.operatePhase("hold", choice);
  expect(() => host.operatePhase("hold", choice)).toThrow(/no longer offered/);
  expect(host.readPhase({ threadId }).raised).toBeUndefined();
  expect(ctx.writes).toEqual([]);
});

it("finishes only the approved merge, offers Move again, and opens the new plan without sending", async () => {
  const ctx = wiredFirstSingle();
  const { host } = ctx;
  host.phases.operate("declined", ctx.input, "You");
  const target = merge[0];
  if (!target) throw new Error("Missing merge target");
  const { threadId } = ctx.input;
  const draft = { kind: "merge" as const, commit, targets: [target] };
  const { id: phaseId } = host.phases.raise(threadId, draft);
  host.phases.decide({ threadId, phaseId, confirmation: "merge 1" }, draft, "You");
  const pr = openPr(target.repo, target.number, target.headSha);
  const scan = (tip: typeof commit, forks: RolloutFork[]) => {
    const read = evidence(forks, now, now, tip);
    read.model.head = { sha: tip.sha };
    wiredRead.value = read;
    return read;
  };
  const current = [fork(target, { pr }), fork(targets[1])];
  scan({ ...commit, sha: baseline }, current);
  expect(host.readPhase({ threadId }).raised).toBeUndefined();
  expect(() =>
    host.operatePhase("supersede", {
      threadId,
      phaseId,
      confirmation: "",
      stopId: `newer:${baseline}:first`,
    }),
  ).toThrow(/no longer offered/);
  const read = scan(newer, current);
  const original = host.readPhase({ threadId }).raised?.card;
  expect(original).toMatchObject({
    kind: "newer-commit",
    ways: ["move-to", "finish-first", "end"],
  });
  if (!original) throw new Error("Missing newer commit card");
  const choice = { threadId, phaseId, confirmation: "" as const, stopId: original.id };
  host.operatePhase("finish-first", choice);
  expect(host.engine.eventsSince(threadId, 0)).toContainEqual(
    expect.objectContaining({
      type: "thread.note",
      text: `Finishing ${commit.label} first, chosen by you. Only the merges you started go on. Nothing more is delivered. ${newer.sha.slice(0, 7)} waits.`,
    }),
  );
  expect(() => host.operatePhase("finish-first", choice)).toThrow(/no longer offered/);
  expect(ctx.runner().view(read, storedPhase(host.phases, phaseId)).plan.send).toEqual([target]);
  const landed = fork(target, {
    ...firstGreen.phaseEvidence,
    mainMarker: commit.sha,
    latestMerge: {
      ...firstGreen.phaseEvidence?.latestMerge,
      number: target.number,
      at: commit.at,
      url: pr.url,
    },
  });
  scan(newer, [landed, current[1] ?? fork(targets[1])]);
  const after = host.readPhase({ threadId }).raised?.card;
  expect(after).toMatchObject({ kind: "newer-commit", ways: ["move-to", "end"] });
  if (!after) throw new Error("Missing returning newer commit card");
  expect(() => host.operatePhase("supersede", choice)).toThrow(/no longer offered/);
  const opened = host.operatePhase("supersede", { ...choice, stopId: after.id });
  expect(opened && host.engine.read(opened).thread.rollout).toBe(newer.sha);
  expect(host.readPhase({ threadId }).phase.state).toBe("superseded");
  expect(ctx.writes).toEqual([]);
});

const waitsForFirst = {
  outside: targets.map(({ service }) => ({ service, after: [firstFork.service] })),
};

it("words an unapproved start card from the runner's view: an unread single send on the first fork is a wait", async () => {
  const ctx = wiredFirstSingle();
  const drawn = ctx.words();
  expect(drawn).toMatchObject({ order: waitsForFirst, now: 0, wait: 2 });
  await ctx.sendSingle();
  expect(ctx.words()).toMatchObject({ order: waitsForFirst, now: 0, wait: 2 });
  expect(
    ctx.runner().view(ctx.latest(), {
      ...storedPhase(ctx.host.phases, ctx.input.phaseId),
      state: "active",
      authorization: { by: "You", at: Date.now() },
    }).plan.send,
  ).toEqual([]);
  expect(
    refusal(() => ctx.host.decidePhase({ ...ctx.input, revision: drawn.revision })),
  ).toMatchObject({ code: "phase_void" });
});

it("words an approved start card from the runner's view and sends what it says once a read covers the single send", async () => {
  const ctx = wiredFirstSingle();
  ctx.host.decidePhase({ ...ctx.input, revision: ctx.words().revision });
  await ctx.sendSingle();
  const runner = ctx.runner();
  expect(ctx.words()).toMatchObject({ order: waitsForFirst, now: 0, wait: 2 });
  await runner.afterRead(ctx.latest);
  expect(ctx.writes).toEqual([]);
  ctx.readSent();
  const through = ctx.words();
  expect(through).toMatchObject({ order: { outside: [] }, now: 2, wait: 0 });
  await runner.afterRead(ctx.latest);
  expect(ctx.writes).toEqual(targets.map(({ repo }) => repo));
});

it("sends the named forks when the single first fork is through despite a later waiting card", async () => {
  const ctx = await firstSingle();
  ctx.allow();
  await ctx.read();
  const sent = ctx.receipt()?.receipt;
  if (sent?.sendEndedAt === undefined) throw new Error("Missing the send receipt.");
  ctx.applied();
  const pr = openPr(firstFork.repo, 99, baseline);
  const pending = {
    ...pr,
    checks: pr.checks.map((check) => ({ ...check, status: "IN_PROGRESS" as const })),
  };
  await ctx.read(ctx.snapshot(fork(firstFork, { pr: pending }), sent.sendEndedAt + 1));
  const { cards } = ctx.host;
  const first = cards.get(ctx.single.cardId);
  if (!first) throw new Error("Missing first-fork card.");
  const again = cards.raise({
    threadId: first.threadId,
    tier: first.tier,
    target: first.target,
    tool: first.tool,
    args: first.args,
    bindings: first.bindings,
  });
  if (!again.raised) throw new Error("Missing second first-fork card.");
  await cards.decide({ threadId: first.threadId, cardId: again.card.id, decision: "approve" });
  expect(cards.get(again.card.id)?.state).toBe("waiting");
  expect(ctx.writes).toEqual([firstFork.repo]);
  await ctx.read(ctx.snapshot(fork(firstFork, { pr }), sent.sendEndedAt + 2));
  expect(cards.get(again.card.id)?.state).toBe("waiting");
  expect(ctx.writes).toEqual([firstFork.repo, targets[0].repo]);
});

it.each(["refused", "no pull request"] as const)(
  "ends delivery with the first single-fork card's failure in its closing line: %s",
  async (failure) => {
    const ctx = await firstSingle(failure === "refused" ? "refused" : "accepted");
    ctx.allow();
    await ctx.read();
    if (failure === "no pull request") {
      const sent = ctx.receipt()?.receipt;
      if (sent?.sendEndedAt === undefined) throw new Error("Missing the send receipt.");
      ctx.applied();
      const ended = sent.sendEndedAt + 2;
      const readWithRun = (started: number) => {
        const found = ctx.snapshot(fork(firstFork), started);
        found.source.facts.runs.data = {
          [firstFork.repo]: {
            sync: [],
            cascade: [],
            main: [],
            template: [
              {
                id: 99,
                status: "completed",
                conclusion: "success",
                url: `https://github.com/${firstFork.repo}/actions/runs/99`,
                createdAt: stamp(sent.sendEndedAt ?? ended),
                updatedAt: stamp(ended),
                sha: baseline,
                name: "Sync Template",
                path: ".github/workflows/sync-template.yml",
                event: "workflow_dispatch",
                title: "Sync Template",
                attempt: 1,
              },
            ],
          },
        };
        return found;
      };
      await ctx.read(readWithRun(ended + 119_999));
      expect(ctx.state()).toBe("active");
      await ctx.read(readWithRun(ended + 120_000));
    } else {
      expect(ctx.singleState()).toBe("not applied");
      await ctx.read();
    }
    expect(ctx.state()).toBe("finished");
    expect(ctx.writes).toEqual([firstFork.repo]);
    expect(ctx.host.engine.eventsSince(ctx.card.threadId, 0)).toContainEqual(
      expect.objectContaining({
        type: "thread.note",
        text: expect.stringMatching(
          new RegExp(
            `^Delivery ended.*Failed: first\\..*${failure === "refused" ? "HTTP 422" : "without a pull request"}.*Not sent.*search, storage`,
          ),
        ),
      }),
    );
  },
);

it("keeps the first-fork unknown send fenced and raises and clears its original stop", async () => {
  const ctx = await firstSingle("unknown");
  ctx.allow();
  await ctx.read();
  const send = ctx.receipt();
  if (!send) throw new Error("Missing the send intent.");
  expect(ctx.singleState()).toBe("unknown");
  const before = ctx.snapshot(fork(firstFork), send.intentAt + 60_000);
  await ctx.read(before);
  expect(ctx.state()).toBe("active");
  expect(ctx.host.phases.read(ctx.card.id)?.stops).toEqual([]);
  const after = ctx.snapshot(fork(firstFork), send.intentAt + 6 * 60_000);
  await ctx.read(after);
  const id = `${firstFork.repo}:unknown:${stamp(send.intentAt)}`;
  expect(ctx.host.phases.read(ctx.card.id)?.stops).toMatchObject([
    { id, service: firstFork.service, code: "send-unknown" },
  ]);
  expect(ctx.writes).toEqual([firstFork.repo]);
  const phase = storedPhase(ctx.host.phases, ctx.card.id);
  const stops = ctx.runner.view(after, phase).stops;
  ctx.host.phases.operate("hold", { ...ctx.input, stopId: id }, "You", stops);
  ctx.host.cards.close(ctx.single.cardId, {
    state: "not applied",
    outcome: { reason: "not accepted" },
  });
  await ctx.read(after);
  expect(ctx.host.phases.read(ctx.card.id)).toMatchObject({ stops: [], held: [] });
  expect(ctx.writes).toEqual([firstFork.repo]);
});

it.each(["decline", "withdraw"] as const)(
  "leaves the first fork out when its waiting card is removed: %s",
  async (action) => {
    const ctx = await firstSingle();
    await ctx.read();
    expect(ctx.state()).toBe("active");
    expect(ctx.writes).toEqual([]);
    if (action === "decline") await ctx.host.cards.decide({ ...ctx.single, decision: "decline" });
    else
      ctx.host.engine.delete(ctx.single.threadId, () =>
        ctx.host.cards.deleteThread(ctx.single.threadId),
      );
    ctx.allow();
    await ctx.read();
    expect(ctx.state()).toBe("finished");
    expect(ctx.writes).toEqual([]);
    expect(ctx.host.phases.read(ctx.card.id)?.targets).toEqual(targets);
  },
);

it.each(["immediate", "away"] as const)(
  "restores a waiting first-fork card after an %s restart",
  async (restart) => {
    const ctx = await firstSingle();
    await ctx.read();
    expect(ctx.state()).toBe("active");
    if (restart === "away") now += 31 * 60_000;
    await ctx.restart();
    await ctx.read();
    expect(ctx.state()).toBe(restart === "away" ? "paused" : "active");
    expect(ctx.singleState()).toBe("waiting");
    expect(ctx.writes).toEqual([]);
    if (restart === "away")
      expect(() => ctx.host.phases.operate("resume", ctx.input, "You")).toThrow(/Read GitHub/);
    await ctx.read(ctx.snapshot());
    if (restart === "away") ctx.host.phases.operate("resume", ctx.input, "You");
    ctx.allow();
    await ctx.read();
    expect(ctx.state()).toBe("active");
    expect(ctx.writes).toEqual([firstFork.repo]);
  },
);

it("lets a new search card send after End while the unknown first fork stays reserved", async () => {
  const { phases, cards, engine } = await open();
  const threadId = thread(engine);
  const { card, input } = ready(phases, threadId);
  const [search, storage] = targets;
  phases.recordIntent(card.id, storage.service, delivery(storage.repo));
  phases.recordResult(card.id, storage.service, { state: "unknown" });
  phases.operate("end", input, "You");
  const found = deliverRead();
  found.model.ordering = [{ service: search.service, after: [storage.service] }];
  const writes: string[] = [];
  const exec = deliverGh(writes);
  const runner = new PhaseRunner(phases, cards, exec, signal, () => {});
  cards.register(
    "sync_template",
    syncTemplateSender({
      cards,
      exec,
      signal,
      reconcile: () => {},
      lanes: () => ({ load: { cap: 2, inflight: [] } }),
      hold: (single) => runner.holdSingle(single, found),
      phaseCharges: () => runner.charges(found),
    }),
  );
  expect(cards.raise(syncDraft(threadId, storage)).raised).toBe(false);
  const raised = cards.raise(syncDraft(threadId, search));
  if (!raised.raised) throw new Error("Search is not reserved after End.");
  await cards.decide({ threadId, cardId: raised.card.id, decision: "approve" });
  expect(cards.get(raised.card.id)?.state).toBe("executing");
  expect(writes).toEqual([search.repo]);
});

it.each(["named", "unnamed"])(
  "limits a never-sent %s unread fork from its last good read",
  async (who) => {
    const { phases, cards, engine } = await open();
    const { card, input } = ready(phases, thread(engine));
    const target = who === "named" ? targets[0] : extraFork;
    const writes: string[] = [];
    const runner = new PhaseRunner(phases, cards, deliverGh(writes), signal, () => {});
    const at = now;
    const sample = (unread: boolean) => {
      const peers = targets.filter(({ repo }) => repo !== target.repo).map((t) => fork(t));
      const suspect = fork(target, unread ? { prsRead: false, sync: "not-read" } : {});
      return evidence(who === "named" ? [suspect, ...peers] : [...peers, suspect], now, now);
    };
    const good = sample(false);
    await runner.afterRead(() => good, undefined, false);
    for (const elapsed of [29, 59, 60]) {
      while (now < at + elapsed * 60_000) {
        now += 60_000;
        phases.markSeen();
      }
      const read = sample(true);
      await runner.afterRead(() => read, undefined, elapsed === 60);
      const view = runner.view(read, storedPhase(phases, card.id));
      if (elapsed < 60) expect(view.plan.stops).toEqual([]);
      else {
        expect(
          view.plan.stops,
          JSON.stringify({ waits: view.waits, limits: view.limits }),
        ).toMatchObject([
          {
            repo: target.repo,
            code: "step-limit",
            step: "read",
            fact: "The fork could not be read.",
          },
        ]);
        const [limit] = view.limits.filter(({ step }) => step === "read");
        if (!limit) throw new Error("Missing wait limit");
        phases.operate(
          "keep-waiting",
          { ...input, stopId: limit.id },
          "Operator",
          view.plan.stops,
          undefined,
          [],
          limit,
        );
        expect(() =>
          phases.operate(
            "keep-waiting",
            { ...input, stopId: limit.id },
            "Operator",
            [],
            undefined,
            [],
            limit,
          ),
        ).toThrow(/no longer offered/);
        expect(runner.view(read, storedPhase(phases, card.id)).limits).toContainEqual(
          expect.objectContaining({ deadline: stamp(now + 60 * 60_000), step: "read" }),
        );
        expect(writes).toEqual([]);
      }
    }
  },
);

type Merged = NonNullable<RolloutFork["phaseEvidence"]>;
it.each<[string, "read" | "reverted", (merged: Merged) => void, string]>([
  [
    "template marker was not read",
    "read",
    (merged) => delete merged.mainMarker,
    "extra could not be read before its limit. Its template marker was not read.",
  ],
  [
    "merge history was not read",
    "read",
    (merged) => delete merged.past,
    "extra could not be read before its limit. Its merge history was not read.",
  ],
  [
    "template change was reverted",
    "reverted",
    (merged) => {
      merged.mainMarker = baseline;
    },
    "extra's template change was reverted.",
  ],
])("stops the merges an hour after a merged fork's %s", async (_name, step, change, note) => {
  const { phases, cards, engine } = await open();
  const threadId = thread(engine);
  const [target] = merge;
  if (!target) throw new Error("Missing merge target.");
  const { card } = ready(phases, threadId, { kind: "merge", commit, targets: [target] });
  const runner = new PhaseRunner(phases, cards, readsNothing, signal, () => {});
  const at = now;
  const sweep = async (held: boolean) => {
    const extra = structuredClone({ ...firstGreen, ...extraFork });
    if (held && extra.phaseEvidence) change(extra.phaseEvidence);
    const pr = openPr(target.repo, target.number, target.headSha);
    const read = evidence([fork(target, { pr }), extra], now, now);
    await runner.afterRead(() => read, undefined, false);
    return runner.view(read, storedPhase(phases, card.id));
  };
  await sweep(false);
  // A wait for a read counts from the last good one; a revert's counts from when it was first read.
  const limit = step === "read" ? 60 : 61;
  for (const elapsed of [1, limit - 1, limit]) {
    while (now < at + elapsed * 60_000) {
      now += 60_000;
      phases.markSeen();
    }
    const { plan } = await sweep(true);
    expect(plan.send).toEqual([]);
    if (elapsed < limit) expect(plan.stops).toEqual([]);
    else {
      expect(plan.stops).toMatchObject([{ service: "extra", code: "step-limit", step }]);
      expect(engine.eventsSince(threadId, 0)).toContainEqual(
        expect.objectContaining({
          type: "thread.note",
          text: expect.stringContaining(`${note} Paused: nothing more is sent.`),
        }),
      );
    }
  }
});

it("floors the main limit at an hour even with a short captured run duration", async () => {
  const { phases, cards, engine } = await open();
  const target = merge[0];
  if (!target) throw new Error("Missing merge target");
  const threadId = thread(engine);
  const { card } = ready(phases, threadId, {
    kind: "merge",
    commit,
    targets: [target],
  });
  const capture = JSON.parse(
    readFileSync(
      new URL("../../../core/test/fixtures/file-main-repair.json", import.meta.url),
      "utf8",
    ),
  );
  const run = capture.runs.runs[0];
  const duration = Date.parse(run.updated_at) - Date.parse(run.created_at);
  expect(2 * duration).toBeLessThan(60 * 60_000);
  const asked: string[] = [];
  const exec: SendExec = {
    ...readsNothing,
    async runJSON<T>(_: string, args: string[]) {
      asked.push(args[1] ?? "");
      return { ok: true, data: { total: 1, runs: [run] } as T };
    },
  };
  const runner = new PhaseRunner(phases, cards, exec, signal, () => {});
  const start = now;
  const landed = fork(target, {
    mainMarker: commit.sha,
    latestMerge: { ...capture.merge, number: target.number, at: stamp(start) },
    latestSettlement: { state: "pending", why: "awaiting" },
  });
  const inspect = async () => {
    const read = evidence([landed], now, now);
    await runner.afterRead(() => read, undefined, false);
    return runner.view(read, storedPhase(phases, card.id));
  };
  expect((await inspect()).plan.stops).toEqual([]);
  now += 60 * 60_000 - 1;
  const before = await inspect();
  expect(before.plan.stops).toEqual([]);
  expect(before.limits).toContainEqual(
    expect.objectContaining({ deadline: stamp(start + 60 * 60_000) }),
  );
  now++;
  expect((await inspect()).plan.stops).toMatchObject([
    { code: "step-limit", step: "main", fact: "CI on main has not started." },
  ]);
  expect(asked).toEqual([
    expect.stringContaining("status=success&branch=main&event=push&per_page=10"),
  ]);
});

it("keeps the extended clock through an unread minute and drops it on a fresh clear read", async () => {
  const { phases, engine } = await open();
  const { card, input } = ready(phases, thread(engine));
  const [target] = targets;
  const wait = {
    ...target,
    id: `${target.repo}:checks:9`,
    step: "checks" as const,
    since: stamp(now),
  };
  const hour = 60 * 60_000;
  phases.measureWaits(card.id, [wait], new Map([[target.repo, now]]), new Map(), now);
  const limit = phases.limits(card.id, [wait])[0];
  if (!limit) throw new Error("Missing check limit");
  now += hour;
  phases.operate("keep-waiting", { ...input, stopId: limit.id }, "You", [], undefined, [], limit);
  phases.measureWaits(card.id, [], new Map(), new Map(), now + 60_000);
  phases.measureWaits(
    card.id,
    [wait],
    new Map([[target.repo, now + 120_000]]),
    new Map(),
    now + 120_000,
  );
  expect(phases.limits(card.id, [wait])).toMatchObject([{ deadline: stamp(now + hour) }]);
  phases.measureWaits(
    card.id,
    [],
    new Map([[target.repo, now + 180_000]]),
    new Map(),
    now + 180_000,
  );
  expect(phases.limits(card.id, [wait])).toEqual([]);
});

it("starts a main re-run clock when the attempt is first seen", async () => {
  const { phases, cards, engine } = await open();
  const [target] = merge;
  if (!target) throw new Error("Missing merge target");
  const threadId = thread(engine);
  const { card } = ready(phases, threadId, {
    kind: "merge",
    commit,
    targets: [target],
  });
  const at = stamp(now - 90 * 60_000);
  const read = evidence(
    [
      fork(target, {
        mainMarker: commit.sha,
        latestMerge: {
          number: target.number,
          url: `https://github.com/${target.repo}/pull/${target.number}`,
          at,
        },
        latestSettlement: {
          state: "pending",
          why: "running",
          run: {
            id: 99,
            attempt: 2,
            status: "in_progress",
            name: "Validation",
            event: "push",
            path: "validate.yml",
            createdAt: at,
            updatedAt: stamp(now),
            sha: baseline,
            title: "",
            url: `https://github.com/${target.repo}/actions/runs/99`,
          },
        },
      }),
    ],
    now,
    now,
  );
  const runner = new PhaseRunner(phases, cards, readsNothing, signal, () => {});
  await runner.measureWaits(read, storedPhase(phases, card.id), () => true);
  expect(runner.view(read, storedPhase(phases, card.id))).toMatchObject({
    limits: [expect.objectContaining({ step: "main", deadline: stamp(now + 60 * 60_000) })],
    plan: { stops: [] },
  });
});

it("attributes a merge paused after more than 30 minutes away to SPI Code", async () => {
  const { phases, engine } = await open();
  const threadId = thread(engine);
  const [target] = merge;
  if (!target) throw new Error("Missing merge target");
  ready(phases, threadId, {
    kind: "merge",
    commit,
    targets: [target],
  });
  now += 31 * 60_000;
  expect(phases.pauseIfAway()).toBe(true);
  expect(engine.eventsSince(threadId, 0)).toContainEqual(
    expect.objectContaining({
      type: "phase.changed",
      action: "pause",
      by: "SPI Code",
    }),
  );
});

it.each([5, 31])(
  "uses a covering read after %d minutes asleep before delivering",
  async (minutes) => {
    now = clock;
    const { phases, cards, engine } = await open();
    const { card, input } = ready(phases, thread(engine));
    const writes: string[] = [];
    const runner = new PhaseRunner(phases, cards, deliverGh(writes), signal, () => {});
    const stale = deliverRead(now - 1);
    phases.power(true);
    now += minutes * 60_000;
    await runner.afterRead(() => deliverRead(now));
    expect(writes).toEqual([]);
    phases.power(false);
    await runner.afterRead(() => stale);
    expect(writes).toEqual([]);
    expect(runner.view(stale, storedPhase(phases, card.id)).plan.stops).toEqual([]);
    if (minutes > 30) expect(() => phases.operate("resume", input, "You")).toThrow(/Read GitHub/);
    await runner.afterRead(() => deliverRead(now));
    expect(
      engine
        .eventsSince(card.threadId, 0)
        .filter(
          (event) => event.type === "thread.note" && event.text.includes("while it was asleep"),
        ),
    ).toHaveLength(1);
    if (minutes > 30) {
      expect(writes).toEqual([]);
      expect(phases.read(card.id)?.state).toBe("paused");
      phases.operate("resume", input, "You");
      await runner.afterRead(() => deliverRead(now));
    }
    expect(writes).toEqual(targets.map(({ repo }) => repo));
    await runner.afterRead(() => deliverRead(now + 1));
    expect(writes).toEqual(targets.map(({ repo }) => repo));
  },
);

it("keeps a slow but awake sweep from pausing delivery", async () => {
  now = clock;
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const writes: string[] = [];
  const runner = new PhaseRunner(phases, cards, deliverGh(writes), signal, () => {});
  for (let i = 0; i < 4; i++) {
    now += 10 * 60_000;
    phases.markSeen();
  }
  expect(phases.read(card.id)?.state).toBe("active");
  await runner.afterRead(() => deliverRead(now));
  expect(writes).toEqual(targets.map(({ repo }) => repo));
});

it("does not turn a pre-wake binding wait into a step stop", async () => {
  now = clock;
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  phases.bindingWait(card.id, targets[0], { fact: "Binding not read.", ms: 60_000 });
  phases.power(true);
  now += 5 * 60_000;
  phases.power(false);
  const stale = { ...deliverRead(clock), now: new Date(now) };
  const runner = new PhaseRunner(phases, cards, readsNothing, signal, () => {});
  const phase = storedPhase(phases, card.id);
  expect(runner.view(stale, phase).plan.stops).toEqual([]);
  expect(runner.view(deliverRead(now), phase).plan.stops).toContainEqual(
    expect.objectContaining({ code: "step-limit", step: "binding" }),
  );
});

it("discards an in-progress Deliver binding when the computer wakes", async () => {
  now = clock;
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const writes: string[] = [];
  let latest = deliverRead();
  let asleep = false;
  const exec = deliverGh(writes, () => {
    if (!asleep) {
      asleep = true;
      phases.power(true);
      now += 5 * 60_000;
      phases.power(false);
    }
    return commit.sha;
  });
  const runner = new PhaseRunner(phases, cards, exec, signal, () => {});
  await runner.afterRead(() => latest);
  expect(asleep).toBe(true);
  expect(writes).toEqual([]);
  expect(phases.attempt(card.id, targets[0].service)?.intent).toBeNull();
  latest = deliverRead(now);
  await runner.afterRead(() => latest);
  expect(writes).toEqual(targets.map(({ repo }) => repo));
});

it.each(["unchanged", "new PR"] as const)(
  "requires fresh scheduled-run evidence and Resume when delivery returns to %s",
  async (change) => {
    const slot = Date.UTC(2026, 11, 21, 8);
    now = slot - 10 * 60_000;
    let host = await open();
    const { card, input } = ready(host.phases, thread(host.engine));
    const writes: string[] = [];
    const runner = () =>
      new PhaseRunner(host.phases, host.cards, deliverGh(writes), signal, () => {});
    const read = (at: number, ended = false, applies = false) => {
      const base = deliverRead(at);
      const first = base.model.forks[0]?.phaseEvidence;
      if (!first) throw new Error("Missing first fork.");
      first.pr = {
        ...openPr(firstFork.repo, 179, applies ? newer.sha : baseline),
        updatedAt: stamp(at),
        reviewDecision: applies ? "REVIEW_REQUIRED" : "APPROVED",
      };
      for (const { repo } of targets) {
        const fork = base.source.facts.github.data?.repos[repo];
        if (fork) fork.syncCrons = ["0 8 * * *"];
      }
      const found =
        applies && change === "new PR"
          ? evidence(
              [
                base.model.forks[0] ?? firstGreen,
                fork(targets[0], {
                  pr: {
                    ...openPr(targets[0].repo, 180, baseline),
                    createdAt: stamp(slot + 30_000),
                  },
                }),
                fork(targets[1]),
              ],
              at,
              at + 1,
            )
          : base;
      const scope = {
        at: stamp(at),
        templateMain: commit.sha,
        forks: Object.fromEntries(
          targets.map(({ repo }) => [
            repo,
            {
              repo,
              slot: stamp(slot),
              readAt: stamp(at),
              scheduledRun: ended
                ? ("ended" as const)
                : at < slot
                  ? ("never started" as const)
                  : ("running" as const),
              checksEnded: ended,
            },
          ]),
        ),
      };
      return {
        ...found,
        model: { ...found.model, head: { sha: commit.sha } },
        source: { ...base.source, facts: { ...base.source.facts, rolloutRead: scope } },
        schedule: {
          crons: undefined,
          currentReadAt: stamp(at),
          read: scope,
        },
      };
    };
    const before = read(now);
    await runner().afterRead(() => before);
    now = slot + 5 * 60_000;
    host = await open();
    const returned = runner();
    await returned.afterRead(() => before);
    expect(writes).toEqual([]);
    await returned.afterRead(() => read(now, false, true));
    expect(host.phases.read(card.id)?.state).toBe("paused");
    const notes = host.engine
      .eventsSince(card.threadId, 0)
      .flatMap((event) =>
        event.type === "thread.note" && event.text.startsWith("SPI Code last saw")
          ? [event.text]
          : [],
      );
    expect(notes).toEqual([
      expect.stringContaining(
        "1 pull request rebuilt (first), 1 approval no longer held (first). Not all scheduled runs and checks are confirmed ended.",
      ),
    ]);
    if (change === "new PR") expect(notes[0]).toContain("1 pull request opened (search)");
    expect(writes).toEqual([]);
    host.phases.operate("resume", input, "You");
    await returned.afterRead(() => read(now, false, true));
    expect(writes).toEqual([]);
    await returned.afterRead(() => read(now + 1, true, true));
    expect(writes).toEqual(
      (change === "new PR" ? targets.slice(1) : targets).map(({ repo }) => repo),
    );
    await returned.afterRead(() => read(now + 2, true, true));
    expect(new Set(writes).size).toBe(writes.length);
  },
);

it("writes one covering-read note for each separate absence", async () => {
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const runner = new PhaseRunner(phases, cards, readsNothing, signal, () => {});
  for (let i = 0; i < 2; i++) {
    phases.power(true);
    now += 60_000;
    phases.power(false);
    for (let j = 0; j < 2; j++) await runner.afterRead(() => deliverRead(now), undefined, false);
  }
  expect(
    engine
      .eventsSince(card.threadId, 0)
      .filter(
        (event) => event.type === "thread.note" && event.text.startsWith("SPI Code last saw"),
      ),
  ).toHaveLength(2);
});

it("tells the end of a delivery, then its approvals once for each set of heads", async () => {
  let host = await open();
  ready(host.phases, thread(host.engine));
  const read = async (approved: readonly boolean[], head = "0") => {
    now += 60_000;
    const found = deliverRead(now);
    found.model.forks = [
      structuredClone(firstGreen),
      ...targets.map((target, i) => {
        const pr = openPr(target.repo, i + 1, `${i}${head}`.repeat(20));
        return fork(target, {
          pr: { ...pr, reviewDecision: approved[i] ? "APPROVED" : "REVIEW_REQUIRED" },
        });
      }),
    ];
    await new PhaseRunner(host.phases, host.cards, readsNothing, signal, () => {}).afterRead(
      () => found,
    );
  };
  await read([false, false]);
  expect(notices()).toEqual([
    `Needs you · Rollout ${commit.label} | Delivery done. 2 pull requests open on ${commit.label}, checks passed.`,
  ]);
  await read([true, false]);
  expect(notices()).toHaveLength(1);
  await read([true, true]);
  host = await open();
  await read([true, true]);
  const approved = `Needs you · Rollout ${commit.label} | All 2 pull requests are approved on GitHub.`;
  expect(notices().slice(1)).toEqual([approved]);
  await read([false, false], "1");
  await read([true, true], "1");
  await read([true, true], "1");
  expect(notices().slice(1)).toEqual([approved, approved]);
});

it("tells a newer commit once after a delivery has ended", async () => {
  let host = await open();
  const { card } = ready(host.phases, thread(host.engine));
  const read = async (target = commit) => {
    now += 60_000;
    const found = deliverRead(now);
    found.model.target = { ...found.model.target, ...target };
    found.model.head = { sha: target.sha };
    found.model.forks = [
      structuredClone(firstGreen),
      ...targets.map((target, i) =>
        fork(target, {
          pr: {
            ...openPr(target.repo, i + 1, String(i).repeat(40)),
            reviewDecision: "REVIEW_REQUIRED",
          },
        }),
      ),
    ];
    await new PhaseRunner(host.phases, host.cards, readsNothing, signal, () => {}).afterRead(
      () => found,
    );
  };
  await read();
  expect(host.phases.read(card.id)?.state).toBe("finished");
  await read(newer);
  await read(newer);
  host = await open();
  await read(newer);
  expect(notices().slice(1)).toEqual([
    `Needs you · Rollout ${commit.label} | ${newer.label} is on osdu-spi main. Paused: nothing more is sent.`,
  ]);
  expect(host.phases.read(card.id)?.state).toBe("finished");
});

it.each(["stale after End", "covering before reconciliation"])(
  "holds single-fork admission %s and retries after the return",
  async (kind) => {
    const ctx = await firstSingle();
    const { phases, cards } = ctx.host;
    const pending = cards.get(ctx.single.cardId);
    if (pending?.state !== "waiting") throw new Error("Expected a waiting card.");
    const stale = ctx.snapshot();
    phases.power(true);
    now += 5 * 60_000;
    phases.power(false);
    const covering = ctx.snapshot();
    if (kind === "stale after End") phases.operate("end", ctx.input, "You");
    expect(ctx.runner.holdSingle(pending, kind === "stale after End" ? stale : covering)).toEqual(
      expect.stringMatching(/waiting for a GitHub read after SPI Code returned/),
    );
    ctx.allow();
    await ctx.read(covering);
    expect(ctx.writes).toEqual([firstFork.repo]);
  },
);

it("does not undo a pending return when quit is cancelled", async () => {
  const ctx = await firstSingle();
  await ctx.runner.pauseForQuit();
  ctx.host.phases.power(true);
  now += 5 * 60_000;
  ctx.host.phases.power(false);
  const read = ctx.snapshot();
  ctx.allow();
  await ctx.runner.cancelQuit(() => read);
  expect(ctx.state()).toBe("paused");
  expect(ctx.host.phases.appPause(ctx.card.id)?.reason).toBe("asleep");
  await ctx.read(read);
  expect(ctx.writes).toEqual([]);
  ctx.host.phases.operate("resume", ctx.input, "You");
  await ctx.read(read);
  expect(ctx.writes).toEqual([firstFork.repo]);
});

it("releases the provisional quit pause and retries an approved single-fork card", async () => {
  const ctx = await firstSingle();
  await ctx.runner.pauseForQuit();
  expect(ctx.host.phases.appPause(ctx.card.id)?.reason).toBe("quit");
  expect(ctx.host.engine.eventsSince(ctx.card.threadId, 0)).toContainEqual(
    expect.objectContaining({ type: "phase.changed", action: "pause", by: "SPI Code" }),
  );
  ctx.allow();
  await ctx.read();
  expect(ctx.writes).toEqual([]);
  await ctx.runner.cancelQuit(ctx.snapshot);
  expect(ctx.state()).toBe("active");
  expect(ctx.writes).toEqual([firstFork.repo]);
  ctx.host.phases.operate("pause", ctx.input, "You");
  await ctx.runner.pauseForQuit();
  await ctx.runner.cancelQuit(ctx.snapshot);
  expect(ctx.state()).toBe("paused");
  expect(ctx.host.phases.appPause(ctx.card.id)).toBeNull();
});

it("recovers an accepted delivery left in sending and never repeats it", async () => {
  const { phases, cards, engine } = await open();
  const { card, input } = ready(phases, thread(engine));
  const writes: string[] = [];
  const runner = new PhaseRunner(phases, cards, deliverGh(writes), signal, () => {});
  const write = vi.spyOn(phases, "recordResult").mockImplementationOnce(() => {
    throw new Error("Store write failed after dispatch");
  });
  await expect(runner.afterRead(deliverRead)).rejects.toThrow("Store write failed");
  const [target] = targets;
  const attempt = phases.attempt(card.id, target.service);
  expect(attempt?.state).toBe("sending");
  if (!attempt?.intent) throw new Error("Missing committed send");
  const at = attempt.intent.intentAt + 5 * 60_000;
  const read = { ...deliverRead(), now: new Date(at) };
  const stop = runner.view(read, storedPhase(phases, card.id)).plan.stops[0];
  expect(stop?.code).toBe("send-unknown");
  if (!stop) throw new Error("Expected an unknown-send stop");
  const choice = { ...input, stopId: stop.id };
  phases.operate("read-again", choice, "Operator", [stop]);
  expect(engine.eventsSince(card.threadId, 0)).toContainEqual(
    expect.objectContaining({
      type: "thread.note",
      text: expect.stringMatching(/^Reading GitHub again for search/),
    }),
  );
  expect(() => phases.operate("read-again", choice, "Operator", [stop])).toThrow(
    /no longer offered/,
  );
  write.mockRestore();
  await runner.afterRead(() => read);
  expect(phases.attempt(card.id, target.service)?.state).toBe("unknown");
  expect(writes).toEqual([target.repo]);
  const observed = evidence(
    [fork(target, { pr: openPr(target.repo, 99, baseline) }), fork(targets[1])],
    at + 1,
    at + 2,
  );
  await runner.afterRead(() => observed, undefined, false);
  expect(phases.attempt(card.id, target.service)?.state).toBe("applied");
});

it("fails an ended dispatch only after a full read sees its run and no PR or fork main on the commit", async () => {
  const { phases, cards, engine } = await open();
  const target = targets[0];
  const { card } = ready(phases, thread(engine), {
    kind: "deliver",
    commit,
    targets: [target],
  });
  const url = `https://github.com/${target.repo}/actions/runs/99`;
  const rawRun = {
    id: 99,
    path: ".github/workflows/sync-template.yml",
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    created_at: stamp(clock),
    html_url: url,
    run_attempt: 1,
    actor: { id: 123 },
    repository: { full_name: target.repo },
  };
  const writes: string[] = [];
  const exec = deliverGh(writes);
  const forge: SendExec = {
    ...exec,
    async runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
      if (args.at(-1) === `repos/${target.repo}/actions/runs/99`)
        return { ok: true, data: rawRun as T };
      return exec.runJSON<T>(cmd, args, opts);
    },
  };
  phases.recordIntent(card.id, target.service, intent);
  phases.recordResult(card.id, target.service, {
    state: "sent",
    receipt: { exitCode: 0, runUrl: url, sendEndedAt: clock + 1 },
  });
  const runner = new PhaseRunner(phases, cards, forge, signal, () => {});
  const ended = clock + 3;
  const failureReadAt = ended + 120_000;
  const old = evidence([fork(target)], clock, clock + 2);
  const missingMarker = fork(target);
  delete missingMarker.phaseEvidence?.mainMarker;
  const unread = evidence([missingMarker], failureReadAt, failureReadAt + 1);
  const racing = evidence([fork(target)], clock + 2, clock + 5);
  const unreadList = fork(target);
  if (!unreadList.phaseEvidence) throw new Error("Missing fork fixture.");
  unreadList.phaseEvidence.prsRead = false;
  const noList = evidence([unreadList], failureReadAt, failureReadAt + 1);
  const skew = evidence([fork(target)], failureReadAt - 1, failureReadAt + 1);
  const fresh = evidence([fork(target)], failureReadAt, failureReadAt + 1);
  const runs = {
    main: [],
    cascade: [],
    sync: [],
    template: [
      {
        id: rawRun.id,
        path: rawRun.path,
        name: "Sync Template",
        event: rawRun.event,
        status: rawRun.status,
        conclusion: rawRun.conclusion,
        createdAt: rawRun.created_at,
        updatedAt: stamp(ended),
        attempt: 1,
        title: "Sync Template",
        url,
        sha: baseline,
      },
    ],
  };
  for (const found of [old, unread, racing, noList, skew, fresh])
    found.source.facts.runs.data = { [target.repo]: runs };
  for (const found of [old, racing, skew, unread, noList]) {
    await runner.afterRead(() => found);
    expect(phases.attempt(card.id, target.service)?.state).toBe("sent");
  }
  await runner.afterRead(() => fresh);
  expect(phases.attempt(card.id, target.service)).toMatchObject({
    state: "failed",
    outcome: {
      reason:
        "Sync Template ended (success) without a pull request or fork main on the rollout commit.",
    },
  });
  expect(writes).toEqual([]);
});

it("writes the approval, refusal and which forks could not be sent after the refusal", async () => {
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine), {
    kind: "deliver",
    commit,
    targets: [...targets, extraFork],
  });
  const found = deliverRead();
  found.model.forks.shift();
  found.model.forks.push(fork(extraFork));
  found.model.ordering = [{ service: extraFork.service, after: ["storage"] }];
  const repos = found.source.facts.github.data?.repos;
  const observed = repos?.[targets[0].repo];
  if (!repos || !observed) throw new Error("Missing repo fixture.");
  repos[extraFork.repo] = { ...observed, repo: extraFork.repo };
  const writes: string[] = [];
  const exec = deliverGh(writes);
  const forge: SendExec = {
    ...exec,
    async runText(cmd, args, options) {
      if (args[0] !== "workflow") return exec.runText(cmd, args, options);
      writes.push(args[4] ?? "");
      return {
        ok: true,
        data: "",
        exitCode: 1,
        stderr: "could not create workflow dispatch event: HTTP 403",
      };
    },
  };
  const runner = new PhaseRunner(phases, cards, forge, signal, () => {});
  await runner.afterRead(() => found);
  await runner.afterRead(() => found);
  expect(writes).toEqual([targets[0].repo]);
  expect(engine.eventsSince(card.threadId, 0).filter(({ type }) => type === "thread.note")).toEqual(
    [
      expect.objectContaining({
        kind: "progress",
        text: "Start delivery approved by you: 3 forks.",
      }),
      expect.objectContaining({ kind: "stop", text: expect.stringMatching(/^search:.*HTTP 403/) }),
      expect.objectContaining({
        kind: "done",
        text: expect.stringMatching(
          /Failed: search\. Not sent because of these failures: storage, extra\./,
        ),
      }),
      expect.objectContaining({
        kind: "progress",
        text: expect.stringMatching(/^storage left out:/),
      }),
      expect.objectContaining({
        kind: "progress",
        text: expect.stringMatching(/^extra left out:/),
      }),
    ],
  );
});
it.each([
  "waiting eligible",
  "waiting on storage and indexer",
  "approved during dispatch",
] as const)("shares admission and the last lane with a single-fork card: %s", async (order) => {
  const { phases, cards, engine } = await open();
  const found = deliverRead();
  const searching = targets[0];
  const storage = targets[1];
  const indexer = { repo: "Azure/indexer", service: "indexer" };
  const cap = order === "approved during dispatch" ? 2 : 1;
  found.model.lanes = { ...found.model.lanes, cap };
  if (order === "waiting on storage and indexer") {
    found.model.forks.push(fork(indexer));
    found.model.ordering = [{ service: "search", after: ["storage", "indexer"] }];
  }
  let occupied = true;
  const writes: string[] = [];
  const id = thread(engine);
  const legacy = cards.raise(syncDraft(id, searching));
  if (!legacy.raised) throw new Error("Missing fixture card.");
  const approve = () => cards.decide({ threadId: id, cardId: legacy.card.id, decision: "approve" });
  const exec = deliverGh(writes);
  let reconciled = false;
  const sharedExec: SendExec = {
    ...exec,
    async runText(cmd, args, opts) {
      if (args[0] === "workflow") {
        expect(reconciled).toBe(true);
        if (args[4] === storage.repo && order === "approved during dispatch") {
          writes.push(storage.repo);
          expect(await approve()).toMatchObject({ decided: true, card: { state: "executing" } });
          return {
            ok: true,
            exitCode: 0,
            data: `https://github.com/${storage.repo}/actions/runs/99`,
          };
        }
      }
      return exec.runText(cmd, args, opts);
    },
  };
  const runner = new PhaseRunner(phases, cards, sharedExec, signal, () => {});
  cards.register(
    "sync_template",
    syncTemplateSender({
      cards,
      signal,
      exec: sharedExec,
      reconcile: () => {},
      lanes: () => ({
        load: {
          cap,
          inflight: occupied ? [{ ...firstFork, what: "validation" }] : [],
        },
      }),
      hold: (card) => runner.holdSingle(card, found),
      phaseCharges: () => runner.charges(found),
    }),
  );
  if (order !== "approved during dispatch")
    expect(await approve()).toMatchObject({ decided: true, card: { state: "waiting" } });
  const draft = { kind: "deliver" as const, commit, targets: [...targets] };
  const phase = phases.raise(id, draft);
  expect(phase.targets).toEqual([storage]);
  phases.decide({ threadId: id, phaseId: phase.id, confirmation: "" }, draft, "You");
  occupied = false;
  await runner.afterRead(
    () => found,
    async () => {
      reconciled = true;
    },
  );
  expect(writes).toEqual(
    order === "waiting eligible"
      ? [searching.repo]
      : order === "waiting on storage and indexer"
        ? [storage.repo]
        : [storage.repo, searching.repo],
  );
  if (order === "waiting on storage and indexer")
    expect(cards.get(legacy.card.id)).toMatchObject({
      state: "waiting",
      outcome: { reason: expect.stringMatching(/storage.*indexer/) },
    });
});

/** Runs a crash fixture on this test's store and kills it once it reaches the point named. */
async function killedAt(fixture: string, args: string[], cut: string) {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url)),
      join(dir, "host.sqlite"),
      ...args,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const exit = once(child, "close");
  const output = createInterface({ input: child.stdout });
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostics += chunk;
  });
  try {
    const [point] = await Promise.race([
      once(output, "line"),
      exit.then(() => {
        throw new Error(`Crash fixture exited before ${cut}: ${diagnostics}`);
      }),
    ]);
    expect(point).toBe(cut);
  } finally {
    output.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  }
}

it.each([
  "before intent",
  "after intent",
  "after dispatch",
  "after receipt",
  "after result",
] as const)("does not repeat a dispatch after reopening at %s", async (cut) => {
  // The fixture subprocess has the real wall clock, including in the shifted test pass.
  now = Math.floor(performance.timeOrigin + performance.now());
  let host = await open();
  const { card } = ready(host.phases, thread(host.engine));
  const written = targets[0];
  const read = deliverRead(now);
  await close?.();
  close = undefined;
  const input = join(dir, "phase-read.json");
  const log = join(dir, "dispatch.log");
  writeFileSync(input, JSON.stringify({ ...read, source: { ...read.source, context: undefined } }));
  await killedAt("phase-deliver-crash.mjs", [input, log, cut], cut);
  const writes = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  host = await open();
  const exec = deliverGh(writes);
  const runner = new PhaseRunner(host.phases, host.cards, exec, signal, () => {});
  await runner.afterRead(() => deliverRead(now));
  expect(writes.filter((repo) => repo === written.repo)).toHaveLength(
    cut === "after intent" ? 0 : 1,
  );
  if (cut === "after intent" || cut === "after dispatch" || cut === "after receipt")
    expect(host.phases.attempt(card.id, written.service)?.state).toBe("unknown");
});

it("keeps phase progress read and journals a batch once across restart", async () => {
  let host = await open();
  const { card } = ready(host.phases, thread(host.engine));
  const found = deliverRead();
  const exec = deliverGh([]);
  await new PhaseRunner(host.phases, host.cards, exec, signal, () => {}).afterRead(() => found);
  host = await open();
  await new PhaseRunner(host.phases, host.cards, exec, signal, () => {}).afterRead(() => found);
  const notes = host.engine
    .eventsSince(card.threadId, 0)
    .filter((entry) => entry.type === "thread.note");
  expect(notes).toEqual([
    expect.objectContaining({
      kind: "progress",
      text: expect.stringContaining("Start delivery approved by you"),
    }),
    expect.objectContaining({ kind: "progress", text: "Sent the next 2: search, storage." }),
  ]);
  expect(host.engine.read(card.threadId).unread).not.toBe(true);
});

it("names an accepted send recovered before its batch note and does not claim an unknown send", async () => {
  now = clock;
  let host = await open();
  const { card } = ready(host.phases, thread(host.engine));
  const [search, storage] = targets;
  for (const { service, repo } of targets) {
    const sent = delivery(repo);
    host.phases.recordIntent(card.id, service, {
      ...sent,
      bindings: [...sent.bindings, { name: "rolloutRead", value: stamp(clock) }],
    });
    host.phases.recordResult(
      card.id,
      service,
      service === "search"
        ? {
            state: "sent",
            receipt: {
              runUrl: `https://github.com/${repo}/actions/runs/99`,
              exitCode: 0,
              sendEndedAt: clock + 1,
            },
          }
        : { state: "unknown", outcome: { reason: "dispatch acceptance not confirmed" } },
    );
  }
  host = await open();
  const found = evidence(
    targets.map((target, i) => fork(target, { pr: openPr(target.repo, i + 1, newer.sha) })),
    clock + 2,
    clock + 3,
  );
  const runner = new PhaseRunner(host.phases, host.cards, readsNothing, signal, () => {});
  await runner.afterRead(() => found, undefined, false);
  await runner.afterRead(() => found, undefined, false);
  const notes = host.engine
    .eventsSince(card.threadId, 0)
    .flatMap((entry) => (entry.type === "thread.note" ? [entry.text] : []));
  expect(notes.filter((line) => line.startsWith("Sent"))).toEqual([
    `Sent Sync Template to ${search.service}, alone.`,
  ]);
  expect(notes).toContain(
    `${storage.service}: the send was not confirmed. GitHub shows a pull request on the rollout commit or a later commit.`,
  );
});

it("blocks from 30 minutes before scheduled sync until all named runs and checks are read ended", async () => {
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const read = deliverRead();
  const found = {
    ...read,
    source: {
      ...read.source,
      context: createContext({ clock: read.source.context.clock, timeZone: "America/Chicago" }),
    },
  };
  const scheduledAt = "2026-12-21T13:30:00.000Z";
  const slot = Date.parse(scheduledAt);
  const [first, search, storage] = found.model.forks;
  if (!first?.phaseEvidence || !search?.phaseEvidence || !storage?.phaseEvidence)
    throw new Error("Missing scheduled-sync fixture forks.");
  first.phaseEvidence = {
    ...first.phaseEvidence,
    pr: openPr(first.repo, 34, baseline),
  };
  for (const { repo } of found.model.forks) {
    const fact = found.source.facts.github.data?.repos[repo];
    if (fact) fact.syncCrons = ["30 13 * * *"];
  }
  const writes: string[] = [];
  const runner = new PhaseRunner(phases, cards, deliverGh(writes), signal, () => {});
  found.now.setTime(slot - 30 * 60_000);
  await runner.afterRead(() => found);
  expect(writes).toEqual([]);
  expect(engine.eventsSince(card.threadId, 0)).toContainEqual(
    expect.objectContaining({
      type: "thread.note",
      text: expect.stringMatching(/^The scheduled sync runs at 07:30\. Nothing is sent from 07:00/),
    }),
  );
  found.now.setTime(slot + 10 * 60_000);
  const at = found.now.toISOString();
  const forks = Object.fromEntries(
    found.model.forks.map(({ repo }) => [
      repo,
      {
        repo,
        slot: scheduledAt,
        readAt: at,
        scheduledRun: "ended" as const,
        checksEnded: repo !== search.repo,
      },
    ]),
  );
  found.schedule = {
    crons: undefined,
    currentReadAt: at,
    read: { at, forks, templateMain: commit.sha },
  };
  await runner.afterRead(() => found);
  expect(writes).toEqual([]);
  const row = forks[search.repo];
  if (!row) throw new Error("Missing schedule row.");
  row.checksEnded = true;
  first.phaseEvidence.pr = {
    ...openPr(first.repo, 34, newer.sha),
    updatedAt: at,
    reviewDecision: "REVIEW_REQUIRED",
  };
  storage.phaseEvidence.pr = { ...openPr(storage.repo, 35, newer.sha), createdAt: at };
  await runner.afterRead(() => found);
  expect(writes).toEqual([search.repo]);
  expect(engine.eventsSince(card.threadId, 0)).toContainEqual(
    expect.objectContaining({
      type: "thread.note",
      kind: "progress",
      text: expect.stringMatching(
        /^The scheduled sync ran at 07:30\. It opened 1 pull request \(storage\) and rebuilt 1, which dismissed 1 approval \(first\)\./,
      ),
    }),
  );
});

it.each([
  [72, "never started", "hold"],
  [173, "running", "release"],
  [274, "never started", "end"],
  [375, "ended", "release"],
] as const)(
  "bounds only named scheduled Deliver waits across restart: seed %i (%s)",
  async (seed, state, answer) => {
    const minute = 60_000;
    const slot = Date.parse("2026-12-21T15:00:00Z");
    const crons = ["0 15 * * *"];
    now = slot - 20 * minute;
    let host = await open();
    const { card, input } = ready(host.phases, thread(host.engine));
    const [blocking, covered] = targets;
    const writes: string[] = [];
    const base = deliverGh(writes);
    const capture = JSON.parse(
      readFileSync(
        new URL("../../../core/test/fixtures/file-main-repair.json", import.meta.url),
        "utf8",
      ),
    );
    const run = capture.runs.runs[0];
    if (seed % 2 === 0) run.updated_at = stamp(Date.parse(run.created_at) + 3 * minute);
    const wait = 60 * minute;
    const exec: SendExec = {
      ...base,
      async runJSON<T>(cmd: string, args: string[], opts?: ExecOptions) {
        if (
          args.includes(
            `repos/${blocking.repo}/actions/workflows/sync-template.yml/runs?status=success&per_page=10`,
          )
        )
          return { ok: true, data: { total: 1, runs: [run] } as T };
        return base.runJSON<T>(cmd, args, opts);
      },
    };
    const makeRunner = () => new PhaseRunner(host.phases, host.cards, exec, signal, () => {});
    let runner = makeRunner();
    let released = false;
    const drive = async (at: number, current = true) => {
      while (now + 5 * minute < at) {
        now += 5 * minute;
        host.phases.markSeen();
      }
      now = at;
      const observed = stamp(at);
      const reads = [firstGreen, fork(blocking), fork(covered), fork(extraFork)];
      const snapshot = evidence(reads, at, at);
      const read = {
        ...snapshot,
        source: {
          ...snapshot.source,
          context: createContext({ clock: { now: () => snapshot.now } }),
        },
      };
      read.now.setTime(at);
      read.model.head = { sha: commit.sha };
      for (const repo of Object.values(read.source.facts.github.data?.repos ?? {}))
        repo.syncCrons = crons;
      read.schedule = {
        crons: undefined,
        ...(current ? { currentReadAt: observed } : {}),
        read: {
          at: observed,
          templateMain: commit.sha,
          forks: Object.fromEntries(
            reads.map(({ repo }) => [
              repo,
              {
                repo,
                slot: stamp(slot),
                readAt: observed,
                scheduledRun: repo === blocking.repo && !released ? state : "ended",
                checksEnded: (repo === blocking.repo && released) || repo === covered.repo,
              },
            ]),
          ),
        },
      };
      await runner.afterRead(() => read);
      return runner.view(read, storedPhase(host.phases, card.id));
    };
    const slotWaits = (view: Awaited<ReturnType<typeof drive>>) =>
      view.waits.filter(({ id }) => id.includes(":scheduled:"));
    expect(slotWaits(await drive(now))).toEqual([]);
    expect(writes).toEqual([]);
    const slightlyLate = await drive(slot + ((seed % 7) + 1) * minute);
    expect(slotWaits(slightlyLate)).toMatchObject([
      { ...blocking, step: "sync", since: stamp(slot) },
    ]);
    expect((await drive(slot + wait - 1)).plan.stops).toEqual([]);
    const expired = await drive(slot + wait);
    expect(expired.plan.stops).toMatchObject([{ ...blocking, step: "sync", code: "step-limit" }]);
    expect(host.engine.eventsSince(input.threadId, 0)).toContainEqual(
      expect.objectContaining({
        type: "thread.note",
        kind: "stop",
        text: expect.stringContaining(blocking.service),
      }),
    );
    const limit = expired.limits.find(({ id }) => id === expired.plan.stops[0]?.id);
    if (!limit) throw new Error("Missing scheduled limit.");
    host.phases.operate(
      "keep-waiting",
      { ...input, stopId: limit.id },
      "You",
      expired.plan.stops,
      undefined,
      [],
      limit,
    );
    host = await open();
    runner = makeRunner();
    expect(slotWaits(await drive(slot + wait + minute, false))).toEqual([]);
    expect((await drive(slot + 2 * wait - 1)).plan.stops).toEqual([]);
    const again = await drive(slot + 2 * wait);
    expect(again.plan.stops).toMatchObject([{ ...blocking, code: "step-limit" }]);
    expect(writes).toEqual([]);
    const stopId = again.plan.stops[0]?.id;
    if (!stopId) throw new Error("Missing scheduled stop.");
    if (answer === "hold") {
      host.phases.operate("hold", { ...input, stopId }, "You", again.plan.stops);
      const held = await drive(now + minute);
      expect(held.plan.gate?.code).not.toBe("scheduled-sync");
      expect(slotWaits(held)).toEqual([]);
      expect(held.plan.stops).toEqual([]);
      expect(writes).toEqual([covered.repo]);
    } else if (answer === "end") {
      host.phases.operate("end", input, "You");
    }
    released = true;
    await drive(now + minute);
    await drive(now + minute);
    expect(writes).toEqual(
      answer === "end" ? [] : answer === "hold" ? [covered.repo] : targets.map(({ repo }) => repo),
    );
    expect(new Set(writes).size).toBe(writes.length);
  },
);

it("does not journal a scheduled sync window that the rollout never saw before its slot", async () => {
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const found = deliverRead();
  const slot = "2026-12-21T08:00:00.000Z";
  for (const { repo } of found.model.forks) {
    const fact = found.source.facts.github.data?.repos[repo];
    if (fact) fact.syncCrons = ["0 8 * * *"];
  }
  found.now.setTime(Date.parse(slot) + 60 * 60_000);
  const writes: string[] = [];
  const runner = new PhaseRunner(phases, cards, deliverGh(writes), signal, () => {});
  await runner.afterRead(() => found);
  expect(writes).toEqual([]);
  const at = found.now.toISOString();
  found.schedule = {
    crons: undefined,
    currentReadAt: at,
    read: {
      at,
      templateMain: commit.sha,
      forks: Object.fromEntries(
        targets.map(({ repo }) => [
          repo,
          { repo, slot, readAt: at, scheduledRun: "ended", checksEnded: true },
        ]),
      ),
    },
  };
  await runner.afterRead(() => found);
  expect(writes).toEqual(targets.map(({ repo }) => repo));
  expect(engine.eventsSince(card.threadId, 0)).not.toContainEqual(
    expect.objectContaining({
      type: "thread.note",
      text: expect.stringMatching(/^The scheduled sync/),
    }),
  );
});

it("does not start an unapproved, closed or disabled phase and pauses through a quit with its intent intact", async () => {
  let host = await open();
  const card = host.phases.raise(thread(host.engine), {
    kind: "deliver",
    commit,
    targets: [...targets],
  });
  const found = deliverRead();
  const writes: string[] = [];
  const sending: boolean[] = [];
  const exec = deliverGh(writes, undefined, () => host.phases.pauseSending());
  const make = () =>
    new PhaseRunner(
      host.phases,
      host.cards,
      exec,
      signal,
      () => {},
      (active) => sending.push(active),
    );
  await make().afterRead(() => found);
  expect(writes).toEqual([]);
  host.phases.decide(
    { threadId: card.threadId, phaseId: card.id, confirmation: "" },
    { kind: "deliver", commit, targets: [...targets] },
    "You",
  );
  expect(make().needsRead(found)).toBe(true);
  await make().afterRead(() => found);
  expect(sending).toEqual([true, false]);
  expect(make().needsRead(found)).toBe(false);
  expect(host.phases.read(card.id)).toMatchObject({
    state: "paused",
    ledger: { search: { state: "sent" }, storage: { state: "pending" } },
  });
  host = await open(false);
  expect(host.engine.settle(card.threadId)).toBe(true);
  await make().afterRead(() => found);
  host = await open();
  await make().afterRead(() => found);
  expect(writes).toEqual([targets[0].repo]);
  expect(host.phases.read(card.id)?.state).toBe("ended");
});

it("keeps awake between dispatches and drains an outstanding result before acknowledging quit", async () => {
  const { phases, cards, engine } = await open();
  const { card } = ready(phases, thread(engine));
  const writes: string[] = [];
  const exec = deliverGh(writes);
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const forge: SendExec = {
    ...exec,
    async runText(cmd, args, options) {
      if (args[0] === "workflow") {
        start();
        await blocked;
      }
      return exec.runText(cmd, args, options);
    },
  };
  const active = vi.fn();
  const runner = new PhaseRunner(phases, cards, forge, signal, () => {}, active);
  await runner.afterRead(deliverRead, undefined, false);
  expect(writes).toEqual([]);
  expect(active.mock.calls).toEqual([[true]]);

  const running = runner.afterRead(deliverRead);
  await started;
  let acknowledged = false;
  const quit = runner.pauseForQuit().then(() => {
    acknowledged = true;
  });
  await Promise.resolve();
  expect(acknowledged).toBe(false);
  expect(phases.read(card.id)?.state).toBe("paused");
  expect(active.mock.calls).toEqual([[true], [false]]);
  release();
  await Promise.all([quit, running]);
  expect(writes).toEqual([targets[0].repo]);
  expect(phases.attempt(card.id, targets[0].service)?.state).toBe("sent");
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
  expect(
    host.engine
      .eventsSince(input.threadId, 0)
      .flatMap((event) => (event.type === "thread.note" ? [event.text] : [])),
  ).toContain("Paused by you. Nothing more is sent. 1 already sent is still read.");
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
  const { card, input } = ready(host.phases, thread(host.engine));
  host.phases.recordIntent(card.id, "search", intent);
  host.phases.operate("pause", input, "You");
  const other = thread(host.engine, newer.sha);
  const successor = {
    kind: "deliver" as const,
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

it("writes one Hold line that names the forks waiting on it", async () => {
  const { engine, phases } = await open();
  const { input } = ready(phases, thread(engine));
  phases.operate("hold", { ...input, stopId: stop.id }, "You", [stop], undefined, [
    {
      target: targets[1],
      retire: { code: "held", forks: ["search"] },
    },
  ]);
  expect(
    engine
      .eventsSince(input.threadId, 0)
      .filter((event) => event.type === "thread.note" && event.text.includes("held by you")),
  ).toEqual([
    expect.objectContaining({
      type: "thread.note",
      text: "search held by you. Carrying on with the others. storage waits for search.",
    }),
  ]);
});

it("keeps a cleared Hold visible until a new Start and preserves the unread closing receipt", async () => {
  const { engine, phases } = await open();
  const { card, input, draft } = ready(phases, thread(engine));
  const id = input.threadId;
  phases.updateStops(card.id, [stop]);
  phases.operate("hold", { ...input, stopId: stop.id }, "You", [stop]);
  phases.updateStops(card.id, []);
  expect(phases.read(card.id)?.held).toEqual([{ service: "search", stopId: stop.id }]);
  phases.finish(card.id, false);
  expect(engine.settle(id)).toBe(false);
  expect(engine.autoSettle(Date.now() + 8 * 86400_000)).toBe(0);
  const again = phases.raise(id, draft);
  expect(phases.read(again.id)?.held).toEqual([]);
  phases.decide({ ...input, phaseId: again.id }, draft, "You");
  phases.operate("hold", { ...input, phaseId: again.id, stopId: stop.id }, "You", [stop]);
  phases.operate("end", { ...input, phaseId: again.id }, "You");
  expect(phases.read(again.id)?.held).toEqual([]);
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
  phases.recordResult(card.id, "search", {
    state: "sent",
    receipt: { exitCode: 0, runUrl, sendEndedAt: intent.intentAt + 1 },
  });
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

const closing = { green: 1, taking: 2, notRead: 0, noRun: 0, readAt: commit.at };

it.each([
  ["done", "before receipt"],
  ["done", "after receipt"],
  ["done", "before commit"],
  ["done", "after commit"],
  ["end", "before commit"],
  ["end", "after commit"],
  ["supersede", "before commit"],
] as const)(
  "keeps %s, its line and its count together or not at all, killed %s",
  async (act, cut) => {
    now = Math.floor(performance.timeOrigin + performance.now());
    let host = await open();
    const { card } = ready(host.phases, thread(host.engine));
    await close?.();
    close = undefined;
    await killedAt("phase-close-crash.mjs", [card.id, act, JSON.stringify(closing), cut], cut);
    host = await open();
    const committed = cut === "after commit";
    const closed = { state: act === "end" ? "ended" : act, count: closing };
    expect(host.phases.read(card.id)?.closed).toEqual(committed ? closed : undefined);
    expect(host.phases.noteData(card.id, "closing-count")).toEqual(committed ? closing : undefined);
    const lines = host.engine
      .eventsSince(card.threadId, 0)
      .filter((event) => event.type === "phase.changed" && event.action === act);
    expect(lines).toHaveLength(committed ? 1 : 0);
    expect(host.phases.blocksSettlement(card.threadId)).toBe(!committed);
  },
);

it("rolls the close back when its count cannot be written", async () => {
  const { db, engine, phases } = await open();
  const { card, input } = ready(phases, thread(engine));
  db.exec(`CREATE TRIGGER full BEFORE INSERT ON phase_receipts WHEN NEW.event = 'closing-count'
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  expect(() => phases.finish(card.id, true, closing)).toThrow("disk full");
  expect(() => phases.operate("end", input, "You")).toThrow("disk full");
  expect(phases.read(card.id)).toMatchObject({ state: "active" });
  expect(phases.queued(card.id)).toEqual(targets);
});

it("lets a send still out at the close finish, and leaves the count as it was", async () => {
  let host = await open();
  const { card, input } = ready(host.phases, thread(host.engine));
  host.phases.recordIntent(card.id, "search", intent);
  host.phases.recordResult(card.id, "search", { state: "unknown" });
  host.phases.operate("end", input, "You", [], undefined, [], undefined, closing);
  expect(host.phases.unresolved()).toEqual([{ phaseId: card.id, service: "search" }]);
  host.phases.recordResult(card.id, "search", { state: "applied" });
  expect(host.phases.unresolved()).toEqual([]);
  host = await open();
  expect(host.phases.read(card.id)).toMatchObject({
    ledger: { search: { state: "applied" } },
    closed: { state: "ended", count: closing },
  });
});

it.each([
  ["the phase closed before counts were kept", undefined, "not recorded"],
  ["the close had no proved read", "null", "not read"],
  ["the stored count is not one", '{"green":1}', "not recorded"],
])("gives a closed phase no number when %s", async (_name, stored, count) => {
  const { db, engine, phases } = await open();
  const { card, input } = ready(phases, thread(engine));
  phases.operate("end", input, "You", [], undefined, [], undefined, closing);
  db.exec("DELETE FROM phase_receipts WHERE event = 'closing-count'");
  if (stored)
    db.prepare("INSERT INTO phase_receipts VALUES (?, 'closing-count', ?)").run(card.id, stored);
  expect(phases.read(card.id)?.closed).toEqual({ state: "ended", count });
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
    closed: { state: "ended", count: "not read" },
    ledger: { search: { state: "unknown" }, storage: { state: "left-out" } },
  });
  expect(host.phases.queued(card.id)).toEqual([]);
});

it("keeps an applied delivery open on a read that began before the send ended", async () => {
  const { engine, phases } = await open();
  const target = targets[0];
  const { card } = ready(phases, thread(engine), {
    kind: "deliver",
    commit,
    targets: [target],
  });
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
  const { card, draft } = ready(phases, thread(engine), {
    kind: "deliver",
    commit,
    targets: [...targets, extraFork],
  });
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
  const { card } = ready(phases, thread(engine), { kind: "merge", commit, targets: merge });
  phases.recordIntent(
    card.id,
    "search",
    mergeIntent({ ...targets[0], number: 1, headSha: baseline }),
  );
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

it.each(["sent", "applied", "unknown", "single-fork"] as const)(
  "fences a new Merge phase on a %s merge outside its named targets",
  async (state) => {
    const { engine, phases, cards } = await open();
    const threadId = thread(engine);
    const [first, second] = merge;
    if (!first || !second) throw new Error("Missing merge targets.");
    const sent = mergeIntent({ ...targets[0], number: 1, headSha: baseline }, now);
    const { mergePr, argv } = sent;
    if (state === "single-fork") {
      const card = cards.raise({
        threadId: engine.create({ scope: "program" }),
        tool: "merge_pr",
        tier: "change",
        target: { repo: mergePr.repo, label: "search" },
        args: { number: 1 },
        bindings: [],
      });
      if (!card.raised) throw new Error("Missing single-fork card.");
      cards.register("merge_pr", (_, writes) => {
        writes.record({ argv, bindings: [], mergePr, accountId: "123" });
        writes.executing();
        writes.close({
          state: "applied",
          outcome: {
            mergeSha: "d".repeat(40),
            mergedAt: stamp(Date.now()),
          },
        });
      });
      await cards.decide({
        threadId: card.card.threadId,
        cardId: card.card.id,
        decision: "approve",
      });
    } else {
      const { card: phase } = ready(phases, threadId, {
        kind: "merge",
        commit,
        targets: [first],
      });
      phases.recordIntent(phase.id, "search", sent);
      phases.recordResult(phase.id, "search", {
        state,
        ...(state === "sent" ? { receipt: { exitCode: 0, sendEndedAt: now } } : {}),
      });
      phases.finish(phase.id, false);
    }
    const { card: phase } = ready(phases, threadId, {
      kind: "merge",
      commit,
      targets: [second],
    });
    const older = evidence(
      [
        firstGreen,
        fork(targets[0]),
        fork(targets[1], { pr: openPr(targets[1].repo, 2, "1".repeat(40)) }),
      ],
      now - 60_000,
      now - 59_000,
    );
    const runner = new PhaseRunner(phases, cards, readsNothing, signal, () => {});
    expect(runner.view(older, storedPhase(phases, phase.id)).plan.waiting).toContainEqual(
      expect.objectContaining({ target: merge[1], reason: { code: "batch", forks: ["search"] } }),
    );
  },
);

it.each([commit, newer])(
  "raises the original stop and clears its unnamed hold in rollout $label",
  async (next) => {
    now = clock;
    let host = await open();
    const first = ready(host.phases, thread(host.engine));
    host.phases.recordIntent(first.card.id, "search", intent);
    host = await open();
    host.phases.operate("end", first.input, "You");
    const { card, input } = ready(host.phases, thread(host.engine, next.sha), {
      kind: "deliver",
      commit: next,
      targets: [...targets],
    });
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
  now = clock;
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
  now = clock;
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
      currentReadAt: stamp(started),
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
    if (read.model.phaseEvidence) read.model.phaseEvidence.laneLoad.cap = 1;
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
  now = clock;
  let host = await open();
  const first = ready(host.phases, thread(host.engine));
  host.phases.recordIntent(first.card.id, "search", intent);
  host = await open();
  host.phases.operate("end", first.input, "You");
  host.db
    .prepare("UPDATE phase_targets SET intent_json = ? WHERE phase_id = ? AND service = ?")
    .run("null", first.card.id, "search");
  const { card } = ready(host.phases, thread(host.engine, newer.sha), {
    kind: "deliver",
    commit: newer,
    targets: [targets[1]],
  });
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

function refusal(act: () => unknown) {
  try {
    act();
  } catch (error) {
    return { code: (error as { code?: string }).code, message: (error as Error).message };
  }
  throw new Error("Expected a refusal.");
}

it("refuses a stale or unread approval without voiding the card and codes a void one", async () => {
  const { engine, phases } = await open();
  const threadId = thread(engine);
  const draft = { kind: "deliver" as const, commit, targets: [...targets] };
  const gone = phases.raise(threadId, draft);
  expect(
    refusal(() =>
      phases.decide(
        { threadId, phaseId: gone.id, confirmation: "" },
        { ...draft, targets: [targets[0]] },
        "You",
      ),
    ),
  ).toEqual({
    code: "phase_void",
    message: "The rollout's targets changed. Raise a new start card.",
  });
  expect(() => phases.readStored({ threadId, phaseId: gone.id })).toThrow(
    "Unknown phase in this thread.",
  );
  const card = phases.raise(threadId, draft);
  const input = { threadId, phaseId: card.id, confirmation: "" };
  const changed = {
    code: "phase_changed",
    message: "Not approved. What this card covers changed since it was drawn.",
  };
  expect(
    refusal(() => phases.decide({ ...input, revision: "drawn" }, draft, "You", "current")),
  ).toEqual(changed);
  expect(refusal(() => phases.decide(input, draft, "You", "current"))).toEqual(changed);
  expect(
    refusal(() => phases.decide({ ...input, revision: "current" }, draft, "You", null)),
  ).toEqual({
    code: undefined,
    message: "GitHub was not read. Try again after a read.",
  });
  expect(phases.read(card.id)?.state).toBe("not-approved");
  expect(phases.latest(threadId)).toBe(card.id);
  phases.decide({ ...input, revision: "current" }, draft, "You", "current");
  expect(phases.read(card.id)?.state).toBe("active");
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
  const runText = vi.fn(unavailable);
  const runJSON = vi.fn(unavailable);
  const env = { SPI_CODE_ROLLOUT_PHASES: "0" };
  const routes = new ThreadRoutes({ ...hostOptions(db, path), env, exec: { runText, runJSON } });
  expect(Object.keys(routes.routes).some((route) => route.startsWith("thread.phase."))).toBe(false);
  expect(routes.needsRolloutRead()).toBe(false);
  env.SPI_CODE_ROLLOUT_PHASES = "1";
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
  send("thread.phase.read", { threadId: "another-thread" });
  await vi.waitFor(() =>
    expect(messages.at(-1)).toMatchObject({
      type: "error",
      payload: { code: "phase_refused", message: "No rollout phase in this thread." },
    }),
  );
  send("thread.phase.read", { threadId: input.threadId });
  await vi.waitFor(() =>
    expect(messages.at(-1)).toMatchObject({ type: "thread.phase.read-result", payload: selector }),
  );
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
    expect(messages.at(-1)).toMatchObject({
      type: "error",
      payload: { message: "Read GitHub before resuming the rollout." },
    }),
  );
  const republished = vi.fn();
  (routes as unknown as { publishRollouts: Map<string, () => void> }).publishRollouts.set(
    input.threadId,
    republished,
  );
  for (const code of ["phase_void", "phase_changed"] as const) {
    const decide = vi.spyOn(PhaseStore.prototype, "decide").mockImplementation(() => {
      throw new PhaseRefused(code, "Refused.");
    });
    send("thread.phase.decide", input);
    await vi.waitFor(() =>
      expect(messages.at(-1)).toMatchObject({ type: "error", payload: { code } }),
    );
    decide.mockRestore();
  }
  republished.mockClear();
  send("thread.phase.deliver", { threadId: input.threadId });
  await vi.waitFor(() => expect(messages.at(-1)).toMatchObject({ type: "error" }));
  expect(republished).toHaveBeenCalledTimes(1);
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

it("says in the thread list whether the host has rollout phases", async () => {
  const listed: unknown[] = [];
  for (const env of [{ SPI_CODE_ROLLOUT_PHASES: "1" }, {}]) {
    const path = join(dir, `list-${listed.length}.sqlite`);
    const db = openStore(path);
    const routes = new ThreadRoutes({ ...hostOptions(db, path), env, exec: readsNothing });
    routes.routes["threads.list"]?.(
      { version: PROTOCOL_VERSION, id: "list", kind: "request", type: "threads.list", payload: {} },
      (message: Message) => listed.push(message.payload),
    );
    await routes.stop();
    db.close();
  }
  expect(listed).toEqual([{ threads: [], phases: true }, { threads: [] }]);
});

type AgreeKind = "green" | "needs" | "review" | "approved" | "unread" | "nothing" | "red";
type AgreeStage = "none" | "deliver" | "paused" | "finished" | "held" | "merge" | "ended";
interface AgreeCase {
  forks: RolloutFork[];
  stage: AgreeStage;
  environment?: "held";
  first?: boolean;
  adjust?: (read: ReturnType<typeof evidence>) => void;
  later?: RolloutFork[];
}
const redRun = (repo: string) => ({
  id: 1,
  name: "Validation",
  path: ".github/workflows/validate.yml",
  event: "push",
  status: "completed",
  conclusion: "failure",
  createdAt: commit.at,
  updatedAt: commit.at,
  sha: commit.sha,
  title: "",
  url: `https://github.com/${repo}/actions/runs/1`,
  attempt: 1,
});
function agreeFork(at: number, kind: AgreeKind, name = `svc${at}`): RolloutFork {
  const target = { service: name, repo: `Azure/${name}` };
  const head = String(at % 10).repeat(40);
  const landed = {
    mainMarker: commit.sha,
    latestMerge: {
      at: commit.at,
      number: at + 1,
      url: `https://github.com/${target.repo}/pull/1`,
      sha: baseline,
    },
  };
  switch (kind) {
    case "green":
      return fork(target, {
        ...landed,
        latestSettlement: { state: "settled", how: "green", at: commit.at },
      });
    case "red":
      return fork(target, {
        ...landed,
        latestSettlement: { state: "red", run: redRun(target.repo) as never },
      });
    case "needs":
      return fork(target);
    case "review":
      return fork(target, {
        pr: { ...openPr(target.repo, 100 + at, head), reviewDecision: "REVIEW_REQUIRED" },
      });
    case "approved":
      return fork(target, { pr: openPr(target.repo, 100 + at, head) });
    case "unread":
      return fork(target, { prsRead: false });
    case "nothing":
      return fork(target, { nextSync: "nothing" });
  }
}
function withActiveSync(value: RolloutFork): RolloutFork {
  if (!value.phaseEvidence) throw new Error(`Missing phase evidence for ${value.service}`);
  value.phaseEvidence = { ...value.phaseEvidence, sync: "active" };
  return value;
}
function agreeRead(spec: AgreeCase) {
  const forks = spec.forks.map((f) => ({
    ...f,
    borrow: {
      pr: !!spec.first,
      merge: false,
      run: false,
      proved: { pr: true, merge: true, run: true },
    },
  }));
  const read = evidence(forks, now, now + 1);
  read.model.head = { sha: commit.sha };
  if (spec.environment) read.environment = spec.environment as never;
  const proved = forks.flatMap(({ repo, phaseEvidence: data }) =>
    data?.pr?.reviewDecision === "APPROVED"
      ? [
          {
            repo,
            number: data.pr.number,
            evidence: { headSha: data.pr.headSha, approvalAtHead: true },
            bindingHolds: [],
            rolloutHolds: [],
          },
        ]
      : [],
  );
  read.merges = () => ({ forksNotRead: [], pullRequests: proved }) as never;
  spec.adjust?.(read);
  return {
    ...read,
    source: { ...read.source, context: createContext({ clock: { now: () => read.now } }) },
  };
}
let agreeHosts = 0;
const agreeSweep: { value: unknown } = { value: undefined };
async function agreeHost(spec: AgreeCase) {
  const path = join(dir, `agree-${agreeHosts++}.sqlite`);
  const db = openStore(path);
  const final = agreeRead(spec);
  wiredRead.value =
    spec.stage === "none"
      ? final
      : agreeRead({
          ...spec,
          forks: spec.forks.map(({ repo, service }) => fork({ repo, service })),
        });
  const host = openThreadHost({
    ...hostOptions(db, path),
    savedSweep: () => agreeSweep.value as never,
    env: { SPI_CODE_ROLLOUT_PHASES: "1", LOGNAME: "operator" },
    exec: deliverGh(
      [],
      undefined,
      undefined,
      spec.forks.map(({ repo }) => repo),
    ),
  });
  const before = close;
  close = async () => {
    wiredRead.value = undefined;
    agreeSweep.value = undefined;
    await host.stop();
    db.close();
    await before?.();
  };
  await host.reconcileRolloutPhases();
  const threadId = host.engine.create({ scope: "template", rollout: commit.sha });
  const start = (kind: "deliver" | "merge") => {
    const card = host.raisePhase(threadId, kind);
    const revision = host.readPhase({ threadId }).words?.revision;
    host.decidePhase({
      threadId,
      phaseId: card.id,
      confirmation: card.kind === "merge" ? card.confirmation : "",
      ...(revision ? { revision } : {}),
    });
    return { threadId, phaseId: card.id, confirmation: "" as const };
  };
  const stage = (): string | undefined => {
    if (spec.stage === "none") return;
    const input = start("deliver");
    wiredRead.value = final;
    if (spec.stage === "paused") host.operatePhase("pause", input);
    if (spec.stage === "ended" || spec.stage === "held") {
      const card = host.readPhase(input).raised?.card;
      if (spec.stage === "held" && card?.kind !== "stop") throw new Error("No stop to hold.");
      host.operatePhase(spec.stage === "held" ? "hold" : "end", {
        ...input,
        ...(card ? { stopId: card.id } : {}),
      });
    }
    if (["finished", "held", "merge"].includes(spec.stage))
      host.phases.finish(input.phaseId, false);
    if (spec.stage === "merge") return start("merge").phaseId;
    return input.phaseId;
  };
  const phaseId = stage();
  if (spec.later) {
    wiredRead.value = agreeRead({ ...spec, forks: spec.later });
    agreeSweep.value = { view: {} };
  }
  return { host, threadId, phaseId };
}

it("offers review, merge and end when Deliver holds one fork and the rest are delivered", async () => {
  const legal = { service: "legal", repo: "Azure/legal" };
  const pr = openPr(legal.repo, 100, baseline);
  pr.checks = pr.checks.map((check) => ({ ...check, conclusion: "FAILURE" }));
  const { host, threadId, phaseId } = await agreeHost({
    forks: [
      fork(legal, { pr }),
      agreeFork(1, "approved", "storage"),
      agreeFork(2, "review", "search"),
    ],
    stage: "deliver",
  });
  if (!phaseId) throw new Error("Missing phase.");
  await host.reconcileRolloutPhases();
  const input = { threadId, phaseId, confirmation: "" as const };
  const card = host.readPhase(input).raised?.card;
  expect(card).toMatchObject({ kind: "stop", stop: { service: "legal", code: "pr-failed" } });
  if (card?.kind !== "stop") throw new Error("Missing stop.");
  host.operatePhase("hold", { ...input, stopId: card.id });
  await host.reconcileRolloutPhases();

  expect(host.phases.read(phaseId)?.state).toBe("finished");
  expect(host.rollouts(threadId).phase).toMatchObject({
    chip: "Reviews",
    status: { buttons: ["review", "merge", "end"] },
  });
});

it("R36 offers only End when an unknown send is held at the only Deliver lane", async () => {
  const [search, storage] = targets;
  const { host, threadId, phaseId } = await agreeHost({
    forks: [firstGreen, fork(search), fork(storage), fork(extraFork)],
    stage: "deliver",
    first: true,
    adjust(read) {
      read.now = new Date(now + 6 * 60_000);
      read.model.lanes.cap = 1;
      if (read.model.phaseEvidence) read.model.phaseEvidence.laneLoad.cap = 1;
    },
  });
  if (!phaseId) throw new Error("Missing phase.");
  host.phases.recordIntent(phaseId, search.service, { ...delivery(search.repo), intentAt: now });
  host.phases.recordResult(phaseId, search.service, { state: "unknown" });
  await host.reconcileRolloutPhases();
  const input = { threadId, phaseId, confirmation: "" as const };
  const card = host.readPhase(input).raised?.card;
  expect(card).toMatchObject({ kind: "stop", stop: { service: "search", code: "send-unknown" } });
  if (card?.kind !== "stop") throw new Error("Missing stop.");
  host.operatePhase("hold", { ...input, stopId: card.id });
  await host.reconcileRolloutPhases();

  expect(host.phases.read(phaseId)).toMatchObject({
    state: "finished",
    ledger: {
      search: { state: "unknown" },
      storage: { state: "left-out" },
      extra: { state: "left-out" },
    },
  });
  expect(host.rollouts(threadId).phase).toMatchObject({
    chip: "Held",
    status: { buttons: ["end"] },
  });
});

async function pressed(spec: AgreeCase, button: PhaseButton) {
  const { host, threadId, phaseId } = await agreeHost(spec);
  if (button === "deliver" || button === "merge") host.raisePhase(threadId, button);
  else if (phaseId) {
    const card = button === "end" ? host.readPhase({ threadId, phaseId }).raised?.card : undefined;
    host.operatePhase(button === "review" ? "end" : button, {
      threadId,
      phaseId,
      confirmation: "",
      ...(card ? { stopId: card.id } : {}),
    });
  } else throw new Error(`${button} with no phase`);
}
async function accepts(spec: AgreeCase, button: PhaseButton) {
  try {
    await pressed(spec, button);
    return true;
  } catch {
    return false;
  }
}
async function agree(spec: AgreeCase, held?: (services: ReadonlySet<string>) => void) {
  const { host, threadId } = await agreeHost(spec);
  const view = host.rollouts(threadId).phase;
  const phaseId = host.phases.latest(threadId);
  held?.(new Set(phaseId ? host.phases.read(phaseId)?.targets.map((t) => t.service) : []));
  if (!view) throw new Error("Expected the rollout's phase.");
  const { chip, status, count, sidebar } = view;
  const counted = typeof count === "object" ? count : undefined;
  expect(sidebar.split(" · ")[0]).toBe(chip);
  expect(host.phaseRows()?.threads[threadId]).toEqual({ chip, words: sidebar });
  for (const button of status?.buttons ?? []) {
    if (button === "review") expect(status?.review).toMatch(/^https:\/\/github\.com\/Azure\//u);
    else await expect(pressed(spec, button), `${chip} offers ${button}`).resolves.toBeUndefined();
  }
  if (["Done", "Ended", "Superseded"].includes(chip)) {
    expect(status).toBeUndefined();
    expect(!!view.open).toBe(chip === "Done" && host.phases.blocksSettlement(threadId));
  }
  if (chip === "Done" && counted) expect(counted.green).toBe(counted.taking);
  if (chip === "Ended" || chip === "Superseded") expect(view.read.each).toBeUndefined();
  if (/^[1-9]\d* to review/u.test(status?.text ?? "")) expect(status?.buttons).toContain("review");
  if (chip === "Paused" && status) expect(status.word).toBe("Paused");
  if (sidebar === "Paused · by you" || sidebar === "Paused · was closed") {
    const phaseId = host.phases.latest(threadId);
    expect(phaseId && host.phases.read(phaseId)?.state).toBe("paused");
  }
  if (status?.working) expect(status.text).toMatch(/^(?:[1-9]|waiting on [1-9]|waiting for )/u);
  if (sidebar.endsWith("all approved") || status?.text === "every pull request is approved.")
    expect(counted?.notRead).toBe(0);
  if (view.open && chip !== "Done") expect(status?.buttons.length).toBeGreaterThan(0);
  if (status?.word === "Watching") expect(status.buttons).not.toContain("deliver");
  if (status?.buttons.includes("deliver")) expect(["Not started", "Reviews"]).toContain(chip);
  if (status && chip === "Not started")
    expect(status.buttons.includes("deliver")).toBe(await accepts(spec, "deliver"));
  if (
    status &&
    (chip === "Reviews" || (chip === "Not started" && !status.buttons.includes("deliver")))
  )
    expect(status.buttons.includes("merge")).toBe(await accepts(spec, "merge"));
  return view;
}

const kinds: AgreeKind[] = ["green", "needs", "review", "approved", "unread", "nothing", "red"];
const stages: AgreeStage[] = ["none", "deliver", "paused", "finished", "held", "merge", "ended"];
function generated(seed: number): AgreeCase & { kinds: AgreeKind[] } {
  let state = seed * 2654435761;
  const next = (n: number) => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state % n;
  };
  const stage = stages[seed % stages.length] ?? "none";
  const merge = stage === "merge";
  const size = 14 + (seed % 4);
  const from = merge ? kinds.filter((kind) => !["needs", "unread", "red"].includes(kind)) : kinds;
  const mix = from.filter(() => next(3) > 0);
  const pool = mix.length ? mix : from;
  const picked = Array.from({ length: size }, () => pool[next(pool.length)] ?? "needs");
  if (merge) picked[0] = "approved";
  if (stage === "held") picked[0] = "red";
  const environment = next(4) === 0;
  const first = next(2) === 0;
  return {
    kinds: picked,
    forks: picked.map((kind, at) => agreeFork(at, kind)),
    stage,
    ...(environment && !merge ? { environment: "held" as const } : {}),
    first: first && !merge,
  };
}

const deliverWaiting = "waiting on 1 fork · sends the next when they pass.";
const deliverStage = "1 syncing or in checks · sends the next when they pass.";
const deliverStageAndWait =
  "1 syncing or in checks · waiting on 1 more · sends the next when they pass.";
it.each(Array.from({ length: 42 }, (_, seed) => seed))(
  "agrees with the host on 14 to 17 generated forks: seed %i",
  async (seed) => {
    const { kinds: picked, ...spec } = generated(seed);
    let held: ReadonlySet<string> = new Set();
    const view = await agree(spec, (services) => {
      held = services;
    });
    const count = (kind: AgreeKind) => picked.filter((k) => k === kind).length;
    // An unread fork the phase holds stays in the total.
    const kept = spec.forks.filter(
      ({ service }, at) => picked[at] === "unread" && held.has(service),
    ).length;
    if (typeof view.count === "object")
      expect(view.count).toEqual({
        green: count("green"),
        taking: picked.length - count("nothing") - count("unread") + kept,
        // A closing count names every fork not read, in the total or not.
        notRead: count("unread") - (view.closed ? 0 : kept),
        ...(view.closed ? { at: expect.any(String) } : {}),
      });
    if (spec.stage === "merge") expect(view.chip).toBe("Merging");
    if (spec.stage === "deliver" && !picked.includes("red")) expect(view.chip).toBe("Delivering");
    expect(view.status?.text ?? "").not.toMatch(/in CI on main/u);
    if (spec.stage === "deliver" && view.status?.word === "Working")
      expect(view.status.text).not.toBe("sends the next when the ones before it pass.");
  },
  30_000,
);

const pair = (a: AgreeKind, b: AgreeKind) => [
  agreeFork(0, a, "search"),
  agreeFork(1, b, "storage"),
];

it("offers a new Merge after a Held fork goes green, but not after it reverts", async () => {
  const adjust = (read: ReturnType<typeof evidence>) => {
    read.model.ordering = [{ service: "storage", after: ["search"] }];
  };
  const spec = { forks: pair("red", "approved"), stage: "held", adjust } as const;
  const { host, threadId, phaseId } = await agreeHost(spec);
  const green = pair("green", "approved");
  wiredRead.value = agreeRead({ ...spec, forks: green });
  agreeSweep.value = { view: {} };
  await host.reconcileRolloutPhases();
  expect(host.phases.read(phaseId ?? "")?.state).toBe("finished");
  expect(host.rollouts(threadId).phase?.status?.buttons).toContain("merge");
  expect(host.engine.eventsSince(threadId, 0)).toContainEqual(
    expect.objectContaining({
      type: "thread.note",
      text: expect.stringContaining("main is green"),
    }),
  );
  const reverted = pair("green", "approved");
  if (!reverted[0]?.phaseEvidence) throw new Error("Missing fork fixture.");
  reverted[0].phaseEvidence.mainMarker = baseline;
  wiredRead.value = agreeRead({ ...spec, forks: reverted });
  agreeSweep.value = { view: {} };
  await host.reconcileRolloutPhases();
  expect(host.rollouts(threadId).phase?.status?.buttons).not.toContain("merge");
  expect(() => host.raisePhase(threadId, "merge")).toThrow();
});

it.each<[string, AgreeCase, (view: RolloutPhaseView) => void]>([
  [
    "14 of 17 green with no phase is Done",
    {
      forks: [
        ...Array.from({ length: 14 }, (_, at) => agreeFork(at, "green")),
        ...Array.from({ length: 3 }, (_, at) => agreeFork(14 + at, "nothing")),
      ],
      stage: "none",
    },
    (view) => expect(view.chip).toBe("Done"),
  ],
  [
    "one pull request a person opened and a fork to deliver offers Start delivery",
    { forks: pair("needs", "review"), stage: "none" },
    (view) => {
      expect(view.status?.buttons).toContain("deliver");
    },
  ],
  [
    "pull requests a person opened, with nothing to deliver, are to review and not watched",
    { forks: pair("review", "review"), stage: "none" },
    (view) => expect(view.status?.word).toBe("Waiting on you"),
  ],
  [
    "an unapproved first fork offers no Start merging",
    { forks: pair("review", "approved"), stage: "finished", first: true },
    (view) => expect(view.status?.buttons).not.toContain("merge"),
  ],
  [
    "the environment with nothing in flight is not Working",
    { forks: pair("needs", "needs"), stage: "deliver", environment: "held", first: true },
    (view) => expect(view.status?.working).toBe(false),
  ],
  [
    "unread membership never says all approved",
    { forks: pair("unread", "nothing"), stage: "finished" },
    (view) => {
      expect(view.sidebar).not.toContain("all approved");
      expect(view.status?.text).not.toBe("every pull request is approved.");
    },
  ],
  [
    "held and still red waits on the held fork with End",
    {
      forks: pair("red", "approved"),
      stage: "held",
      adjust: (read) => {
        read.model.ordering = [{ service: "storage", after: ["search"] }];
      },
    },
    (view) => {
      expect(view.chip).toBe("Held");
      expect(view.status).toMatchObject({ word: "Waiting on search", buttons: ["end"] });
    },
  ],
  [
    "held and now green waits on you with Start merging, and no row waits for it",
    {
      forks: pair("red", "approved"),
      stage: "held",
      adjust: (read) => {
        read.model.ordering = [{ service: "storage", after: ["search"] }];
      },
      later: pair("green", "approved"),
    },
    (view) => {
      expect(view.chip).toBe("Reviews");
      expect(view.status).toMatchObject({
        word: "Waiting on you",
        text: `search is green on ${commit.label} · storage can merge.`,
        buttons: ["merge", "end"],
      });
      expect(Object.values(view.rows).map((row) => row.status)).not.toContainEqual(
        expect.stringMatching(/^waits for/u),
      );
    },
  ],
  [
    "a pull request built at a later main that carries the commit is the one to review",
    {
      forks: [
        agreeFork(0, "needs", "search"),
        fork(
          { service: "storage", repo: "Azure/storage" },
          {
            pr: {
              ...openPr("Azure/storage", 101, "1".repeat(40), "d".repeat(40)),
              reviewDecision: "REVIEW_REQUIRED",
            },
          },
        ),
      ],
      stage: "finished",
      adjust: (read) => {
        const proof = read.model.phaseEvidence;
        if (proof)
          read.model.phaseEvidence = {
            ...proof,
            history: [newer.sha, "d".repeat(40), commit.sha, baseline],
          };
      },
    },
    (view) => {
      expect(view.status?.text).toContain("1 to review");
      expect(view.status?.review).toBe("https://github.com/Azure/storage/pull/101/files");
    },
  ],
  [
    "a fork a person merged whose main still runs is not 0 in CI on main",
    {
      forks: [
        fork(
          { service: "search", repo: "Azure/search" },
          {
            mainMarker: commit.sha,
            latestMerge: {
              at: commit.at,
              number: 1,
              url: "https://github.com/Azure/search/pull/1",
              sha: baseline,
            },
            latestSettlement: { state: "pending", why: "running" },
          },
        ),
        agreeFork(1, "approved", "storage"),
      ],
      stage: "merge",
    },
    (view) => expect(view.status?.text).not.toMatch(/^0 /u),
  ],
  [
    "pull requests opened after the sync's slot are not said to be the sync's",
    {
      forks: [agreeFork(0, "review", "search"), agreeFork(1, "review", "storage")],
      stage: "none",
      adjust(read) {
        const at = new Date(clock).toISOString();
        const slot = new Date(clock - 240_000).toISOString();
        for (const { phaseEvidence } of read.model.forks)
          if (phaseEvidence?.pr)
            phaseEvidence.pr.createdAt = new Date(clock - 120_000).toISOString();
        read.schedule.currentReadAt = at;
        read.schedule.read = {
          at,
          templateMain: commit.sha,
          forks: Object.fromEntries(
            ["Azure/search", "Azure/storage"].map((repo) => [
              repo,
              { repo, slot, readAt: at, scheduledRun: "ended" as const, checksEnded: true },
            ]),
          ),
        };
      },
    },
    (view) =>
      expect(view.status).toMatchObject({
        word: "Watching",
        text: "2 open on GitHub · not opened by this rollout.",
      }),
  ],
  [
    "one approved and one with no review decision is not all approved",
    {
      forks: [
        agreeFork(0, "approved", "search"),
        fork(
          { service: "storage", repo: "Azure/storage" },
          {
            pr: (({ reviewDecision: _, ...pr }) => pr)(
              openPr("Azure/storage", 101, "2".repeat(40)),
            ),
          },
        ),
      ],
      stage: "finished",
    },
    (view) => {
      expect(view.sidebar).toBe("Reviews · 1 of 2 approved");
      expect(view.status?.text).toBe("1 of 2 approved.");
    },
  ],
  [
    "ended keeps no status and no read cadence",
    { forks: pair("review", "needs"), stage: "ended" },
    (view) => {
      expect(view.chip).toBe("Ended");
    },
  ],
])(
  "agrees with the host: %s",
  async (_name, spec, check) => {
    check(await agree(spec));
  },
  30_000,
);

it.each([
  ["sent and not yet read", `Working · ${deliverWaiting}`],
  ["covered with sync idle and checks green", "Waiting on GitHub · the next read decides."],
  ["covered with sync idle and no checks", `Working · ${deliverWaiting}`],
  ["covered with sync idle and checks red", `Working · ${deliverWaiting}`],
] as const)("agrees with the host: a single card on the first fork %s", async (step, words) => {
  const ctx = wiredFirstSingle();
  ctx.host.decidePhase({ ...ctx.input, revision: ctx.words().revision });
  await ctx.sendSingle();
  if (step !== "sent and not yet read") {
    const pr = openPr(firstFork.repo, 99, baseline);
    if (step.endsWith("no checks")) pr.checks = [];
    if (step.endsWith("red"))
      pr.checks = pr.checks.map((check) => ({ ...check, conclusion: "FAILURE" }));
    ctx.readSent(fork(firstFork, { pr }));
  }
  const view = ctx.host.rollouts(ctx.input.threadId).phase;
  expect(`${view?.status?.word} · ${view?.status?.text}`).toBe(words);
});

it("shows seed 92's active sync beside the send still waiting", async () => {
  const storage = withActiveSync(agreeFork(1, "green", "storage"));
  const { host, threadId, phaseId } = await agreeHost({
    forks: [agreeFork(0, "needs", "search"), storage],
    stage: "deliver",
  });
  if (!phaseId) throw new Error("Missing phase.");
  host.phases.recordIntent(phaseId, "search", {
    ...delivery(targets[0].repo),
    intentAt: now,
  });
  host.phases.recordResult(phaseId, "search", {
    state: "sent",
    receipt: { exitCode: 0, sendEndedAt: now + 1 },
  });
  host.phases.recordIntent(phaseId, "storage", {
    ...delivery(targets[1].repo),
    intentAt: now,
  });
  host.phases.recordResult(phaseId, "storage", {
    state: "applied",
    receipt: { exitCode: 0, sendEndedAt: now + 1 },
  });
  const status = host.rollouts(threadId).phase?.status;
  expect(`${status?.word} · ${status?.text}`).toBe(
    "Working · 1 syncing or in checks · waiting on 1 more · sends the next when they pass.",
  );
});

it("shows seed 86's merged active syncs instead of Waiting on GitHub", async () => {
  const first = withActiveSync(agreeFork(0, "green", "svc0"));
  const third = withActiveSync(agreeFork(2, "green", "svc2"));
  const { host, threadId } = await agreeHost({
    forks: [first, agreeFork(1, "needs", "svc1"), third, agreeFork(3, "approved", "svc3")],
    stage: "deliver",
  });
  const status = host.rollouts(threadId).phase?.status;
  expect(`${status?.word} · ${status?.text}`).toBe(
    "Working · 2 syncing or in checks · sends the next when they pass.",
  );
});

it("agrees with the host: Plan rollout after an ended rollout opens a new thread and sends nothing", async () => {
  const { host, threadId } = await agreeHost({ forks: pair("review", "needs"), stage: "ended" });
  expect(host.engine.list().find(({ id }) => id === threadId)?.status).toBe("Settled");
  expect(host.phaseRows()?.commit).toMatchObject({ sha: commit.sha, sent: false });
  const fresh = rolloutThread(host.engine, commit.sha);
  expect(fresh).not.toBe(threadId);
  const view = host.rollouts(fresh).phase;
  expect(view).toMatchObject({ chip: "Not started", status: { buttons: ["deliver"] } });
  expect(view?.phaseId).toBeUndefined();
});

it("reads the evidence once a sweep, and keeps an ended rollout's count and words across sweeps", async () => {
  const { host, threadId } = await agreeHost({ forks: pair("review", "needs"), stage: "ended" });
  const other = host.engine.create({ scope: "template", rollout: commit.sha });
  wiredRead.reads = 0;
  agreeSweep.value = { view: {} };
  host.phaseRows();
  host.phaseRows();
  const ended = host.rollouts(threadId).phase;
  host.rollouts(other);
  expect(wiredRead.reads).toBe(1);
  agreeSweep.value = { view: {} };
  wiredRead.value = agreeRead({ forks: pair("green", "green"), stage: "none" });
  const later = host.rollouts(threadId).phase;
  expect(ended).toMatchObject({ closed: true, count: { green: 0, taking: 2 } });
  expect(later).toMatchObject({ count: ended?.count, end: ended?.end, rows: {} });
  expect(ended?.rows).not.toEqual({});
  host.phaseRows();
  expect(wiredRead.reads).toBe(2);
});

it("counts a paused Deliver wait only while one is still read", async () => {
  const { host, threadId, phaseId } = await agreeHost({
    forks: pair("needs", "needs"),
    stage: "deliver",
  });
  if (!phaseId) throw new Error("Missing Deliver phase.");
  host.phases.recordIntent(phaseId, "search", {
    ...delivery(targets[0].repo),
    intentAt: now,
  });
  host.operatePhase("pause", { threadId, phaseId, confirmation: "" });
  expect(host.rollouts(threadId).phase?.status?.text).toBe(
    "by you · nothing more is sent · still reading 1 fork.",
  );

  const idle = await agreeHost({ forks: pair("needs", "needs"), stage: "paused" });
  expect(idle.host.rollouts(idle.threadId).phase?.status?.text).toBe(
    "by you · nothing more is sent.",
  );
});

it("agrees with the host: a paused rollout with no read model still offers End", async () => {
  const { host, threadId, phaseId } = await agreeHost({
    forks: pair("needs", "needs"),
    stage: "paused",
  });
  if (!phaseId) throw new Error("Missing phase.");
  wiredRead.value = undefined;
  expect(host.rollouts(threadId).phase?.status).toMatchObject({
    word: "Reconnecting",
    buttons: ["end"],
  });
  host.operatePhase("end", { threadId, phaseId, confirmation: "" });
});

it("offers another Start delivery after an incomplete Deliver finishes", async () => {
  const { host, threadId } = await agreeHost({ forks: pair("green", "needs"), stage: "finished" });
  expect(host.rollouts(threadId).phase?.status).toMatchObject({
    word: "Waiting on you",
    buttons: ["deliver", "end"],
  });
  expect(host.raisePhase(threadId, "deliver").targets.map(({ service }) => service)).toEqual([
    "storage",
  ]);
});

it("agrees with the host: a settled thread with no phase offers no Start delivery", async () => {
  const { host, threadId } = await agreeHost({ forks: pair("needs", "needs"), stage: "none" });
  expect(host.engine.settle(threadId)).toBe(true);
  expect(host.rollouts(threadId).phase?.status?.buttons ?? []).not.toContain("deliver");
  expect(() => host.raisePhase(threadId, "deliver")).toThrow("No open rollout");
});

it("agrees with the host: a review link waits for auto-merge to be read", async () => {
  const search = { service: "search", repo: "Azure/search" };
  const pr = { ...openPr(search.repo, 100, "1".repeat(40)), reviewDecision: "REVIEW_REQUIRED" };
  const unreadAutoMerge = fork(search, { pr });
  delete unreadAutoMerge.phaseEvidence?.autoMerge;
  const { host, threadId } = await agreeHost({
    forks: [unreadAutoMerge, agreeFork(1, "approved", "storage")],
    stage: "finished",
  });
  expect(host.rollouts(threadId).phase?.status).toMatchObject({
    text: expect.stringMatching(/^1 to review/u),
  });
  expect(host.rollouts(threadId).phase?.status?.buttons).not.toContain("review");
});

it("agrees with the host: a merge with an unread main marker is not a revert", async () => {
  const search = { ...agreeFork(0, "green", "search"), unread: true };
  delete search.phaseEvidence?.mainMarker;
  const { host, threadId } = await agreeHost({
    forks: [search, agreeFork(1, "approved", "storage")],
    stage: "finished",
  });
  expect(host.rollouts(threadId).phase?.rows.search?.status ?? "").not.toContain("reverted");
});

type Step =
  | "approved and unsent"
  | "with its answer still out"
  | "accepted and not yet read"
  | "unknown"
  | "observed"
  | "observed beside one still out"
  | "merged with main CI awaiting"
  | "merged with main CI filtered"
  | "merged with main CI absent"
  | "unsent beside an unread history"
  | "applied with sync idle and checks green"
  | "applied with sync idle and checks red"
  | "applied and already merged"
  | "applied with checks running"
  | "applied first with checks green beside the next send"
  | "applied first and merged green beside the next send"
  | "opened outside the phase first with checks running"
  | "opened outside the phase with checks running beside one still out"
  | "sent with only an UNKNOWN check";
const idle = "Waiting on GitHub · the next read decides.";
it.each<["merge" | "deliver", Step, string]>([
  ["merge", "approved and unsent", idle],
  ["merge", "with its answer still out", "Working · waiting on 1 fork."],
  ["merge", "accepted and not yet read", "Working · waiting on 1 fork."],
  ["merge", "observed", "Working · 1 in CI on main · merges the next when they pass."],
  ["merge", "observed beside one still out", "Working · 1 in CI on main · waiting on 1 more."],
  ["merge", "merged with main CI awaiting", "Working · waiting on 1 fork."],
  [
    "merge",
    "merged with main CI filtered",
    "Working · waiting for search's merge to settle · CI on main does not run for this change.",
  ],
  [
    "merge",
    "merged with main CI absent",
    "Working · waiting on search · CI on main has not started.",
  ],
  [
    "merge",
    "unsent beside an unread history",
    "Working · waiting on storage · its merge history was not read.",
  ],
  ["deliver", "approved and unsent", idle],
  ["deliver", "with its answer still out", `Working · ${deliverWaiting}`],
  ["deliver", "accepted and not yet read", `Working · ${deliverWaiting}`],
  ["deliver", "unknown", `Working · ${deliverWaiting}`],
  ["deliver", "observed", `Working · ${deliverStage}`],
  ["deliver", "observed beside one still out", `Working · ${deliverStageAndWait}`],
  ["deliver", "applied with sync idle and checks green", `Working · ${deliverWaiting}`],
  ["deliver", "applied with sync idle and checks red", `Working · ${deliverWaiting}`],
  ["deliver", "applied and already merged", `Working · ${deliverWaiting}`],
  ["deliver", "applied with checks running", `Working · ${deliverStageAndWait}`],
  [
    "deliver",
    "applied first with checks green beside the next send",
    `Working · ${deliverWaiting}`,
  ],
  ["deliver", "applied first and merged green beside the next send", `Working · ${deliverWaiting}`],
  ["deliver", "opened outside the phase first with checks running", `Working · ${deliverStage}`],
  [
    "deliver",
    "opened outside the phase with checks running beside one still out",
    `Working · ${deliverStageAndWait}`,
  ],
  ["deliver", "sent with only an UNKNOWN check", `Working · ${deliverWaiting}`],
])(
  "agrees with the host: a %s send %s names a stage only in Merge once GitHub shows it",
  async (kind, step, words) => {
    const first = step.startsWith("applied first") || step.endsWith("first with checks running");
    const spec = {
      forks: kind === "merge" ? pair("approved", "approved") : pair("needs", "needs"),
      stage: kind,
      first,
    };
    const { host, threadId, phaseId } = await agreeHost(spec);
    const card = phaseId ? host.phases.get(phaseId) : undefined;
    if (!phaseId || !card) throw new Error("Missing phase.");
    const send = (at: number) => {
      const target = card.targets[at];
      if (!target) throw new Error("Missing target.");
      host.phases.recordIntent(
        phaseId,
        target.service,
        "headSha" in target
          ? mergeIntent(target, now)
          : { ...delivery(target.repo), intentAt: now },
      );
    };
    const show = (
      first: RolloutFork,
      second = spec.forks[1] as RolloutFork,
      at = now + 2,
      full = at,
    ) => {
      const read = agreeRead({ ...spec, forks: [first, second] });
      const source = evidence(read.model.forks, full, full + 1).source;
      const current = {
        ...read,
        now: new Date(at + 1),
        source: { ...source, context: createContext({ clock: { now: () => new Date(at + 1) } }) },
      };
      wiredRead.value = current;
      agreeSweep.value = { view: {} };
      return current;
    };
    type Settled = NonNullable<NonNullable<RolloutFork["phaseEvidence"]>["latestSettlement"]>;
    const mergedMain = (settlement: Settled, at = commit.at) =>
      fork(targets[0], {
        mainMarker: commit.sha,
        latestMerge: {
          at,
          number: 100,
          url: "https://github.com/Azure/search/pull/100",
          sha: baseline,
        },
        latestSettlement: settlement,
        past: [{ ...openPr("Azure/search", 100, "0".repeat(40)), mergedAt: at }],
      });
    const searchPr = (shape: "green" | "red" | "running" | "UNKNOWN") => {
      const pr = openPr("Azure/search", 100, baseline);
      if (shape === "red")
        pr.checks = pr.checks.map((check) => ({
          ...check,
          workflow: "Build",
          conclusion: "FAILURE",
        }));
      if (shape === "running" || shape === "UNKNOWN")
        pr.checks = pr.checks.map(({ completedAt: _, conclusion: __, ...check }) => ({
          ...check,
          status: shape === "running" ? "IN_PROGRESS" : shape,
        }));
      return fork(targets[0], { pr });
    };
    const unsent =
      step === "approved and unsent" ||
      step === "unsent beside an unread history" ||
      step.startsWith("opened outside the phase");
    if (!unsent) send(0);
    if (!unsent && step !== "with its answer still out")
      host.phases.recordResult(phaseId, "search", {
        state: step === "unknown" ? "unknown" : "sent",
        receipt: {
          exitCode: step === "unknown" ? null : 0,
          sendEndedAt: now + 1,
        },
      });
    if (step === "observed" || step === "observed beside one still out")
      show(
        kind === "merge"
          ? mergedMain({ state: "pending", why: "running" })
          : fork(targets[0], { sync: "active" }),
      );
    if (step.startsWith("merged with main CI")) {
      host.phases.recordResult(phaseId, "search", {
        state: "applied",
        outcome: { mergedAt: stamp(now + 1), mergeSha: baseline },
      });
      show(
        mergedMain(
          step.endsWith("absent")
            ? { state: "held", reason: "expected main run absent" }
            : { state: "pending", why: step.endsWith("awaiting") ? "awaiting" : "filtered" },
          stamp(now + 1),
        ),
      );
    }
    if (step === "unsent beside an unread history") {
      const storage = fork(targets[1], { pr: openPr("Azure/storage", 101, "1".repeat(40)) });
      delete storage.phaseEvidence?.past;
      show(spec.forks[0] as RolloutFork, storage);
    }
    if (step.startsWith("applied")) {
      const current = show(
        step === "applied and already merged"
          ? agreeFork(0, "green", "search")
          : step.startsWith("applied first and merged")
            ? mergedMain({ state: "settled", how: "green", at: stamp(now + 2) }, stamp(now + 1))
            : searchPr(
                step.endsWith("red") ? "red" : step.endsWith("running") ? "running" : "green",
              ),
      );
      await reconcilePhases(host.phases, deliverGh([]), () => current, signal);
      expect(host.phases.attempt(phaseId, "search")?.state).toBe("applied");
      if (first) {
        const { plan } = currentPhasePlan(current, storedPhase(host.phases, phaseId), host.phases);
        expect(plan.firstPending).toBeUndefined();
        expect(plan.send.map(({ service }) => service)).toEqual(["storage"]);
      }
    }
    if (step === "opened outside the phase first with checks running") {
      const current = show(searchPr("running"));
      const { plan } = currentPhasePlan(current, storedPhase(host.phases, phaseId), host.phases);
      expect(plan).toMatchObject({ finished: false, firstPending: "search", send: [] });
    }
    const late = step.endsWith("beside one still out") && step.startsWith("opened");
    if (late || step === "sent with only an UNKNOWN check") {
      if (late) send(1);
      const pr = searchPr(late ? "running" : "UNKNOWN");
      const current = show(pr, undefined, now + 60_000, now);
      const prs = current.source.facts.github.data?.lists?.[targets[0].repo]?.pullRequests;
      if (!prs) throw new Error("Missing PR read.");
      prs.read = { ...prs.read, observedAt: stamp(+current.now) };
      await reconcilePhases(host.phases, deliverGh([]), () => current, signal);
      const { plan } = currentPhasePlan(current, storedPhase(host.phases, phaseId), host.phases);
      if (late)
        expect(plan.waiting.find(({ target }) => target.service === "search")?.reason.code).toBe(
          "already-open",
        );
      else expect(host.phases.attempt(phaseId, "search")?.state).toBe("sent");
    }
    if (step === "observed beside one still out" || step.startsWith("applied")) send(1);
    const view = host.rollouts(threadId).phase;
    expect(`${view?.status?.word} · ${view?.status?.text}`).toBe(words);
    expect(view?.status?.working).toBe(words !== idle);
    expect(view?.status?.text).not.toMatch(/\bsent\b/u);
    expect(host.phaseRows()?.threads[threadId]?.words).toBe(view?.sidebar);
  },
);

const stopKeys = (view: ReturnType<PhaseRunner["view"]>) =>
  view.plan.stops.map(
    (stop) => `${stop.service}:${stop.code}${stop.code === "step-limit" ? `:${stop.step}` : ""}`,
  );

it.each([
  ["B1", "sent", ["search:step-limit:sync"]],
  ["B2", "unknown", ["search:send-unknown"]],
] as const)(
  "keeps %s at the origin/main stops through 121 minutes",
  async (_name, result, stops) => {
    const { phases, cards, engine } = await open();
    const { card } = ready(phases, thread(engine));
    const runner = new PhaseRunner(phases, cards, readsNothing, signal, () => {});
    const started = now;
    const sweep = async () => {
      const read = evidence([fork(targets[0]), fork(targets[1])], now, now);
      await runner.afterRead(() => read, undefined, false);
      return runner.view(read, storedPhase(phases, card.id));
    };
    await sweep();
    phases.recordIntent(card.id, "search", { ...delivery(targets[0].repo), intentAt: now });
    phases.recordResult(card.id, "search", {
      state: result,
      receipt: { exitCode: result === "sent" ? 0 : null, sendEndedAt: now + 1 },
    });
    for (const minute of [1, 6, 61, 121]) {
      now = started + minute * 60_000;
      const view = await sweep();
      if (minute >= 61) expect(stopKeys(view)).toEqual(stops);
    }
  },
);

it("keeps B3 Merge's send-unknown stop through 121 minutes", async () => {
  const { phases, cards, engine } = await open();
  const [target] = merge;
  if (!target) throw new Error("Missing merge target.");
  const threadId = thread(engine);
  const { card } = ready(phases, threadId, {
    kind: "merge",
    commit,
    targets: [target],
  });
  const runner = new PhaseRunner(phases, cards, readsNothing, signal, () => {});
  const started = now;
  const sweep = async () => {
    const read = evidence(
      [fork(target, { pr: openPr(target.repo, target.number, target.headSha) })],
      now,
      now,
    );
    await runner.afterRead(() => read, undefined, false);
    return runner.view(read, storedPhase(phases, card.id));
  };
  await sweep();
  phases.recordIntent(card.id, target.service, mergeIntent(target, now));
  phases.recordResult(card.id, target.service, {
    state: "unknown",
    receipt: { exitCode: null, sendEndedAt: now + 1 },
  });
  for (const minute of [6, 61, 121]) {
    now = started + minute * 60_000;
    const view = await sweep();
    expect(stopKeys(view)).toEqual(["search:send-unknown"]);
  }
});

it.each([
  ["B4", "sent and not yet read"],
  ["B5", "covered with checks red"],
] as const)("keeps %s free of read-limit stops through 121 minutes", async (_name, step) => {
  const ctx = wiredFirstSingle();
  ctx.host.decidePhase({ ...ctx.input, revision: ctx.words().revision });
  await ctx.sendSingle();
  const runner = ctx.runner();
  const started = now;
  const pr = openPr(firstFork.repo, 99, baseline);
  pr.checks = pr.checks.map((check) => ({ ...check, conclusion: "FAILURE" }));
  for (const minute of [1, 61, 121]) {
    now = started + minute * 60_000;
    ctx.setRead(step === "sent and not yet read" ? fork(firstFork) : fork(firstFork, { pr }));
    await runner.afterRead(ctx.latest, undefined, false);
    const view = runner.view(ctx.latest(), storedPhase(ctx.host.phases, ctx.input.phaseId));
    expect(stopKeys(view)).toEqual([]);
  }
});
